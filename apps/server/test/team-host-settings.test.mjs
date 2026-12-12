import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import pg from 'pg'
import { mountRemoteConversations } from '../../../plugins/dsh/remote-conversations.js'

test('DSH owns per-workspace Team settings and confirms changes over its live connector', {
  skip:!process.env.VACP_TEST_DATABASE_URL, timeout:55000,
}, async t=>{
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  const db=new pg.Client({connectionString:url.href})
  await db.connect()
  const schema='team_hosts_'+randomUUID().replaceAll('-','')
  await db.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-c search_path='+schema)
  process.env.DATABASE_URL=url.href
  const {migrateIdentity,pool}=await import('../dist/database.js')
  t.after(async()=>{await pool.end();await db.query('DROP SCHEMA '+schema+' CASCADE');await db.end()})
  await migrateIdentity()
  const {DshConversationsController,installDshConnector}=await import('../dist/dsh-conversations.js')
  const {IdentityController}=await import('../dist/identity.js')
  const api=new DshConversationsController(), identity=new IdentityController()
  async function register(email) {
    const credentials={email,password:'fixture-password'}
    const user=await identity.register(credentials)
    let cookie
    await identity.login(credentials,{header:(_,value)=>{cookie=value.split(';')[0]}})
    return {user,req:{headers:{cookie}}}
  }
  const owner=await register('owner@example.test'), other=await register('peer@example.test')
  const {id:space}=await identity.create(owner.req,{name:'Work'})
  const {id:second}=await identity.create(owner.req,{name:'Other'})
  await identity.assign(owner.req,space,{email:other.user.email,role:'member'})
  const spaces=[{id:space,role:'owner'},{id:second,role:'owner'}]
  const accountId=randomUUID(), instance={instanceId:randomUUID(),hostName:'Dev',version:'0.0.1'}
  const token='vacp_account_'+randomBytes(32).toString('base64url')
  await pool.query("INSERT INTO vacp_plugin_accounts(id,user_id,plugin,device,plugin_version,token_hash) VALUES($1,$2,'dsh','test','0.0.1',$3)",
    [accountId,owner.user.id,createHash('sha256').update(token).digest('hex')])
  const server=createServer((req,res)=>{
    if (req.url!=='/api/v1/agent-plugin-auth/account/workspaces' || req.headers.authorization!=='Bearer '+token) {
      res.writeHead(403);res.end();return
    }
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(spaces))
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  const stop=installDshConnector(server)
  const account={address:'http://127.0.0.1:'+server.address().port,token}
  let route,record,bridge
  const profile=await mkdtemp(join(tmpdir(),'vacp-team-wire-'))
  t.after(()=>rm(profile,{recursive:true,force:true}))
  const sessions=[], prompts=new Map(), hooks=new Map()
  let delegate,workerId
  const marker=randomUUID()
  const approvalPolicies=new Map()
  const approval={setPolicy:(agent,value)=>approvalPolicies.set(agent.session.id,value),overrideOf:session=>approvalPolicies.get(session.id)}
  const teamModes=new Map()
  const nativeTeam={isEnabled:agent=>teamModes.get(agent.session.id)??false,setEnabled:(agent,value)=>teamModes.set(agent.session.id,value)}
  const agentFor=id=>({session:{id},runMaintenance:fn=>fn(),ctx:{get:key=>key==='agentTeams'?nativeTeam:key==='approval'?approval:undefined,
    tools:{register(tool){if (tool.name==='vacp_team_delegate') delegate=tool;return ()=>{if(delegate===tool)delegate=undefined}}}}})
  const agents=new Map()
  const ctx={
    profileContext:{name:'dev',dir:profile},workspaceRegistry:{list:()=>[],archivedSessionIds:[]},
    get:key=>key==='permissionPresets'?{setPreset:({preset})=>({currentValue:preset})}:undefined,
    sessionController:{
      list:async()=>({items:sessions}),create:async input=>{sessions.push(input);agents.set(input.sessionId,agentFor(input.sessionId));return input},
      resolveAgent:async id=>({agent:agents.get(id)}),prompt:async input=>{prompts.set(input.sessionId,input)},
      async *follow({address:{sessionId}}){
        yield {type:'snapshot',records:[]}
        const {requestId,content}=prompts.get(sessionId)
        const payload=JSON.parse(content[0].text.split('\n')[1])
        const source={kind:'user',rpcId:requestId}
        const agent=agents.get(sessionId)
        assert.equal(hooks.get('agent/pre-step')({agent,messages:[{source}],turn:1},()=>({kind:'enter'})).kind,'enter')
        yield {type:'event',event:{type:'turn/start',data:{turn:1}}}
        yield {type:'event',event:{type:'user/message',data:{source}}}
        let text=marker
        if (payload.collaborators.length) {
          await delegate.execute({targetAgentId:workerId,input:'返回标记'},{agent})
          text='等待审阅'
        } else if (payload.childResults.length) text='汇总 '+payload.childResults[0].result
        yield {type:'event',event:{type:'assistant/message',data:{content:[{type:'text',text}]}}}
        yield {type:'event',event:{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}}
      },
    },on:(event,fn)=>hooks.set(event,fn),effect:fn=>fn(),
    webServer:{register(entry){route=entry.handler}},
    credentials:{readRecord:async()=>record,modifyRecord:async(_,fn)=>{record=await fn(record)}},
  }
  function start(){return mountRemoteConversations(ctx,async()=>account,fn=>fn(),instance)}
  async function local(scope,query='',kind='owner') {
    let status,data
    await route({method:query?'POST':'GET',url:'/?workspace='+scope+query,headers:{'x-vacp-account-action':'1'}},
      {writeHead(code){status=code},end(json){data=JSON.parse(json)}},{principal:{kind}})
    return {status,data}
  }
  async function until(check,timeout=7500) {
    const end=Date.now()+timeout
    while(Date.now()<end){if(await check())return;await delay(40)}
    assert.fail('timed out waiting for '+check.toString())
  }
  const read=async()=>(await api.teamHosts(owner.req,space))[0]
  const node=async()=>(await pool.query('SELECT id,last_seen FROM vacp_mock_nodes WHERE workspace_id=$1 AND dsh_instance_id=$2',[space,instance.instanceId])).rows[0]
  const routeId=accountId+'~'+instance.instanceId
  const toggle=(enabled,req=owner.req,workspace=space)=>api.setTeamExecution(req,workspace,routeId,{enabled})
  try {
    bridge=start()
    assert.deepEqual((await local(space)).data.teamSettings,{enabled:false,webAllowed:true})
    assert.equal((await local(space,'&teamEnabled=1','guest')).status,403)
    assert.equal((await local('default','&teamEnabled=1')).status,400)
    assert.equal((await local(space,'&teamEnabled=1&webConfigAllowed=1')).status,400)
    assert.equal((await local(space,'&webConfigAllowed=0')).status,200)
    assert.equal((await local(space,'&teamEnabled=1')).status,200)
    await until(async()=>(await read())?.enabled)
    await until(async()=>(await node())?.last_seen)
    const original=(await node()).id
    const {AgentPluginAccountController,AgentPluginSessionsController}=await import('../dist/agent-plugin-sessions.js')
    const reporter=new AgentPluginAccountController(), logins=new AgentPluginSessionsController()
    const report=fields=>reporter.reportInstance({headers:{authorization:'Bearer '+token}},{...instance,...fields})
    await report({serviceAlias:'正式环境'})
    assert.equal((await read()).serviceAlias,'正式环境')
    const reported=(await logins.list(owner.req,space)).find(login=>login.id===accountId).instances[0]
    assert.equal(reported.serviceAlias,'正式环境')
    assert.equal(reported.hostName,instance.hostName)
    await assert.rejects(report({serviceAlias:'x'.repeat(49)}),{status:400})
    assert.deepEqual(await api.discover(owner.req,space),[])
    assert.deepEqual(await api.teamHosts(other.req,space),[])
    await assert.rejects(toggle(false),{status:403})
    assert.equal((await local(space,'&webConfigAllowed=1')).status,200)
    await until(async()=>(await read())?.webAllowed)
    await assert.rejects(toggle(false,other.req),{status:404})
    // The global Web setting exposes every joined workspace. Enabling or
    // disabling Team in one workspace must not change the other's switch.
    await until(async()=>(await api.teamHosts(owner.req,second))[0]?.webAllowed)
    assert.deepEqual(await toggle(false,owner.req,second),{enabled:false,webAllowed:true})
    assert.equal((await read()).enabled,true)
    await assert.rejects(toggle(false,other.req,second),{status:404})
    assert.deepEqual(await toggle(false),{enabled:false,webAllowed:true})
    await until(async()=>(await node())?.last_seen===null)
    assert.equal((await local(space)).data.teamSettings.enabled,false)
    bridge.close()
    await until(async()=>!await read())
    bridge=start()
    await bridge.sync(account,spaces)
    await until(async()=>(await read())?.webAllowed)
    assert.deepEqual(await toggle(true),{enabled:true,webAllowed:true})
    await until(async()=>(await node())?.last_seen)
    assert.equal((await node()).id,original)
    const {AgentTeamsController}=await import('../dist/agent-teams.js')
    const team=new AgentTeamsController()
    assert.equal((await read()).serviceAlias,'正式环境')
    assert.equal((await team.directory(owner.req,space)).find(row=>row.id===original).serviceAlias,'正式环境')
    const {id:room}=await team.create(owner.req,space,{name:'协作',kind:'group',userIds:[],agentIds:[original]})
    workerId=(await team.addSessionMember(owner.req,space,room,{nodeId:original,displayName:'审阅摘要',binding:'fixed',duty:'worker'})).id
    const roster=(await team.list(owner.req,space)).find(row=>row.id===room).participants
    const worker=roster.find(row=>row.id===workerId)
    assert.equal(worker.memberName,'审阅摘要')
    assert.equal(worker.hostName,instance.hostName)
    assert.equal(worker.instanceId,instance.instanceId)
    assert.equal(worker.email,owner.user.email)
    assert.equal(worker.name,'审阅摘要')
    assert.ok(roster.find(row=>row.id===original).name.startsWith('正式环境 · '))
    await report({serviceAlias:''})
    assert.equal((await read()).serviceAlias,null)
    const direct={kind:'direct',userIds:[other.user.id],agentIds:[]}
    const {id:dm}=await team.create(owner.req,space,direct)
    assert.equal((await team.create(other.req,space,{kind:'direct',userIds:[owner.user.id],agentIds:[]})).id,dm)
    assert.equal((await team.list(other.req,space)).find(r=>r.id===dm).memberChat,true)
    assert.equal((await team.list(owner.req,space)).find(r=>r.id===room).memberChat,false)
    assert.deepEqual((await team.list(owner.req,space,'member')).map(r=>r.id),[dm])
    await team.send(other.req,space,dm,{content:'私聊测试'})
    assert.equal((await team.messages(owner.req,space,dm))[0].body,'私聊测试')
    await team.settings(owner.req,space,room,{replyMode:'leader',leaderId:original,dshTeamwork:true})
    await team.send(owner.req,space,room,{content:'请另一位成员返回标记并汇总'})
    await until(async()=>(await team.messages(owner.req,space,room))[0]?.agentReply==='汇总 '+marker,25000)
    assert.equal(sessions.length,2)
    assert.deepEqual(sessions.map(s=>teamModes.get(s.sessionId)),[true,true])
    assert.equal((await team.messages(owner.req,space,room))[0].childTasks[0].result,marker)
    assert.equal((await local(space)).data.sessions.length,0)
    assert.deepEqual((await local(second)).data.teamSettings,{enabled:false,webAllowed:true,preset:'workspace-write'})
    assert.equal((await local(space,'&webConfigAllowed=0')).status,200)
    await until(async()=>(await read())?.webAllowed===false)
    await assert.rejects(toggle(false),{status:403})
    await pool.query("UPDATE vacp_users SET platform_role='user' WHERE id=$1",[owner.user.id])
    await pool.query("UPDATE vacp_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2",[space,owner.user.id])
    await assert.rejects(api.teamHosts(owner.req,space),{status:404})
    await assert.rejects(toggle(true),{status:404})
  } finally {bridge?.close();stop();server.closeAllConnections();server.close()}
})
