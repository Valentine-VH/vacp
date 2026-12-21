import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import pg from 'pg'
import { connectDshChannel } from '../../../plugins/dsh/remote-conversations.js'

test('a shared DSH history names the authenticated sender for both viewers', {
  skip: !process.env.VACP_TEST_DATABASE_URL, timeout:20000,
}, async t=>{
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  const admin=new pg.Client({connectionString:url.href})
  await admin.connect()
  const schema='chat_authors_'+randomUUID().replaceAll('-','')
  await admin.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-c search_path='+schema)
  process.env.DATABASE_URL=url.href
  const {pool,migrateIdentity}=await import('../dist/database.js')
  const {IdentityController}=await import('../dist/identity.js')
  const {SystemController}=await import('../dist/system.js')
  const {DshConversationsController,installDshConnector}=await import('../dist/dsh-conversations.js')
  t.after(async()=>{
    await pool.end()
    await admin.query('DROP SCHEMA '+schema+' CASCADE')
    await admin.end()
  })
  await migrateIdentity()
  const auth=new IdentityController(), system=new SystemController(), chat=new DshConversationsController()
  async function register(email) {
    const credentials={email,password:'fixture-password'}
    const user=await auth.register(credentials)
    let cookie
    await auth.login(credentials,{header:(_,v)=>{cookie=v.split(';')[0]}})
    return {user,req:{headers:{cookie}}}
  }
  const owner=await register('owner@example.test'), sender=await register('member@example.test')
  const {id:space}=await auth.create(owner.req,{name:'Shared'})
  await auth.assign(owner.req,space,{email:sender.user.email,role:'member'})
  await system.setNickname(owner.req,sender.user.id,{nickname:'星河'})
  const token='vacp_account_'+randomBytes(32).toString('base64url'), device=randomUUID()
  await pool.query(`INSERT INTO vacp_plugin_accounts(id,user_id,plugin,device,plugin_version,token_hash)
    VALUES($1,$2,'dsh','test','0.0.1',$3)`,[device,owner.user.id,createHash('sha256').update(token).digest('hex')])
  const records=[]
  const modes=new Map()
  const native={isEnabled:agent=>modes.get(agent.id)??false,setEnabled:(agent,value)=>modes.set(agent.id,value)}
  const controller={
    resolveAgent:async id=>({agent:{id,runMaintenance:fn=>fn(),ctx:{get:key=>key==='agentTeams'?native:undefined}}}),
    projections:async()=>({values:{}}),selectModel:async()=>null,
    async prompt({requestId,content}) {
      records.push({event:{type:'user/message',seq:records.length+1,data:{source:{kind:'user',rpcId:requestId},content}}})
    },
    async *follow(_request,signal) {
      yield {type:'snapshot',records}
      if (!signal.aborted) await once(signal,'abort')
    },
  }
  const server=createServer((req,res)=>{
    chat.stream(req,{raw:res,hijack(){}},space,device,req.url.slice(1)).catch(()=>{res.writeHead(404);res.end()})
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  const origin='http://127.0.0.1:'+server.address().port
  const stop=installDshConnector(server)
  const sessions=['one','two'].map(id=>[id,{id,title:id,groups:['shared']}])
  const link=connectDshChannel(controller,{}, {address:origin,token},space,()=>new Map(sessions),()=>true,
    undefined,undefined,()=>false,undefined,()=>[{id:'shared',name:'Shared',workspaceShared:true,membersCanChangePermissions:true}],
    undefined,undefined,async()=>true,new Map(),undefined,undefined,undefined,undefined,undefined,
    {modelController:{catalog:async()=>({groups:[]})}})
  try {
    for(let i=0;i<100 && !(await chat.discover(sender.req,space)).length;i++) await delay(20)
    const catalogue=()=>chat.catalogue(sender.req,space,device,'shared')
    assert.equal((await catalogue()).sessions[0].canChangePermissions,false)
    await assert.rejects(chat.selectPermission(sender.req,space,device,'one',{preset:'read-only'}),{status:403})
    await assert.rejects(chat.teamwork(sender.req,space,device,'one',{enabled:true}),{status:403})
    await auth.assign(owner.req,space,{email:sender.user.email,role:'maintainer'})
    assert.deepEqual(await chat.teamwork(sender.req,space,device,'one',{enabled:true}),{enabled:true})
    assert.equal((await chat.models(owner.req,space,device,'one')).teamwork,true)
    assert.equal((await chat.models(owner.req,space,device,'two')).teamwork,false)
    await chat.teamwork(owner.req,space,device,'one',{enabled:false})
    assert.equal((await catalogue()).sessions[0].canChangePermissions,true)
    await auth.assign(owner.req,space,{email:sender.user.email,role:'member'})
    const send=(who,text)=>chat.prompt(who.req,space,device,'one',{id:randomUUID(),text})
    assert.equal((await send(sender,'same text')).status,'accepted')
    const stamp=async who=>(await chat.catalogue(who.req,space,device,'shared')).sessions.find(session=>session.id==='one').lastSentAt
    const accepted=await stamp(sender)
    assert.ok(accepted>0)
    assert.equal(await stamp(owner),undefined)
    await assert.rejects(chat.prompt(sender.req,space,device,'one',{id:randomUUID(),text:''}),{status:400})
    assert.equal(await stamp(sender),accepted)
    assert.equal((await send(owner,'same text')).status,'accepted')
    async function read(who,session) {
      const response=await fetch(origin+'/'+session,{headers:who.req.headers,signal:AbortSignal.timeout(5000)})
      assert.equal(response.status,200)
      const reader=response.body.pipeThrough(new TextDecoderStream()).getReader()
      let data=''
      try {
        while(true) {
          const {value,done}=await reader.read()
          assert.ok(!done,'stream closed before author metadata')
          data+=value
          const frames=data.split('\n\n').slice(0,-1).filter(s=>s.startsWith('data: ')).map(s=>JSON.parse(s.slice(6)))
          const match=frames.find(f=>f.type==='authors')
          if(match)return match
        }
      } finally {await reader.cancel()}
    }
    const names=frame=>Object.fromEntries(frame.authors.map(a=>[a.name,a.own]))
    assert.deepEqual(names(await read(owner,'one')),{'星河':false,'owner@example.test':true})
    assert.deepEqual(names(await read(sender,'one')),{'星河':true,'owner@example.test':false})
    // The fixture echoes copied records into a second session. Only its own receipt may resolve.
    assert.equal((await chat.prompt(owner.req,space,device,'two',{id:randomUUID(),text:'same text'})).status,'accepted')
    const other=await read(owner,'two')
    assert.equal(other.authors.length,1)
    assert.equal(other.authors[0].name,'owner@example.test')
    await system.setNickname(owner.req,sender.user.id,{nickname:''})
    assert.deepEqual(names(await read(owner,'one')),{'member@example.test':false,'owner@example.test':true})
  } finally {link.close();stop();server.closeAllConnections();server.close()}
})
