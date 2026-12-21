import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {setTimeout as delay} from 'node:timers/promises'
import test from 'node:test'
import pg from 'pg'
import {WebSocket} from 'ws'

test('members see joined instances; closing a device disconnects only the permitted scope and survives reconnect', {
  skip:!process.env.VACP_TEST_DATABASE_URL,timeout:30000,
},async t=>{
  const url=new URL(process.env.VACP_TEST_DATABASE_URL),db=new pg.Client({connectionString:url.href})
  await db.connect()
  const schema='devices_'+randomUUID().replaceAll('-','')
  await db.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-c search_path='+schema)
  process.env.DATABASE_URL=url.href
  const {pool,migrateIdentity}=await import('../dist/database.js')
  t.after(async()=>{await pool.end();await db.query('DROP SCHEMA '+schema+' CASCADE');await db.end()})
  await migrateIdentity()
  const {IdentityController}=await import('../dist/identity.js')
  const {AgentPluginSessionsController,AgentPluginAccountController}=await import('../dist/agent-plugin-sessions.js')
  const {DshConversationsController,installDshConnector}=await import('../dist/dsh-conversations.js')
  const auth=new IdentityController(),directory=new AgentPluginSessionsController(),accounts=new AgentPluginAccountController()
  async function user(name){
    const credentials={email:name+'@example.test',password:'fixture-password'}
    const info=await auth.register(credentials)
    let cookie
    await auth.login(credentials,{header:(_,value)=>{cookie=value.split(';')[0]}})
    return {info,credentials,req:{headers:{cookie}}}
  }
  const root=await user('root'), manager=await user('manager'), host=await user('host'), reader=await user('reader')
  const w=(await auth.create(root.req,{name:'Shared'})).id, w2=(await auth.create(root.req,{name:'Other'})).id
  for(const space of [w,w2])await auth.assign(root.req,space,{email:host.info.email,role:'member'})
  await auth.assign(root.req,w,{email:manager.info.email,role:'admin'})
  await auth.assign(root.req,w,{email:reader.info.email,role:'member'})
  const grant=await accounts.login({...host.credentials,device:'DSH Desktop',plugin:'dsh',version:'0.0.1',console:true})
  const a=randomUUID(),b=randomUUID()
  const server=createServer().listen(0,'127.0.0.1')
  await once(server,'listening')
  const stop=installDshConnector(server),sockets=[]
  t.after(()=>{for(const ws of sockets) ws.terminate();stop();server.close()})
  async function connect(workspace,instanceId,allow=true){
    const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/api/v1/dsh-connector/ws')
    sockets.push(ws);await once(ws,'open')
    const next=once(ws,allow?'message':'close')
    ws.send(JSON.stringify({type:'hello',v:1,workspace,token:grant.accountToken,instance:{instanceId,hostName:'host',version:'0.0.1'}}))
    const [result]=await next
    if(!allow){assert.equal(result,1008);return}
    assert.equal(JSON.parse(result).type,'welcome')
    ws.send(JSON.stringify({type:'catalog',sessions:[],groups:[]}))
    return ws
  }
  const ws=await connect(w,a), other=await connect(w2,a), sibling=await connect(w2,b)
  const list=who=>directory.list(who.req,w)
  let record
  for(let i=0;i<60;i++){
    record=(await list(reader))[0]
    if(record?.instances[0]?.online)break
    await delay(30)
  }
  assert.deepEqual(record.instances.map(i=>i.id),[a])
  assert.equal(record.instances[0].online,true)
  const instanceJoinedAt=record.instances[0].joinedAt
  assert.ok(Number.isFinite(Date.parse(instanceJoinedAt)))
  assert.equal(record.canManage,false)
  const {session}=await accounts.consoleSession({headers:{authorization:'Bearer '+grant.accountToken}},{grant:grant.consoleGrant})
  const consoleReq={headers:{cookie:'vacp_session='+session,'x-vacp-console-instance':a}}
  const [current]=await directory.list(consoleReq,w,'members')
  assert.equal(current.currentLogin,true)
  assert.deepEqual(current.instances.filter(i=>i.currentInstance).map(i=>i.id),[a])
  const [web]=await directory.list({headers:{...host.req.headers,'x-vacp-console-instance':a}},w,'members')
  assert.equal(web.currentLogin,false)
  assert.equal(web.instances.some(i=>i.currentInstance),false)
  const [chatInventory]=await directory.list(consoleReq,w)
  assert.equal(chatInventory.instances.some(i=>i.currentInstance),false)
  const [inventory]=await directory.list(manager.req,w,'members')
  assert.deepEqual(new Map(inventory.instances.map(i=>[i.id,[i.canManage,i.inventoryOnly]])),
    new Map([[a,[true,false]],[b,[false,true]]]))
  const [memberInventory]=await directory.list(reader.req,w,'members')
  assert.deepEqual(memberInventory.instances.map(i=>i.id),[a])
  const chat=new DshConversationsController()
  assert.deepEqual(await chat.discover(reader.req,w),[])
  const [ownDevice]=await chat.discover(host.req,w)
  assert.equal(ownDevice.joinedAt,new Date(instanceJoinedAt).toISOString())
  // Existing instances without a recorded registration time use their login's date.
  await pool.query('UPDATE vacp_plugin_account_instances SET created_at=NULL WHERE account_id=$1 AND id=$2',[record.id,b])
  const siblingDevice=(await chat.discover(host.req,w2)).find(device=>device.instanceId===b)
  assert.equal(siblingDevice.joinedAt,new Date(record.createdAt).toISOString())
  await assert.rejects(directory.closeDevice(reader.req,w,record.id,a),{status:403})
  await assert.rejects(directory.closeDevice(manager.req,w,record.id,b),{status:404})
  const disconnected=once(ws,'close')
  await directory.closeDevice(manager.req,w,record.id,a)
  assert.equal((await disconnected)[0],1008)
  assert.deepEqual(await list(reader),[])
  assert.equal(other.readyState,WebSocket.OPEN)
  await connect(w,a,false)
  const global=once(other,'close')
  await directory.closeDevice(host.req,w2,record.id,a)
  assert.equal((await global)[0],1008)
  assert.equal(sibling.readyState,WebSocket.OPEN)
  await connect(w2,a,false)
  const offline=once(sibling,'close')
  sibling.close();await offline
  await delay(40)
  const remaining=(await directory.list(host.req,w2))[0]
  assert.deepEqual(remaining.instances.map(i=>[i.id,i.online]),[[b,false]])
  await directory.closeDevice(host.req,w2,record.id,b)
  assert.deepEqual(await directory.list(host.req,w2),[])
  await connect(w2,b,false)
  await assert.rejects(accounts.workspaces({headers:{authorization:'Bearer '+grant.accountToken}}),{status:401})
})
