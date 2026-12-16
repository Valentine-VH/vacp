import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import pg from 'pg'

const hash=text=>createHash('sha256').update(text).digest('hex')
const token=()=>randomBytes(32).toString('base64url')

test('20 MiB uploads are scoped, quota controlled and transferred exactly once',{skip:!process.env.VACP_TEST_DATABASE_URL},async t=>{
  const schema='large_upload_'+randomUUID().replaceAll('-','')
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  const admin=new pg.Client({connectionString:url.href})
  await admin.connect()
  await admin.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-csearch_path='+schema)
  process.env.DATABASE_URL=url.href
  const {migrateIdentity,pool}=await import('../dist/database.js')
  t.after(async()=>{
    await pool.end()
    await admin.query('DROP SCHEMA '+schema+' CASCADE')
    await admin.end()
  })
  await migrateIdentity()
  const {AgentTeamsController}=await import('../dist/agent-teams.js')
  const {checkRoomAccess}=await import('../dist/team-stream-access.js')
  const {rewriteMobileUrl}=await import('../dist/mobile-access.js')
  const api=new AgentTeamsController()
  const workspace=randomUUID(),user=randomUUID(),room=randomUUID(),other=randomUUID()
  const browser=token(),mobile='vacp_ma_'+token()
  const request={headers:{cookie:'vacp_session='+browser}}
  await pool.query("INSERT INTO vacp_users(id,email,salt,secret) VALUES($1,'test@example.test','unused','')",[user])
  await pool.query("INSERT INTO vacp_sessions VALUES($1,$2,now()+interval '1 hour')",[hash(browser),user])
  await pool.query(`INSERT INTO vacp_mobile_sessions(id,user_id,device,access_hash,refresh_hash,access_until,expires_at)
    VALUES($1,$2,'Mobile',$3,$4,now()+interval '1 hour',now()+interval '1 day')`,[randomUUID(),user,hash(mobile),token()])
  await pool.query("INSERT INTO vacp_workspaces VALUES($1,'Room test')",[workspace])
  await pool.query("INSERT INTO vacp_members VALUES($1,$2,'owner')",[workspace,user])
  await pool.query("INSERT INTO vacp_chat_rooms(id,workspace_id,kind) VALUES($1,$3,'group'),($2,$3,'group')",[room,other,workspace])
  await pool.query("INSERT INTO vacp_chat_people VALUES($1,$2)",[room,user])

  const req={headers:{cookie:'vacp_session='+browser}}
  const {uploadParts}=await import('../../web/src/components/chat/upload-parts.ts')
  const blob=new File([randomBytes(20*1024*1024)],'测试.bin')
  const progress=[]
  let retries=0
  const files=await uploadParts([blob],async (_,method,body)=>{
    const ack=await api.upload(req,workspace,room,body)
    if(body.part===1 && !retries++)throw new Error('lost acknowledgement')
    return ack
  },'uploads',randomUUID,async part=>Buffer.from(await part.arrayBuffer()).toString('base64'),n=>progress.push(n))
  assert.equal(retries,2)
  assert.equal(progress.at(-1),100)
  const input={files,content:'字'.repeat(16000),clientMessageId:randomUUID()}
  const {resolveFiles}=await import('../dist/upload-parts.js')
  const {inTransaction}=await import('../dist/database.js')
  const {readFileRelaySettings}=await import('../dist/file-relay-settings.js')
  const settings=await readFileRelaySettings()
  const read=scope=>inTransaction(db=>resolveFiles(db,scope,files,settings,false))
  await assert.rejects(read([workspace,user,'team:'+other]),{status:400})
  await assert.rejects(read([workspace,randomUUID(),'team:'+room]),{status:400})
  await assert.rejects(read([randomUUID(),user,'team:'+room]),{status:400})
  await pool.query('UPDATE vacp_workspace_cache_policy SET quota_mib=20 WHERE workspace_id=$1',[workspace])
  await assert.rejects(api.upload(req,workspace,room,{uploadId:randomUUID(),part:0,data:'YQ=='}),{status:503})
  await assert.rejects(api.send(req,workspace,room,{...input,content:input.content+'字'}),{status:400})
  const {sendWithFiles}=await import('../dist/dsh-conversations.js')
  const {attachmentInbox}=await import('../../../plugins/dsh/remote-conversations.js')
  const inbox=attachmentInbox()
  t.after(()=>inbox.clear())
  let received,frames=0
  const ws={readyState:1,bufferedAmount:0,send(raw,done){
    assert.ok(Buffer.byteLength(raw)<256*1024)
    const msg=JSON.parse(raw)
    inbox.receive(msg)
    if(msg.type==='upload-part')frames++
    else received=msg
    done?.()
  }}
  const payload=await read([workspace,user,'team:'+room])
  assert.ok(await sendWithFiles({ws,largeFiles:true},{type:'team-prompt',files:payload},()=>true))
  assert.ok(frames>100)
  assert.ok(Buffer.from(received.files[0].data,'base64').equals(Buffer.from(await blob.arrayBuffer())))
  assert.throws(()=>inbox.receive({type:'upload-part',transfer:'bad',sequence:1,index:0,data:'YQ=='}))
  await api.send(req,workspace,room,input)
  await api.send(req,workspace,room,input)
  assert.equal((await pool.query('SELECT 1 FROM vacp_upload_parts')).rowCount,0)
  const cached=await pool.query('SELECT file_id FROM vacp_team_file_cache')
  assert.equal(cached.rowCount,1)
  const response=await api.download(req,workspace,room,cached.rows[0].file_id)
  const chunks=[]
  for await (const chunk of response.getStream()) chunks.push(chunk)
  assert.ok(Buffer.concat(chunks).equals(Buffer.from(await blob.arrayBuffer())))
})
