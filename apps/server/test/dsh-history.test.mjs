import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { connectDshChannel } from '../../../plugins/dsh/remote-conversations.js'

// The DSH snapshot only carries the newest screen of a conversation; the history
// endpoint pages older messages through the live connector on demand.
test('history pagination relays one backwards page per request', {
  skip: !process.env.VACP_TEST_DATABASE_URL, timeout:20000,
}, async t=>{
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  const admin=new pg.Client({connectionString:url.href})
  await admin.connect()
  const schema='dsh_history_'+randomUUID().replaceAll('-','')
  await admin.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-c search_path='+schema)
  process.env.DATABASE_URL=url.href
  const {pool,migrateIdentity}=await import('../dist/database.js')
  const {IdentityController}=await import('../dist/identity.js')
  const {DshConversationsController,installDshConnector}=await import('../dist/dsh-conversations.js')
  t.after(async()=>{
    await pool.end()
    await admin.query('DROP SCHEMA '+schema+' CASCADE')
    await admin.end()
  })
  await migrateIdentity()
  const auth=new IdentityController(), chat=new DshConversationsController()
  const credentials={email:'owner@example.test',password:'fixture-password'}
  const user=await auth.register(credentials)
  let cookie
  await auth.login(credentials,{header:(_,v)=>{cookie=v.split(';')[0]}})
  const req={headers:{cookie}}
  const {id:space}=await auth.create(req,{name:'History'})
  const token='vacp_account_'+randomBytes(32).toString('base64url'), device=randomUUID()
  await pool.query(`INSERT INTO vacp_plugin_accounts(id,user_id,plugin,device,plugin_version,token_hash)
    VALUES($1,$2,'dsh','test','0.0.1',$3)`,[device,user.id,createHash('sha256').update(token).digest('hex')])
  const record=(seq,text)=>({event:{type:'assistant/message',seq,data:{content:[{type:'text',text}]}}})
  // A short five-message log; pages are cut at the exclusive beforeSeq bound.
  const log=[1,2,3,4,5].map(seq=>record(seq,'消息 '+seq))
  const doc=Buffer.from('PK\x03\x04document')
  const attachment={name:'测试.docx',bytes:doc.length,attachmentId:'doc'}
  const delivery={event:{type:'assistant/message',seq:6,data:{content:[{type:'file',attachment}]}}}
  const cwd=await mkdtemp(join(tmpdir(),'vacp-dsh-download-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const payload=randomBytes(600*1024)
  await writeFile(join(cwd,'large.bin'),payload)
  const presented={event:{type:'deliverables/presented',seq:7,time:Date.now()+1,data:{files:[{path:'large.bin'}]}}}
  const paged=async request=>{
    if (request.throughSeq===6) return {records:[delivery]}
    if (request.throughSeq===7) return {records:[presented]}
    const before=request.beforeSeq
    const end=before===undefined ? log.length : log.findIndex(item=>item.event.seq>=before)
    const records=log.slice(0,end===-1?log.length:end).slice(-2)
    return {records,hasMore:records.length>0 && records[0].event.seq>1,cursor:records.at(-1)?.event.seq??0}
  }
  const controller={
    async list(){return {items:[{sessionId:'one',cwd}]}},
    page:paged,
    async attachment({attachment:ref}) {
      assert.deepEqual(ref,attachment)
      return {data:doc.toString('base64')}
    },
    async *follow(_request,signal) {
      yield {type:'snapshot',records:log.slice(-2)}
      if (!signal.aborted) await once(signal,'abort')
    },
  }
  const legacyController={...controller,page:undefined}
  const legacyToken='vacp_account_'+randomBytes(32).toString('base64url'), legacyDevice=randomUUID()
  await pool.query(`INSERT INTO vacp_plugin_accounts(id,user_id,plugin,device,plugin_version,token_hash)
    VALUES($1,$2,'dsh','legacy','0.0.1',$3)`,[legacyDevice,user.id,createHash('sha256').update(legacyToken).digest('hex')])
  const server=createServer().listen(0,'127.0.0.1')
  await once(server,'listening')
  const origin='http://127.0.0.1:'+server.address().port
  const stop=installDshConnector(server)
  const sessions=()=>new Map([['one',{id:'one',title:'One',groups:['shared']}]])
  const groups=()=>[{id:'shared',name:'Shared',workspaceShared:true,membersCanChangePermissions:true}]
  const link=connectDshChannel(controller,{},{address:origin,token},space,sessions,()=>true,
    undefined,undefined,()=>false,undefined,groups,undefined,undefined,async()=>true,new Map())
  const legacy=connectDshChannel(legacyController,{},{address:origin,token:legacyToken},space,sessions,()=>true,
    undefined,undefined,()=>false,undefined,groups,undefined,undefined,async()=>true,new Map())
  try {
    for(let i=0;i<100 && (await chat.discover(req,space)).length<2;i++) await delay(20)
    assert.equal((await chat.discover(req,space)).length,2)
    // First pull-up pages from the log end without a cursor.
    const latest=await chat.history(req,space,device,'one')
    assert.deepEqual(latest.messages.map(item=>[item.seq,item.text]),[[4,'消息 4'],[5,'消息 5']])
    assert.equal(latest.hasMore,true)
    assert.equal(latest.before,4)
    // The returned cursor pages further back and reports the exhausted tail.
    const older=await chat.history(req,space,device,'one',String(latest.before))
    assert.deepEqual(older.messages.map(item=>[item.seq,item.text]),[[2,'消息 2'],[3,'消息 3']])
    assert.equal(older.hasMore,true)
    assert.equal(older.before,2)
    const gap=await chat.history(req,space,device,'one','4',undefined,undefined,'2')
    assert.deepEqual(gap.messages.map(item=>item.seq),[3])
    assert.match(gap.messages[0].cacheTag,/^[a-f0-9]{24}$/)
    assert.equal(gap.messages[0].cacheTag,older.messages[1].cacheTag)
    assert.equal(gap.before,2)
    const oldest=await chat.history(req,space,device,'one',String(older.before))
    assert.deepEqual(oldest.messages.map(item=>[item.seq,item.text]),[[1,'消息 1']])
    assert.equal(oldest.hasMore,false)
    // Hosts that predate the capability keep a clear upgrade hint instead of empty pages.
    await assert.rejects(chat.history(req,space,legacyDevice,'one'),{status:409})
    // A malformed cursor is rejected before reaching the device.
    await assert.rejects(chat.history(req,space,device,'one','not-a-seq'),{status:400})
    await assert.rejects(chat.history(req,space,device,'one','4',undefined,undefined,'4'),{status:400})
    log.push(delivery)
    const latestFiles=(await chat.history(req,space,device,'one')).messages.at(-1).files
    assert.deepEqual(latestFiles,[{name:attachment.name,bytes:doc.length,file:0}])
    // Exercise the 600 KiB file below and above the configured cap, independent of deployment defaults.
    await pool.query('UPDATE vacp_file_relay_settings SET enabled=true, download_kib=512 WHERE singleton')
    const download=await chat.downloadFile(req,space,device,'one','6','0')
    const chunks=[]
    for await (const chunk of download.getStream()) chunks.push(chunk)
    assert.deepEqual(Buffer.concat(chunks),doc)
    assert.match(download.getHeaders().disposition,/attachment; filename\*=UTF-8''%/)
    await assert.rejects(chat.downloadFile(req,space,device,'one','7','0'),{status:413})
    await pool.query('UPDATE vacp_file_relay_settings SET download_kib=1024 WHERE singleton')
    const large=await chat.downloadFile(req,space,device,'one','7','0')
    const parts=[]
    for await(const part of large.getStream())parts.push(part)
    assert.deepEqual(Buffer.concat(parts),payload)
    await assert.rejects(chat.downloadFile(req,space,device,'one','6','1'),{status:404})
    await pool.query('UPDATE vacp_file_relay_settings SET enabled=false WHERE singleton')
    await assert.rejects(chat.downloadFile(req,space,device,'one','6','0'),{status:403})
  } finally {link.close();legacy.close();stop();server.closeAllConnections();server.close()}
})
