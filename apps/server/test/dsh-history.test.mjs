import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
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
  const since=Date.now()-13000
  const children=new Map([['child',{parent:'one',running:true,tokens:1234,
    timing:{settledMs:0,active:{since,through:since+20}}}],
    ['nested',{parent:'child',running:false,timing:{settledMs:9000,lastTurnCompleted:true}}]])
  const identities={
    one:{subagentCatalog:[{id:'child',mode:'continuable',name:'test-a',label:'测试 A'},
      {id:'remote',mode:'external',name:'outside'}]},
    child:{subagent:{mode:'continuable',seq:3},subagentCatalog:[{id:'nested',mode:'one-shot'}]},
    nested:{subagent:{mode:'one-shot',seq:3},subagentCatalog:[]},
  }
  const delegated={event:{type:'user/message',seq:4,data:{source:{kind:'agent-message'},message:{
    content:[{type:'text',text:'Agent root sent a message: '},{type:'text',text:'子任务'}]}}}}
  const addresses=[]
  let hostLimit=2
  const paged=async request=>{
    if(request.address.kind==='subagent'){
      if (request.turnWindow) {
        const duration=request.address.childSessionId==='child'?13000:9000
        return {records:[
          {event:{seq:4,type:'turn/start',time:since,data:{turn:2}}},
          record(5,'不应出现在上级的时间信息中'),
          {event:{seq:6,type:'turn/end',time:since+duration,data:{turn:2}}},
        ],hasMore:false}
      }
      addresses.push(request.address)
      return {records:[record(1,'继承的父记录'),delegated,record(5,'先前的回复')],hasMore:true}
    }
    if (request.throughSeq===6) return {records:[delivery]}
    if (request.throughSeq===7) return {records:[presented]}
    const before=request.beforeSeq
    const end=before===undefined ? log.length : log.findIndex(item=>item.event.seq>=before)
    const records=log.slice(0,end===-1?log.length:end).slice(-Math.min(hostLimit,request.maxMessages))
    return {records,hasMore:records.length>0 && records[0].event.seq>1,cursor:records.at(-1)?.event.seq??0}
  }
  const controller={
    async projections({sessionId}){return {values:identities[sessionId]}},
    async list(){return {items:[{sessionId:'one',cwd}]}},
    page:paged,
    async attachment({attachment:ref}) {
      assert.deepEqual(ref,attachment)
      return {data:doc.toString('base64')}
    },
    async *follow({address},signal) {
      addresses.push(address)
      const child=address.kind==='subagent'
      yield {type:'snapshot',records:child?[record(6,'子任务结果')]:log.slice(-2),hasMore:true,
        projections:{values:child?identities[address.childSessionId]:{subagentCatalog:[]}}}
      // The first child can be spawned after the viewer has opened the parent.
      if (!child) yield {type:'event',event:{type:'subagent/catalog',seq:8,time:Date.now(),data:{childId:'child'}}}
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
    undefined,undefined,()=>false,undefined,groups,undefined,undefined,async()=>true,new Map(),
    undefined,undefined,undefined,undefined,undefined,undefined,undefined,()=>children)
  const legacy=connectDshChannel(legacyController,{},{address:origin,token:legacyToken},space,sessions,()=>true,
    undefined,undefined,()=>false,undefined,groups,undefined,undefined,async()=>true,new Map())
  try {
    for(let i=0;i<100 && (await chat.discover(req,space)).length<2;i++) await delay(20)
    assert.equal((await chat.discover(req,space)).length,2)
    async function open(branch) {
      const raw=Object.assign(new EventEmitter(),{frames:[],writeHead(){},flushHeaders(){},
        write(text){if(text.startsWith('data: '))this.frames.push(JSON.parse(text.slice(6)))},
        end(){this.writableEnded=true;this.emit('close')}})
      await chat.stream(req,{raw,hijack(){}},space,device,'one',undefined,branch)
      for(let i=0;i<100 && !raw.frames.some(f=>f.type==='subagents' && (branch || f.items.length) || f.type==='subagent-unavailable');i++)await delay(10)
      return raw
    }
    const parent=await open(),sub=await open('child'),nested=await open('child.nested')
    const live=parent.frames.find(f=>f.type==='subagents' && f.items.length)
    assert.deepEqual(live.items.map(i=>[i.id,i.status]),
      [['child','running'],['remote','external']])
    assert.equal(live.items[0].runs[0].live,true)
    assert.equal(live.items[0].runs[0].start,since)
    assert.ok(live.items[0].runs[0].end<=live.measuredAt)
    assert.equal(live.items[1].runs,undefined)
    assert.equal(sub.frames[0].messages[0].text,'子任务结果')
    assert.equal(sub.frames[0].before,6)
    assert.equal(sub.frames.find(f=>f.type==='subagents').current.tokens,1234)
    assert.equal(nested.frames.find(f=>f.type==='subagents').current.duration,9000)
    assert.ok(!sub.frames.some(f=>['question','commands','permission','queue','model'].includes(f.type)))
    const address={kind:'subagent',parentSessionId:'child',childSessionId:'nested',mode:'one-shot'}
    assert.deepEqual(addresses.at(-1),address)
    const history=branch=>chat.history(req,space,device,'one','6',undefined,undefined,undefined,branch)
    const previous=await history('child.nested')
    assert.deepEqual(addresses.at(-1),address)
    assert.deepEqual(previous.messages.map(m=>m.text),['子任务','先前的回复'])
    assert.equal(previous.hasMore,false)
    for(const branch of ['nested','child.remote','remote','missing'])await assert.rejects(history(branch),{status:404})
    assert.equal((await open('nested')).frames[0].type,'subagent-unavailable')
    children.set('child',{parent:'one',running:false,timing:{settledMs:13000,lastTurnCompleted:true}})
    link.subagentsChanged()
    for(let i=0;i<100 && !parent.frames.some(f=>f.items?.[0]?.status==='completed' && f.items[0].runs?.length);i++)await delay(10)
    const completed=parent.frames.filter(f=>f.type==='subagents').at(-1).items[0]
    assert.equal(completed.duration,13000)
    assert.deepEqual(completed.runs,[{turn:2,start:since,end:since+13000}])
    assert.deepEqual(sub.frames.filter(f=>f.type==='subagents').at(-1).items[0].runs,[{turn:2,start:since,end:since+9000}])
    children.delete('child')
    link.subagentsChanged()
    for(let i=0;i<100 && !nested.writableEnded;i++)await delay(10)
    assert.ok(sub.writableEnded && nested.writableEnded && !parent.writableEnded)
    parent.end()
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
    // The same connection can become ready without reinstalling the plugin.
    await assert.rejects(chat.history(req,space,legacyDevice,'one'),{status:409,message:/历史读取接口/})
    legacyController.events=paged
    const recovered=await chat.history(req,space,legacyDevice,'one')
    assert.deepEqual(recovered.messages.map(m=>m.seq),[4,5])
    // A malformed cursor is rejected before reaching the device.
    await assert.rejects(chat.history(req,space,device,'one','not-a-seq'),{status:400})
    await assert.rejects(chat.history(req,space,device,'one','4',undefined,undefined,'4'),{status:400})
    log.push(delivery)
    const latestFiles=(await chat.history(req,space,device,'one')).messages.at(-1).files
    assert.deepEqual(latestFiles,[{name:attachment.name,bytes:doc.length,file:0}])
    const long='中文🐳'.repeat(30000)
    log.push(record(8,long+'甲'),record(9,long+'乙'))
    const tail=await chat.history(req,space,device,'one')
    assert.deepEqual(tail.messages.map(row=>row.seq),[9])
    assert.ok(tail.messages[0].text===long+'乙')
    assert.equal(tail.before,9)
    assert.equal(tail.hasMore,true)
    const prior=await chat.history(req,space,device,'one',String(tail.before))
    assert.ok(prior.messages.at(-1)?.text===long+'甲')
    log.length=0
    hostLimit=48
    for (let i=0;i<12;i++) {
      log.push({event:{seq:i*2+1,type:'user/message',data:{source:{kind:'user'},content:[{type:'text',text:'问题'+i}]}}},
        record(i*2+2,'回答'+i))
    }
    let cursor
    for (const [start,count] of [[15,10],[5,10],[1,4]]) {
      const page=await chat.history(req,space,device,'one',cursor)
      assert.deepEqual(page.messages.map(row=>row.seq),Array.from({length:count},(_,i)=>start+i))
      assert.equal(page.hasMore,start!==1)
      cursor=String(page.before)
    }
    // Select two non-adjacent turns across multiple pages of the host's history.
    const insights=new (await import('../dist/conversation-insights.js')).ConversationInsightsController()
    hostLimit=6
    const summary=await insights.analyze(req,space,{scope:space,device,group:'shared',mode:'summary',
      sessions:[{id:'one',seqs:[7,8,21,22]}]})
    const [draft]=summary.candidates
    assert.equal(draft.kind,'summary')
    assert.match(draft.content,/问题3/)
    assert.match(draft.content,/回答10/)
    assert.doesNotMatch(draft.content,/问题4|回答9|回答11/)
    assert.deepEqual(draft.sources.map(s=>[s.plugin,s.session,s.from,s.to]),[['dsh','one',7,22]])
    assert.deepEqual(draft.sources[0].seqs,[7,8,21,22])
    const saved=await insights.save(req,space,draft)
    assert.deepEqual((await insights.note(req,space,saved.id)).sources,draft.sources)
    const selection={scope:space,device,group:'shared',mode:'summary',sessions:[{id:'one',seqs:[7,99]}]}
    await assert.rejects(insights.analyze(req,space,selection),{status:409})
    await assert.rejects(insights.analyze(req,space,{...selection,group:'not-shared'}),{status:403})
    await assert.rejects(insights.analyze(req,space,{...selection,scope:randomUUID()}),{status:403})
    await assert.rejects(insights.analyze(req,space,{...selection,mode:'discover',sessions:[{id:'one'},{id:'one'}]}),{status:400})
    hostLimit=48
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
