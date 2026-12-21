import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { sessionTeamwork,recoverTeamImages,syncTeamWorkspaces,isTeamDirectory,runTeamPrompt,teamSessionPrefix,teamStepPolicy } from '../team-run.js'
import { availableSessions } from '../remote-conversations.js'

function approvalHost() {
  const policies=new Map()
  return {
    setPolicy:(agent,policy)=>policies.set(agent.session.id,policy),
    overrideOf:session=>policies.get(session.id),
  }
}

test('recover a 226 KiB legacy Team image only from the matching admitted turn and its explicit delivery',async t=>{
  const base=await realpath(await mkdtemp(join(tmpdir(),'vacp-image-')))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const workspace=randomUUID(),room=randomUUID(),member=randomUUID(),requester=randomUUID()
  const session=teamSessionPrefix+room+'-'+member,cwd=join(base,'vacp-team',workspace,room,member)
  await mkdir(cwd,{recursive:true})
  const name='vacp_memory_summary_20261203.png',path=join(cwd,name),image=Buffer.alloc(226*1024)
  Buffer.from('89504e470d0a1a0a','hex').copy(image)
  await writeFile(path,image)
  const reply='['+name+']('+path+')'
  const input='重新发布',admission='Team\n'+JSON.stringify({content:input,requestedByUserId:requester})
  const records=[
    {type:'user/message',data:{source:{kind:'user',rpcId:'vacp:team:'+randomUUID()},content:[{type:'text',text:admission}]}},
    {type:'deliverables/presented',data:{files:[{path}]}},
    {type:'assistant/message',data:{text:reply}},
    {type:'turn/end',time:Date.now()+1,data:{reason:{kind:'completed'}}},
  ]
  const controller={list:async()=>({items:[{sessionId:session,cwd}]}),page:async()=>({records:records.map(event=>({event}))})}
  const job={id:randomUUID(),room,member,requester,session,digest:hash(reply),inputDigest:hash(input),limits:{enabled:true,maxFiles:3,maxTotalKiB:256}}
  const recover=()=>recoverTeamImages(controller,base,workspace,job,f=>f.event.type==='assistant/message'?{role:'assistant',text:reply}:undefined,new AbortController().signal)
  assert.deepEqual(await recover(),[{name,data:image.toString('base64')}])
  const ended=records.at(-1)
  ended.time=1
  assert.deepEqual(await recover(),[])
  ended.time=Date.now()+1
  job.inputDigest=hash('另一个任务')
  assert.deepEqual(await recover(),[])
  job.inputDigest=hash(input)
  records.splice(1,1)
  assert.deepEqual(await recover(),[])
})

test('Team exports only files presented in the admitted turn and within its working directory and relay budget',async t=>{
  const base=await realpath(await mkdtemp(join(tmpdir(),'vacp-present-')))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const workspace=randomUUID(),id=randomUUID(),context={workspaceId:workspace,roomId:randomUUID(),targetAgentId:randomUUID()}
  const image=Buffer.from('iVBORw0KGgo=','base64')
  let prompt,cwd
  const controller={
    list:async()=>({items:[]}), create:async info=>{cwd=info.cwd;return info},
    resolveAgent:async()=>({agent:{session:{id},ctx:{get:()=>approval},runMaintenance:fn=>fn()}}),
    prompt:async input=>{prompt=input},
    async *follow(){
      yield {type:'snapshot',records:[]}
      const presented=paths=>({type:'event',event:{type:'deliverables/presented',data:{files:paths.map(path=>({path}))}}})
      yield presented(['old.png'])
      yield {type:'event',event:{type:'user/message',data:{source:{rpcId:prompt.requestId}}}}
      await writeFile(join(cwd,'memory_summary.png'),image)
      await writeFile(join(cwd,'large.png'),Buffer.alloc(1025))
      await writeFile(join(base,'private.txt'),'other session')
      yield presented([join(cwd,'memory_summary.png'),'large.png',join(base,'private.txt')])
      yield {type:'event',event:{type:'turn/end',data:{reason:{kind:'completed'}}}}
    },
  }
  const approval=approvalHost()
  const result=await runTeamPrompt(controller,base,workspace,{id,input:'报告',context,outputLimits:{enabled:true,maxFiles:3,maxTotalKiB:1}},
    new AbortController().signal,()=>undefined,async()=>[],()=>{},undefined,{setPreset:({preset})=>({currentValue:preset})})
  assert.deepEqual(result.files,[{name:'memory_summary.png',data:image.toString('base64')}])
  assert.match(result.text,/部分文件未同步/)
})

test('the Team image tool delivers bytes even when DSH only emits text in its reply stream',async t=>{
  const base=await realpath(await mkdtemp(join(tmpdir(),'vacp-publish-')))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const workspace=randomUUID(),id=randomUUID(),context={workspaceId:workspace,roomId:randomUUID(),targetAgentId:randomUUID()}
  const name='summary.png',data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh1sAAAAASUVORK5CYII='
  let cwd,request,tool,disposed=false
  const approval=approvalHost()
  const agent={session:{id},runMaintenance:fn=>fn(),ctx:{get:()=>approval,tools:{
    register(handler){tool=handler;return ()=>{disposed=true}},
  }}}
  const controller={list:async()=>({items:[]}),create:async item=>{cwd=item.cwd;return item},
    resolveAgent:async()=>({agent}),prompt:async item=>{request=item},
    async *follow(){
      yield {type:'snapshot',records:[]}
      yield {type:'event',event:{type:'user/message',data:{source:{rpcId:request.requestId}}}}
      await writeFile(join(cwd,name),Buffer.from(data,'base64'))
      assert.equal(tool.name,'vacp_team_publish_image')
      assert.match(await tool.execute({path:name},{agent}),/已加入/)
      await assert.rejects(tool.execute({path:'../outside.png'},{agent}))
      yield {type:'event',event:{type:'turn/end',data:{reason:{kind:'completed'}}}}
    },
  }
  const result=await runTeamPrompt(controller,base,workspace,{id,input:'画图',context,outputLimits:{enabled:true,maxFiles:3,maxTotalKiB:256}},
    new AbortController().signal,()=>undefined,async()=>[],()=>{},undefined,{setPreset:({preset})=>({currentValue:preset})})
  assert.deepEqual(result.files,[{name,data}])
  assert.equal(disposed,true)
})

test('fixed members resume their own session, tasks share the room directory with separate contexts, and reviewers fail closed', async t=>{
  const base=await mkdtemp(join(tmpdir(),'vacp-dsh-team-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const workspace=randomUUID(), roomId=randomUUID()
  const sessions=[],prompts=[]
  const approval=approvalHost()
  const controller={
    list:async()=>({items:sessions}),
    create:async input=>{sessions.push(input);return input},
    resolveAgent:async id=>({agent:{session:{id},ctx:{get:key=>key==='approval'?approval:undefined},runMaintenance:fn=>fn()}}),
    prompt:async input=>{prompts.push(input)},
    async *follow(){
      yield {type:'snapshot',records:[]}
      yield {type:'event',event:{type:'turn/start'}}
      yield {type:'event',event:{type:'user/message',data:{source:{kind:'user',rpcId:prompts.at(-1).requestId}}}}
      yield {type:'event',event:{type:'assistant/message',data:{text:'先检查',tools:true}}}
      yield {type:'event',event:{type:'tool/call',data:{name:'read'}}}
      yield {type:'event',event:{type:'assistant/message',data:{text:'完成'}}}
      yield {type:'event',event:{type:'turn/end',data:{reason:{kind:'completed'}}}}
    },
  }
  const selections=[],updates=[]
  const hostPermissions={setPreset:input=>{selections.push(input);return {currentValue:input.preset}}}
  function run(context,permissions=hostPermissions,settings) {
    return runTeamPrompt(controller,base,workspace,{id:randomUUID(),input:'检查',context},
      new AbortController().signal,event=>event.event.type==='assistant/message'?{role:'assistant',...event.event.data}:undefined,
      async()=>[],(text,process)=>updates.push({text,process}),undefined,permissions,undefined,settings)
  }
  const fixed={workspaceId:workspace,roomId,targetAgentId:randomUUID(),binding:'fixed',roles:[{id:randomUUID(),name:'后端'}]}
  assert.equal(await run(fixed),'完成')
  assert.deepEqual(updates.at(-1),{text:'完成',process:[{kind:'progress',text:'先检查'},{kind:'tool',text:'read'}]})
  assert.equal(selections.at(-1).preset,'workspace-write')
  assert.equal(approval.overrideOf({id:selections.at(-1).sessionId}),'never')
  await run(fixed)
  assert.equal(sessions.length,1)
  assert.equal(sessions[0].sessionId,teamSessionPrefix+roomId+'-'+fixed.targetAgentId)
  assert.deepEqual(JSON.parse(prompts[0].content[0].text.split('\n')[1]).roles,fixed.roles)
  await run({...fixed,targetAgentId:randomUUID()})
  const perTask={...fixed,binding:'task'}
  await run(perTask)
  await run(perTask)
  assert.deepEqual([...new Set(sessions.map(s=>s.cwd))],[join(base,'vacp-team','rooms',workspace,roomId)])
  assert.equal(new Set(sessions.map(s=>s.sessionId)).size,4)
  const projectId=randomUUID()
  const scoped={...perTask,projectId,projectSessionKey:'p-'+createHash('sha256')
    .update([workspace,roomId,fixed.targetAgentId,projectId].join(':')).digest('hex')}
  await run(scoped)
  await run(scoped)
  assert.equal(prompts.at(-1).sessionId,teamSessionPrefix+scoped.projectSessionKey)
  assert.equal(prompts.at(-2).sessionId,prompts.at(-1).sessionId)
  await assert.rejects(run({...scoped,projectId:randomUUID()}),/Invalid Team project/)
  await assert.rejects(run({...scoped,targetAgentId:randomUUID()}),/Invalid Team project/)
  const reviewer={...fixed,targetAgentId:randomUUID(),duty:'reviewer'}
  let selected
  const legacy={set(session,preset){selected={session,preset}},current(session){
    assert.equal(session,selected.session)
    return selected.preset
  }}
  await run(reviewer,legacy,{preset:'danger-full-access'})
  assert.equal(selected.preset,'read-only')
  await run(fixed,{setPreset:async ({preset})=>({currentValue:preset})})
  const before=prompts.length
  const denied={code:'VACP_TEAM_PERMISSION'}
  await assert.rejects(run(fixed,{...legacy,current:()=> 'danger-full-access'}),denied)
  await assert.rejects(run(fixed,{...legacy,setPreset:()=>({currentValue:'auto'})}),denied)
  await assert.rejects(run(fixed,{...legacy,setPreset(){throw Error('unsupported')}}),denied)
  await assert.rejects(run(fixed,{setPreset:({preset})=>({currentValue:preset}),current:()=> 'auto'}),denied)
  await assert.rejects(run(fixed,legacy,{preset:'unknown'}),denied)
  assert.equal(selected.preset,'workspace-write')
  await assert.rejects(run(reviewer,{}),/read-only/)
  await assert.rejects(run(fixed,{}, {preset:'auto'}),/preset auto/)
  assert.equal(prompts.length,before)
  let applied
  await run(reviewer,{setPreset:input=>{applied=input;return {currentValue:input.preset}}},{preset:'danger-full-access'})
  assert.deepEqual(applied,{sessionId:prompts.at(-1).sessionId,preset:'read-only'})
  // A host that ignores the policy must not receive the task or open an approval dialog.
  approval.overrideOf=()=>'ask'
  const admitted=prompts.length
  await assert.rejects(run(fixed),{code:'VACP_TEAM_PERMISSION'})
  assert.equal(prompts.length,admitted)
})

test('a Team leader can delegate only to its roster and consumes only its own turn',async t=>{
  const base=await mkdtemp(join(tmpdir(),'vacp-isolated-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const workspace=randomUUID(),roomId=randomUUID(),member=randomUUID(),worker=randomUUID()
  const sessionId=teamSessionPrefix+roomId+'-'+member
  let tool,visible,request,disposed=false
  const approval=approvalHost()
  const agent={session:{id:sessionId},runMaintenance:fn=>fn(),ctx:{get:key=>key==='approval'?approval:undefined,tools:{register(definition,{when}){
    tool=definition;visible=when;return ()=>{disposed=true}
  }}}}
  const invoke=(messages,turn)=>teamStepPolicy({agent,messages,turn},()=>({kind:'enter',messages}))
  const foreign={source:{kind:'user',rpcId:'from-desktop-chat'}}
  assert.equal(invoke([foreign],1).kind,'reject')
  const controller={
    list:async()=>({items:[]}),create:async input=>input,resolveAgent:async()=>({agent}),
    prompt:async input=>{request=input},
    async *follow(){
      yield {type:'snapshot',records:[]}
      assert.equal(invoke([foreign],1).kind,'reject')
      yield {type:'event',event:{type:'turn/start'}}
      yield {type:'event',event:{type:'user/message',data:foreign}}
      yield {type:'event',event:{type:'turn/end',data:{turn:1,reason:{kind:'blocked'}}}}
      const own={source:{kind:'user',rpcId:request.requestId}}
      assert.deepEqual(invoke([foreign,own],2),{kind:'enter',messages:[own]})
      yield {type:'event',event:{type:'user/message',data:own}}
      assert.equal(visible({agent}),true)
      assert.equal(visible({agent:{session:{id:'chat'}}}),false)
      assert.equal(tool.name,'vacp_team_delegate')
      await assert.rejects(tool.execute({targetAgentId:randomUUID(),input:'test'},{agent}))
      await tool.execute({targetAgentId:worker,input:'检查摘要'},{agent})
      yield {type:'event',event:{type:'turn/end',data:{turn:2,reason:{kind:'completed'}}}}
    },
  }
  const result=await runTeamPrompt(controller,base,workspace,{id:randomUUID(),input:'请分工',context:{
    workspaceId:workspace,roomId,targetAgentId:member,canDelegate:true,collaborators:[{id:worker,name:'审阅'}]}},
    new AbortController().signal,()=>undefined,async()=>[],()=>{},undefined,{setPreset:({preset})=>({currentValue:preset})})
  assert.deepEqual(result,{assignments:[{targetAgentId:worker,input:'检查摘要'}]})
  assert.equal(disposed,true)
  assert.equal(invoke([foreign],3).kind,'reject')
  const cwd=join(base,'vacp-team',workspace,roomId,member)
  const rows=[{sessionId},{sessionId:'fork',cwd},{sessionId:'copied',parentSessionId:'fork'},
    {sessionId:'chat',cwd:base}]
  assert.deepEqual(availableSessions(rows).map(s=>s.id),['chat'])
})

test('role and named delegations share one batch and use only advertised targets',async t=>{
  const base=await mkdtemp(join(tmpdir(),'vacp-role-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const workspace=randomUUID(),roomId=randomUUID(),member=randomUUID(),worker=randomUUID(),roleId=randomUUID()
  const tools=new Map(), approval=approvalHost()
  const agent={session:{id:teamSessionPrefix+roomId+'-'+member},runMaintenance:fn=>fn(),ctx:{
    get:()=>approval,tools:{register(definition){tools.set(definition.name,definition);return ()=>tools.delete(definition.name)}},
  }}
  const delegationRoles=[{id:roleId,name:'测试'}]
  let request
  const controller={
    list:async()=>({items:[]}),create:async input=>input,resolveAgent:async()=>({agent}),prompt:async payload=>{request=payload},
    async *follow(){
      yield {type:'snapshot',records:[]}
      yield {type:'event',event:{type:'user/message',data:{source:{rpcId:request.requestId}}}}
      const roleTool=tools.get('vacp_team_delegate_role')
      const named=tools.get('vacp_team_delegate')
      assert.deepEqual(JSON.parse(request.content[0].text.split('\n')[1]).delegationRoles,delegationRoles)
      assert.deepEqual(roleTool.parameters.properties.roleId.enum,[roleId])
      const call=args=>roleTool.execute(args,{agent})
      await assert.rejects(call({roleId:randomUUID(),input:'越界'}))
      await assert.rejects(call({roleId,targetAgentId:worker,input:'目标冲突'}))
      await assert.rejects(call({roleId,duty:'leader',input:'无效身份'}))
      await assert.rejects(roleTool.execute({roleId,input:'审阅'},{agent:{}}))
      await call({roleId,duty:'reviewer',input:' 检查验收条件 '})
      if (named) {
        await named.execute({targetAgentId:worker,input:'实现接口'},{agent})
        await assert.rejects(named.execute({targetAgentId:worker,input:'重复点名'},{agent}))
        await call({roleId,input:'测试接口'})
        await call({roleId,duty:'worker',input:'准备测试数据'})
        await assert.rejects(call({roleId,input:'第五项'}),/四项/)
      }
      yield {type:'event',event:{type:'turn/end',data:{reason:{kind:'completed'}}}}
    },
  }
  const run=collaborators=>runTeamPrompt(controller,base,workspace,{id:randomUUID(),input:'请分工',context:{
    workspaceId:workspace,roomId,targetAgentId:member,canDelegate:true,roleDelegation:true,delegationRoles,collaborators}},
    new AbortController().signal,()=>undefined,async()=>[],()=>{},undefined,{setPreset:({preset})=>({currentValue:preset})})
  const review={roleId,duty:'reviewer',input:'检查验收条件'}
  assert.deepEqual(await run([{id:worker,name:'开发'}]),{assignments:[
    review,{targetAgentId:worker,input:'实现接口'},{roleId,input:'测试接口'},{roleId,duty:'worker',input:'准备测试数据'},
  ]})
  assert.equal(tools.size,0)
  assert.deepEqual(await run([]),{assignments:[review]})
  assert.equal(tools.size,0)
})

test('one native workspace per assigned room, legacy cleanup keeps history and personal registrations',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'vacp-team-rooms-')))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const workspace=randomUUID(),room=randomUUID(),member=randomUUID(),otherRoom=randomUUID()
  const legacy=join(root,workspace,room,member), stale=join(root,workspace,otherRoom)
  const fixed={cwd:legacy,sessionId:teamSessionPrefix+room+'-'+member}
  await mkdir(legacy,{recursive:true})
  const groups=new Map()
  const registry={create(path,title){
    if(!groups.has(path))groups.set(path,{id:path,path,title,sessionIds:[],setTitle(name){this.title=name},
      attachSession(id){this.sessionIds.push(id)}})
    return groups.get(path)
  }, list:()=>[...groups.values()],delete:id=>groups.delete(id)}
  registry.create(root,'Team')
  registry.create(stale,'Team · 房间 '+otherRoom.slice(0,8))
  const old=registry.create(legacy,'Team · 成员 '+member.slice(0,8))
  old.attachSession(fixed.sessionId)
  const personal=registry.create(root+'-personal','Team')
  const roomRow={workspace,id:room,name:'开发组',soleFixedMember:member}
  await syncTeamWorkspaces(registry,root,[roomRow],[fixed])
  assert.deepEqual(registry.list(),[old,personal])
  assert.equal(old.title,'VACP Team · 开发组')
  assert.deepEqual(old.sessionIds,[fixed.sessionId])
  await syncTeamWorkspaces(registry,root,[{...roomRow,name:'平台组'}],[fixed])
  assert.equal(old.title,'VACP Team · 平台组')
  const shared=join(root,'rooms',workspace,room)
  const items=[fixed,...[randomUUID(),randomUUID()].map(id=>({cwd:shared,sessionId:teamSessionPrefix+id}))]
  for(let i=0;i<2;i++)await syncTeamWorkspaces(registry,root,[{...roomRow,soleFixedMember:null}],items)
  assert.deepEqual([...groups.keys()],[personal.id,shared])
  assert.deepEqual(groups.get(shared).sessionIds,items.slice(1).map(s=>s.sessionId))
  assert.deepEqual(availableSessions([...items,{sessionId:'fork',cwd:shared}],root),[])
  await syncTeamWorkspaces(registry,root,[],items)
  assert.deepEqual(registry.list(),[personal])
  assert.equal(await realpath(legacy),legacy)
  assert.equal(await realpath(shared),shared)
})

test('native Agent Teams changes only the selected root session, and checks access at commit time', async()=>{
  const modes=new Map()
  const service={
    isEnabled:agent=>modes.get(agent.id)??false,
    setEnabled:async(agent,enabled)=>modes.set(agent.id,enabled),
  }
  const controller={resolveAgent:async id=>({agent:{id,ctx:{get:name=>name==='agentTeams'?service:null},runMaintenance:fn=>fn()}})}
  const signal=new AbortController().signal
  assert.equal(await sessionTeamwork(controller,'a',true,signal),true)
  assert.equal(await sessionTeamwork(controller,'b',undefined,signal),false)
  await assert.rejects(sessionTeamwork(controller,'a',false,signal,()=>false))
  assert.equal(await sessionTeamwork(controller,'a',undefined,signal),true)
  assert.equal(await sessionTeamwork(controller,'a',false,signal),false)
  const old={resolveAgent:async()=>({agent:{ctx:{}}})}
  assert.equal(await sessionTeamwork(old,'a',false,signal),undefined)
  await assert.rejects(sessionTeamwork(old,'a',true,signal),{code:'VACP_TEAMWORK'})
})

test('Team distinguishes model authentication failures from other failed turns',async t=>{
  const base=await mkdtemp(join(tmpdir(),'vacp-team-auth-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const workspace=randomUUID(),id=randomUUID()
  const context={workspaceId:workspace,roomId:randomUUID(),targetAgentId:randomUUID()}
  const approval=approvalHost()
  let prompt,reason,beforeAdmission=false
  let agent
  const controller={
    list:async()=>({items:[]}),create:async input=>input,
    resolveAgent:async sessionId=>({agent:agent={session:{id:sessionId},ctx:{get:()=>approval},runMaintenance:fn=>fn()}}),
    prompt:async input=>{prompt=input},
    async *follow(){
      yield {type:'snapshot',records:[]}
      if (beforeAdmission) {
        teamStepPolicy({agent,messages:[{source:{kind:'user',rpcId:prompt.requestId}}],turn:7},()=>({kind:'enter'}))
        yield {type:'event',event:{type:'turn/end',data:{turn:7,reason}}}
        return
      }
      yield {type:'event',event:{type:'user/message',data:{source:{rpcId:prompt.requestId}}}}
      yield {type:'event',event:{type:'turn/end',data:{reason}}}
    },
  }
  for (const [error,code,early] of [[{status:401},'VACP_MODEL_AUTH',true],[{status:401},'VACP_MODEL_AUTH'],[{code:'invalid_api_key'},'VACP_MODEL_AUTH'],[{status:503},'VACP_TURN_FAILED']]){
    beforeAdmission=early
    reason={kind:'error',error}
    await assert.rejects(runTeamPrompt(controller,base,workspace,{id,input:'test',context},new AbortController().signal,
      ()=>undefined,async()=>[],()=>{},undefined,{setPreset:({preset})=>({currentValue:preset})}),{code})
  }
})
