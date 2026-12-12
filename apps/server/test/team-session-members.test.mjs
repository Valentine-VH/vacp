import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import test from 'node:test'
import pg from 'pg'

// Opt in with a disposable PostgreSQL connection. Each run owns its schema.
test('Team dispatches by member identity, preserves legacy bindings and serializes a shared host', {
  skip: !(process.env.TEAM_TEST_DATABASE_URL || process.env.VACP_TEST_DATABASE_URL),
}, async t => {
  const schema='team_test_'+randomUUID().replaceAll('-','')
  const url=new URL(process.env.TEAM_TEST_DATABASE_URL || process.env.VACP_TEST_DATABASE_URL)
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
  await migrateIdentity()
  const {AgentTeamsController}=await import('../dist/agent-teams.js')
  const {SystemController}=await import('../dist/system.js')
  const {bindTeamDevice,disableTeamDevice,claimTeamDshTask,delegateTeamDshTask,finishTeamDshTask,missingTeamImages,restoreTeamImages}=await import('../dist/team-dsh.js')
  const api=new AgentTeamsController()
  const space=randomUUID(), account=randomUUID(), user=randomUUID(), host=randomUUID()
  const token=randomBytes(32).toString('base64url')
  const request={headers:{cookie:'vacp_session='+token}}
  await pool.query("INSERT INTO vacp_users(id,email,salt,secret) VALUES($1,'owner@example.test','unused','')",[user])
  await pool.query("INSERT INTO vacp_sessions VALUES($1,$2,now()+interval '1 hour')",[createHash('sha256').update(token).digest('hex'),user])
  await pool.query("INSERT INTO vacp_workspaces VALUES($1,'Test')",[space])
  await pool.query("INSERT INTO vacp_members VALUES($1,$2,'owner')",[space,user])
  await pool.query("INSERT INTO vacp_plugin_accounts(id,user_id,plugin,device,plugin_version,token_hash) VALUES($1,$2,'dsh','Desk','0.0.1',$3)",[account,user,randomUUID()])
  const node=await bindTeamDevice(space,account,host,'Desk',true,true)
  const {id:room}=await api.create(request,space,{kind:'group',name:'Roles',userIds:[],agentIds:[]})
  const role={nodeId:node,displayName:'开发',binding:'fixed',duty:'worker',instructions:'实现接口',roles:[{name:'后端'}]}
  const dev=await api.addSessionMember(request,space,room,role)
  const qa=await api.addSessionMember(request,space,room,{...role,displayName:'复核',duty:'reviewer',binding:'task'})
  assert.notEqual(dev.id,qa.id)
  await assert.rejects(api.addSessionMember(request,space,room,role),{status:409})
  await assert.rejects(api.editSessionMember(request,space,room,dev.id,{...role,version:0}),{status:409})
  await assert.rejects(api.settings(request,space,room,{replyMode:'leader',leaderId:qa.id}),{status:409})
  await api.settings(request,space,room,{replyMode:'leader',leaderId:dev.id})
  const [listed]=await api.list(request,space)
  assert.equal(listed.leaderId,dev.id)
  assert.equal(listed.participants.filter(p=>p.nodeId===node).length,2)
  assert.equal(listed.roles.length,1)
  assert.deepEqual(listed.participants.find(p=>p.id===dev.id).roles,listed.roles)
  const input={content:'实现',clientMessageId:randomUUID()}
  const first=await api.send(request,space,room,input)
  const system=new SystemController()
  await assert.rejects(system.setNickname(request,user,{nickname:'成员'}),{status:403})
  await pool.query("UPDATE vacp_users SET platform_role='super_admin' WHERE id=$1",[user])
  await assert.rejects(system.setNickname(request,user,{nickname:'a'.repeat(41)}),{status:400})
  assert.deepEqual(await system.setNickname(request,user,{nickname:'  星河  '}),{id:user,nickname:'星河'})
  assert.equal((await system.users(request)).find(u=>u.id===user).nickname,'星河')
  assert.equal((await api.messages(request,space,room))[0].sender,'星河')
  assert.equal((await api.list(request,space)).find(r=>r.id===room).participants.find(p=>p.id===user).name,'星河')
  assert.deepEqual(await api.send(request,space,room,input),first)
  await api.send(request,space,room,{content:'审查',agentId:qa.id})
  const claims=await Promise.all([claimTeamDshTask(node),claimTeamDshTask(node)])
  assert.equal(claims.filter(Boolean).length,1)
  const job=claims.find(Boolean).packet
  assert.equal(job.context.targetAgentId,dev.id)
  assert.equal(job.context.duty,'leader')
  assert.deepEqual(job.context.roles,listed.roles)
  assert.equal(job.context.collaborators[0].id,qa.id)
  const assignments=[{targetAgentId:qa.id,input:'检查摘要'}]
  const queued=(await api.messages(request,space,room))[1]
  assert.equal(queued.agentStatus,'queued')
  assert.equal(queued.agentWaitReason,'host_busy')
  await Promise.all([1,2].map(()=>delegateTeamDshTask(node,job.id,job.lease,assignments)))
  const review=(await claimTeamDshTask(node)).packet
  const waiting=(await api.messages(request,space,room))[0]
  assert.equal(waiting.agentStatus,'waiting')
  assert.equal(waiting.childTasks[0].waitReason,'host_busy')
  assert.equal(waiting.childTasks[0].input,'检查摘要')
  assert.equal(review.context.targetAgentId,qa.id)
  assert.equal(review.context.duty,'reviewer')
  assert.equal(review.context.sender.displayName,'星河')
  await system.setNickname(request,user,{nickname:'  '})
  assert.equal((await api.messages(request,space,room)).at(-1).sender,'owner@example.test')
  assert.deepEqual(review.context.history,[])
  const session='session-vacp-team-'+review.id
  const stream=Object.assign(new EventEmitter(),{
    writeHead(status){assert.equal(status,200)},
    write(chunk){
      if (chunk.startsWith('data:')) this.emit('totals',JSON.parse(chunk.slice(5)))
      return true
    },
    end(){this.emit('close')},
  })
  t.after(()=>stream.end())
  const nextCounts=()=>once(stream,'totals',{signal:AbortSignal.timeout(3000)})
  const baseline=nextCounts()
  await api.completions(request,space,{raw:stream,hijack(){}})
  assert.deepEqual(await baseline,[{member:0,leader:0}])
  const reviewed=nextCounts()
  await finishTeamDshTask(node,review.id,'通过',null,session)
  assert.deepEqual(await reviewed,[{member:1,leader:0}])
  const saved=await pool.query("SELECT team_context->>'nativeSessionId' AS session FROM vacp_mock_tasks WHERE id=$1",[review.id])
  assert.equal(saved.rows[0].session,session)
  const child=(await claimTeamDshTask(node)).packet
  assert.equal(child.context.parentTaskId,job.id)
  assert.equal(child.context.targetAgentId,qa.id)
  assert.equal(child.context.sender.id,dev.id)
  assert.equal(child.context.duty,'reviewer')
  assert.deepEqual(child.context.collaborators,[])
  assert.equal(await claimTeamDshTask(node),undefined)
  const image={name:'memory_summary.png',data:'iVBORw0KGgo='}
  const delegated=nextCounts()
  await finishTeamDshTask(node,child.id,'来自审阅成员',null,null,child.lease,[image])
  assert.deepEqual(await delegated,[{member:2,leader:0}])
  const resumed=(await claimTeamDshTask(node)).packet
  assert.equal(resumed.id,job.id)
  assert.notEqual(resumed.lease,job.lease)
  assert.deepEqual(resumed.context.childResults.map(r=>r.result),['来自审阅成员'])
  await finishTeamDshTask(node,job.id,'过期回执',null,null,job.lease,[image])
  assert.equal((await api.messages(request,space,room))[0].agentStatus,'running')
  const completed=nextCounts()
  await finishTeamDshTask(node,job.id,'已汇总',null,null,resumed.lease,[image])
  assert.deepEqual(await completed,[{member:2,leader:1}])
  await finishTeamDshTask(node,job.id,'重复回执',null,null,resumed.lease,[image])
  stream.end()
  const counts=await pool.query('SELECT * FROM vacp_team_completion_counts')
  assert.deepEqual(counts.rows,[{workspace_id:space,user_id:user,member_count:'2',leader_count:'1'}])
  const messages=await api.messages(request,space,room)
  assert.equal(messages[0].childTasks[0].agentName,'复核')
  assert.equal(messages[0].agentReply,'已汇总')
  assert.deepEqual(messages[0].files.map(f=>f.taskId),[child.id,job.id])
  const fileId=messages[0].files[0].id
  assert.deepEqual(await api.preview(request,space,room,fileId),{type:'image/png',data:image.data})
  assert.deepEqual(messages.map(m=>m.targetAgentId),[dev.id,qa.id])
  await api.send(request,space,room,{content:'发布图片',agentId:qa.id})
  const original=(await claimTeamDshTask(node)).packet
  const filename='vacp_memory_summary_20261203.png'
  await finishTeamDshTask(node,original.id,'['+filename+'](C:/room/'+filename+')',null,'session-vacp-team-'+original.id,original.lease)
  assert.ok((await missingTeamImages(node)).some(t=>t.id===original.id && t.room===room))
  const restored={name:filename,data:image.data}
  await restoreTeamImages(randomUUID(),original.id,[restored])
  assert.equal((await api.messages(request,space,room)).at(-1).files.length,0)
  await Promise.all([1,2].map(()=>restoreTeamImages(node,original.id,[restored])))
  const recovered=(await api.messages(request,space,room)).at(-1).files
  assert.equal(recovered.length,1)
  assert.deepEqual(await api.preview(request,space,room,recovered[0].id),{type:'image/png',data:restored.data})
  assert.ok(!(await missingTeamImages(node)).some(t=>t.id===original.id))
  await api.send(request,space,room,{content:'待派发',agentId:qa.id})
  await api.editSessionMember(request,space,room,qa.id,{...role,roles:[{id:listed.roles[0].id}],displayName:'审阅',version:qa.version})
  assert.equal(await claimTeamDshTask(node),undefined)
  assert.equal((await api.messages(request,space,room)).at(-1).agentStatus,'failed')
  const {id:legacy}=await api.create(request,space,{kind:'direct',userIds:[],agentIds:[node]})
  await api.send(request,space,legacy,{content:'旧会话'})
  const privateJob=(await claimTeamDshTask(node)).packet
  assert.equal(privateJob.context.targetAgentId,node)
  await finishTeamDshTask(node,privateJob.id,'仅原私聊',null)

  await t.test('board hands off to a different agent and model, fans out up to four isolated workers, then reviews versions',async()=>{
    const {id:group}=await api.create(request,space,{kind:'group',name:'分支',userIds:[],agentIds:[]})
    const workers=[]
    for (const displayName of ['一','二','三','四','五']) {
      workers.push((await api.addSessionMember(request,space,group,{...role,displayName,roles:[]})).id)
    }
    const [primary,next]=workers
    const route=randomUUID()
    await pool.query(`INSERT INTO vacp_gateway_routes(id,workspace_id,alias,base_url,upstream_model,secret_cipher)
      VALUES($1,$2,'test-dev','http://localhost','model','test')`,[route,space])
    const create=async()=>api.addTask(request,space,{roomId:group,agentId:primary,title:'重构',goal:'并行重构',criteria:'保留行为'})
    const {id}=await create()
    const read=()=>api.boardTask(request,space,id)
    assert.ok((await read()).models.some(m=>m.alias==='test-dev'))
    const send=overrides=>api.send(request,space,group,{boardTaskId:id,clientMessageId:randomUUID(),
      revision:1,agentId:primary,content:'执行',modelAlias:'test-dev',gitMode:'worktree',...overrides})
    const parallel=workers.slice(0,4).map((agentId,i)=>({agentId,instruction:'分工'+i}))
    await assert.rejects(send({parallel:[parallel[0],parallel[0]]}),/不能重复/)
    await assert.rejects(send({modelAlias:'unknown'}),/模型/)
    await assert.rejects(send({parallel,gitMode:'diff'}),/独立工作树/)
    const start=await send({parallel})
    const another=await create()
    await send({boardTaskId:another.id})
    const claims=(await Promise.all(workers.map(()=>claimTeamDshTask(node)))).filter(Boolean)
    assert.equal(claims.length,4)
    const jobs=claims.map(r=>r.packet)
    assert.equal(new Set(jobs.map(j=>j.context.targetAgentId)).size,4)
    for (const child of jobs) {
      assert.equal(child.context.parentTaskId,start.taskId)
      assert.equal(child.context.binding,'task')
      assert.equal(child.model,'test-dev')
      assert.ok(child.input.includes('分工'))
      const git={base:'a'.repeat(40),branch:'vacp/'+createHash('sha256').update(id+'/'+child.context.targetAgentId).digest('hex').slice(0,24),
        files:[{name:'main.ts',status:'modified',diff:'@@ -1 +1 @@\n-old\n+new'},{name:'../bad',status:'added'}]}
      await finishTeamDshTask(node,child.id,'完成',null,null,child.lease,[],[],git)
    }
    const summary=(await claimTeamDshTask(node)).packet
    assert.equal(summary.id,start.taskId)
    assert.equal(summary.context.childResults.length,4)
    assert.equal(new Set(summary.context.childResults.map(r=>r.branch)).size,4)
    assert.equal(summary.context.duty,'reviewer')
    assert.equal(await claimTeamDshTask(node),undefined)
    await finishTeamDshTask(node,summary.id,'已汇总',null,null,summary.lease)
    const fifth=(await claimTeamDshTask(node)).packet
    await finishTeamDshTask(node,fifth.id,'已完成',null,null,fifth.lease)
    const detail=await read()
    assert.equal(detail.status,'review')
    assert.equal(detail.reports.filter(r=>r.report?.files.length===1).length,4)
    assert.equal(detail.messages[0].childTasks.length,4)
    assert.ok(!JSON.stringify(await api.messages(request,space,group)).includes('main.ts'))
    await send({agentId:next,handoff:true,content:'你接手',revision:2,gitMode:'diff'})
    const handed=(await claimTeamDshTask(node)).packet
    assert.equal(handed.context.handoffFrom,primary)
    assert.equal(handed.context.quotedMessages[0].agentReply,'已汇总')
    assert.equal(handed.context.targetAgentId,next)
    assert.equal(handed.context.gitMode,'diff')
    await finishTeamDshTask(node,handed.id,'第二版',null,null,handed.lease)
    assert.equal((await read()).messages.length,2)
    assert.equal((await read()).agentId,next)
    await send({agentId:next,revision:3})
    await pool.query('UPDATE vacp_gateway_routes SET enabled=false WHERE id=$1',[route])
    assert.equal(await claimTeamDshTask(node),undefined)
    assert.equal((await read()).status,'failed')
  })

  const guest=randomUUID(), guestToken=randomBytes(32).toString('base64url')
  const guestRequest={headers:{cookie:'vacp_session='+guestToken}}
  await pool.query("INSERT INTO vacp_users(id,email,salt,secret) VALUES($1,'guest@example.test','unused','')",[guest])
  await pool.query("INSERT INTO vacp_members VALUES($1,$2,'member')",[space,guest])
  await pool.query("INSERT INTO vacp_sessions VALUES($1,$2,now()+interval '1 hour')",[createHash('sha256').update(guestToken).digest('hex'),guest])
  await assert.rejects(api.preview(guestRequest,space,room,fileId),{status:404})
  await pool.query("UPDATE vacp_team_file_cache SET expires_at=now() WHERE file_id=$1",[fileId])
  await assert.rejects(api.preview(request,space,room,fileId),{status:410})
  const changes={userIds:[guest],agentIds:[node]}
  await assert.rejects(api.addParticipants(request,space,legacy,changes),{status:400})
  await assert.rejects(api.addParticipants(request,space,room,{userIds:[guest],agentIds:[randomUUID()]}),{status:404})
  assert.equal((await api.list(guestRequest,space)).length,0)
  await Promise.all([api.addParticipants(request,space,room,changes),api.addParticipants(request,space,room,changes)])
  assert.equal((await api.list(guestRequest,space))[0].participants.length,5)
  await assert.rejects(api.removeParticipant(guestRequest,space,room,'agent',dev.id),{status:403})
  await assert.rejects(api.removeParticipant(request,space,room,'human',user),{status:409})
  await api.editSessionMember(request,space,room,node,{...role,displayName:'房间审阅',duty:'reviewer',version:0})
  await assert.rejects(api.editSessionMember(request,space,room,node,{...role,version:0}),{status:409})
  await assert.rejects(api.settings(request,space,room,{replyMode:'leader',leaderId:node}),{status:409})
  const named=(await api.list(request,space)).find(r=>r.id===room).participants.find(p=>p.id===node)
  assert.equal(named.configVersion,1)
  assert.equal(named.roles[0].name,'后端')
  assert.equal((await api.list(request,space)).find(r=>r.id===legacy).participants.find(p=>p.id===node).duty,'worker')
  const pending=await api.send(request,space,room,{content:'复核',agentId:node})
  const snapshot=(await pool.query('SELECT team_context FROM vacp_mock_tasks WHERE id=$1',[pending.taskId])).rows[0].team_context
  assert.equal(snapshot.duty,'reviewer')
  assert.equal(snapshot.roles[0].name,'后端')
  await api.removeParticipant(request,space,room,'agent',node)
  assert.equal((await api.messages(request,space,room)).at(-1).agentStatus,'failed')
  await api.removeParticipant(request,space,room,'agent',dev.id)
  const updated=(await api.list(request,space)).find(r=>r.id===room)
  assert.equal(updated.leaderId,null)
  assert.equal(updated.replyMode,'mention')
  await api.removeParticipant(request,space,room,'human',guest)
  await assert.rejects(api.messages(guestRequest,space,room),{status:404})
  assert.ok((await api.list(request,space)).find(r=>r.id===legacy).participants.some(p=>p.id===node))

  // A workspace member contributes a device without joining the owner's Team room.
  const readTotals=async()=> (await pool.query(
    'SELECT * FROM vacp_team_completion_counts WHERE workspace_id=$1 ORDER BY user_id',[space])).rows
  const guestTotals=async()=> (await readTotals()).find(row=>row.user_id===guest)
  const beforeContributing=await guestTotals()
  const guestAccount=randomUUID(), guestInstance=randomUUID()
  await pool.query("INSERT INTO vacp_plugin_accounts(id,user_id,plugin,device,plugin_version,token_hash) VALUES($1,$2,'dsh','Guest desktop','0.0.1',$3)",[guestAccount,guest,randomUUID()])
  const shared=await bindTeamDevice(space,guestAccount,guestInstance,'Guest desk',true,true)
  const invite={userIds:[],agentIds:[shared]}
  assert.ok(!(await api.directory(request,space)).some(p=>p.id===shared))
  await assert.rejects(api.addParticipants(request,space,room,invite),{status:404})
  await bindTeamDevice(space,guestAccount,guestInstance,'Guest desk',true,true,true)
  assert.ok((await api.directory(request,space)).some(p=>p.id===shared))
  const {rows:[another]}=await pool.query('INSERT INTO vacp_workspaces(id,name) VALUES($1,$2) RETURNING id',[randomUUID(),'Another'])
  await pool.query("INSERT INTO vacp_members VALUES($1,$2,'owner')",[another.id,user])
  assert.ok(!(await api.directory(request,another.id)).some(p=>p.id===shared))
  await assert.rejects(api.create(request,another.id,{...invite,kind:'group',name:'其他空间'}),{status:404})
  await assert.rejects(api.create(request,space,{...invite,kind:'direct'}),{status:404})
  await api.addParticipants(request,space,room,invite)
  const contributor=await api.addSessionMember(request,space,room,{...role,nodeId:shared,displayName:'共享审阅',duty:'reviewer'})
  const localWorker=await api.addSessionMember(request,space,room,{...role,nodeId:node,displayName:'本机执行'})
  await api.settings(request,space,room,{replyMode:'leader',leaderId:shared})
  await pool.query("UPDATE vacp_members SET role='member' WHERE workspace_id=$1 AND user_id=$2",[space,user])
  // A platform super-admin retains maintenance rights regardless of membership role.
  await pool.query("UPDATE vacp_users SET platform_role='user' WHERE id=$1",[user])
  await assert.rejects(api.create(request,space,{...invite,kind:'group',name:'无维护权限'}),{status:404})
  await api.send(request,space,room,{content:'Leader 回复'})
  const leaderJob=(await claimTeamDshTask(shared)).packet
  assert.equal(leaderJob.context.requestedByUserId,user)
  assert.equal(leaderJob.context.roomId,room)
  assert.ok(leaderJob.context.collaborators.some(peer=>peer.id===localWorker.id))
  await delegateTeamDshTask(shared,leaderJob.id,leaderJob.lease,[{targetAgentId:localWorker.id,input:'返回测试串'}])
  assert.equal(await claimTeamDshTask(shared),undefined)
  const onOtherDevice=(await claimTeamDshTask(node)).packet
  const receipt=randomUUID()
  assert.equal(onOtherDevice.context.targetAgentId,localWorker.id)
  assert.equal(onOtherDevice.context.sender.id,shared)
  assert.deepEqual(onOtherDevice.context.history,[])
  await finishTeamDshTask(node,onOtherDevice.id,receipt,null,null,onOtherDevice.lease)
  const crossHostSummary=(await claimTeamDshTask(shared)).packet
  assert.equal(crossHostSummary.context.childResults[0].result,receipt)
  await finishTeamDshTask(shared,leaderJob.id,'跨账号完成',null,null,crossHostSummary.lease)
  assert.equal((await api.messages(request,space,room)).at(-1).agentReply,'跨账号完成')
  assert.deepEqual(await guestTotals(),beforeContributing)

  await t.test('role delegation uses live host capacity, preserves pinned members and queues offline matches',async()=>{
    const {id}=await api.create(request,space,{kind:'group',name:'角色派单',userIds:[],agentIds:[]})
    const hostA=randomUUID(), hostB=randomUUID()
    const a=await bindTeamDevice(space,account,hostA,'设备 A',true,true)
    const b=await bindTeamDevice(space,account,hostB,'设备 B',true,true)
    const leader=await api.addSessionMember(request,space,id,{...role,displayName:'负责人',roles:[]})
    const worker=await api.addSessionMember(request,space,id,{...role,nodeId:a,displayName:'测试 A',roles:[{name:'测试'}]})
    const reviewer=await api.addSessionMember(request,space,id,{...role,nodeId:b,duty:'reviewer',displayName:'测试 B',roles:[{name:'测试'}]})
    await api.settings(request,space,id,{replyMode:'leader',leaderId:leader.id})
    const [{id:roleId}]=(await api.list(request,space)).find(r=>r.id===id).roles
    async function dispatch(actions) {
      await api.send(request,space,id,{content:'按分工执行'})
      const root=(await claimTeamDshTask(node)).packet
      assert.equal(root.context.roleDelegation,true)
      assert.deepEqual(root.context.delegationRoles,[{id:roleId,name:'测试'}])
      await Promise.all([1,2].map(()=>delegateTeamDshTask(node,root.id,root.lease,actions)))
      return (await api.messages(request,space,id)).at(-1)
    }
    async function finishChild(host,expected) {
      const child=(await claimTeamDshTask(host)).packet
      assert.equal(child.context.targetAgentId,expected)
      await finishTeamDshTask(host,child.id,'完成',null,null,child.lease)
    }
    async function summarize() {
      const root=(await claimTeamDshTask(node)).packet
      assert.equal(root.context.delegated,true)
      await finishTeamDshTask(node,root.id,'已汇总',null,null,root.lease)
    }
    // A lease in a different workspace occupies the same physical host as member A.
    const otherNode=await bindTeamDevice(another.id,account,hostA,'设备 A',true,true)
    const busyId=randomUUID()
    await pool.query(`INSERT INTO vacp_mock_tasks(id,node_id,input,status,lease,lease_until)
      VALUES($1,$2,'其他空间任务','running',$3,now()+interval '3 minutes')`,[busyId,otherNode,randomUUID()])
    const idle=await dispatch([{roleId,input:'执行验证'}])
    assert.equal(idle.childTasks.length,1)
    assert.equal(idle.childTasks[0].agentName,'测试 B')
    const {rows:[snapshot]}=await pool.query('SELECT team_context FROM vacp_mock_tasks WHERE id=$1',[idle.childTasks[0].id])
    assert.equal(snapshot.team_context.requestedRoleId,roleId)
    assert.equal(snapshot.team_context.requestedRoleName,'测试')
    await finishChild(b,reviewer.id)
    await summarize()
    const queued=await dispatch([{roleId,duty:'worker',input:'等待设备'}])
    assert.equal(queued.childTasks[0].agentName,'测试 A')
    assert.equal(queued.childTasks[0].status,'queued')
    assert.equal(queued.childTasks[0].waitReason,'host_busy')
    assert.equal(await claimTeamDshTask(a),undefined)
    await pool.query("UPDATE vacp_mock_tasks SET status='succeeded' WHERE id=$1",[busyId])
    await finishChild(a,worker.id)
    await summarize()
    // A flexible assignment must leave the specifically named member available.
    const mixed=await dispatch([{roleId,input:'协作测试'},{targetAgentId:worker.id,input:'点名测试'}])
    assert.deepEqual(mixed.childTasks.map(t=>t.agentName).sort(),['测试 A','测试 B'])
    await finishChild(a,worker.id)
    await finishChild(b,reviewer.id)
    await summarize()
    // Match the required duty even when its only eligible host is offline.
    await pool.query("UPDATE vacp_mock_nodes SET last_seen=now()-interval '1 hour' WHERE id=$1",[b])
    const offline=await dispatch([{roleId,duty:'reviewer',input:'复核交付'}])
    assert.equal(offline.childTasks[0].agentName,'测试 B')
    assert.equal(offline.childTasks[0].status,'offline')
    await bindTeamDevice(space,account,hostB,'设备 B',true,true)
    await finishChild(b,reviewer.id)
    await summarize()
    // Keep known roles discoverable even if their last eligible host has lost authorization.
    await disableTeamDevice(space,account,hostB)
    const denied=await dispatch([{targetAgentId:worker.id,input:'点名测试'},{roleId,duty:'reviewer',input:'复核交付'}])
    assert.deepEqual(denied.childTasks,[])
    assert.match(denied.agentReply,/缺少可派发的「测试」复核成员/)
    assert.equal(denied.agentStatus,'failed')
    const outside=await dispatch([{roleId:listed.roles[0].id,input:'其他房间的角色'}])
    assert.deepEqual(outside.childTasks,[])
    assert.match(outside.agentReply,/业务角色不在当前房间/)
  })

  await api.send(request,space,room,{content:'检查越界委派'})
  const invalid=(await claimTeamDshTask(shared)).packet
  await delegateTeamDshTask(shared,invalid.id,invalid.lease,[{targetAgentId:localWorker.id,input:'有效'},
    {targetAgentId:randomUUID(),input:'房间外成员'}])
  const declined=(await api.messages(request,space,room)).at(-1)
  assert.equal(declined.agentStatus,'failed')
  assert.deepEqual(declined.childTasks,[])
  await api.send(request,space,room,{content:'明确点名',agentId:contributor.id})
  const reviewJob=(await claimTeamDshTask(shared)).packet
  assert.equal(reviewJob.context.duty,'reviewer')
  const beforeArchive=await readTotals()
  await api.archive(request,space,room,{archived:true})
  await finishTeamDshTask(shared,reviewJob.id,'审阅完成',null)
  assert.deepEqual(await readTotals(),beforeArchive)
  await api.archive(request,space,room,{archived:false})
  await api.send(request,space,room,{content:'待领取',agentId:shared})
  await disableTeamDevice(space,guestAccount,guestInstance)
  assert.equal(await claimTeamDshTask(shared),undefined)
  await assert.rejects(api.send(request,space,room,{content:'已关闭',agentId:shared}),{status:403})
  assert.equal((await api.messages(request,space,room)).at(-1).agentStatus,'failed')
  assert.ok(!(await api.directory(request,space)).some(p=>p.id===shared))
  await bindTeamDevice(space,guestAccount,guestInstance,'Guest desk',true,true,true)
  assert.equal(await claimTeamDshTask(shared),undefined)
  await api.send(request,space,room,{content:'排队后降权',agentId:shared})
  await pool.query("UPDATE vacp_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2",[space,guest])
  assert.equal(await claimTeamDshTask(shared),undefined)
  assert.ok(!(await api.directory(request,space)).some(p=>p.id===shared))

  await t.test('room creators edit their own groups; legacy groups remain under administrative management',async()=>{
    await pool.query("UPDATE vacp_members SET role='owner' WHERE workspace_id=$1 AND user_id=$2",[space,user])
    await pool.query("UPDATE vacp_members SET role='member' WHERE workspace_id=$1 AND user_id=$2",[space,guest])
    const {id}=await api.create(guestRequest,space,{kind:'group',name:'我的群聊',userIds:[user],agentIds:[]})
    assert.equal((await api.settings(guestRequest,space,id,{name:'  新群名  '})).name,'新群名')
    assert.equal((await api.list(request,space)).find(r=>r.id===id).createdBy,guest)
    await assert.rejects(api.settings(guestRequest,space,id,{name:'   '}),{status:400})
    await assert.rejects(api.settings(guestRequest,space,id,{name:'x'.repeat(81)}),{status:400})
    await api.removeParticipant(guestRequest,space,id,'human',user)
    await api.addParticipants(guestRequest,space,id,{userIds:[user],agentIds:[]})
    await assert.rejects(api.removeParticipant(request,space,id,'human',guest),{status:409})
    await api.addParticipants(request,space,room,{userIds:[guest],agentIds:[]})
    await assert.rejects(api.settings(guestRequest,space,room,{name:'他人的群聊'}),{status:403})
    await pool.query("UPDATE vacp_members SET role='viewer' WHERE workspace_id=$1 AND user_id=$2",[space,guest])
    await assert.rejects(api.settings(guestRequest,space,id,{name:'只读'}),{status:403})
    await pool.query("UPDATE vacp_members SET role='member' WHERE workspace_id=$1 AND user_id=$2",[space,guest])
    const legacy=await api.create(request,space,{kind:'group',name:'历史群聊',userIds:[guest],agentIds:[]})
    await pool.query('UPDATE vacp_chat_rooms SET created_by=NULL WHERE id=$1',[legacy.id])
    await assert.rejects(api.settings(guestRequest,space,legacy.id,{name:'成员编辑'}),{status:403})
    await assert.rejects(api.settings(request,space,legacy.id,{createdBy:guest}),{status:400})
    assert.equal((await api.settings(request,space,legacy.id,{name:'管理员编辑'})).createdBy,null)
  })

  await t.test('super-admin quota applies independently per workspace and creator even during concurrent creation',async()=>{
    await pool.query("UPDATE vacp_users SET platform_role='super_admin' WHERE id=$1",[user])
    assert.deepEqual(await system.teamRooms(request),{maxGroupsPerMember:10})
    await assert.rejects(system.saveTeamRooms(guestRequest,{maxGroupsPerMember:50}),{status:403})
    for (const invalid of [-1,1.5,'5',null,1001]) {
      await assert.rejects(system.saveTeamRooms(request,{maxGroupsPerMember:invalid}),{status:400})
    }
    await system.saveTeamRooms(request,{maxGroupsPerMember:1})
    await pool.query("INSERT INTO vacp_members VALUES($1,$2,'member')",[another.id,guest])
    const group={kind:'group',name:'并发建群',userIds:[user],agentIds:[]}
    await assert.rejects(api.create(guestRequest,space,group),{status:409})
    const attempts=await Promise.allSettled(Array.from({length:5},()=>api.create(guestRequest,another.id,group)))
    assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1)
    assert.ok(attempts.filter(r=>r.status==='rejected').every(r=>r.reason.status===409))
    await api.create(request,another.id,{...group,userIds:[guest]})
    await system.saveTeamRooms(request,{maxGroupsPerMember:0})
    await assert.rejects(api.create(request,another.id,group),{status:409})
    const direct={kind:'direct',userIds:[user],agentIds:[]}
    const peer=await api.create(guestRequest,another.id,direct)
    assert.deepEqual(await api.create(guestRequest,another.id,direct),peer)
    await assert.rejects(api.settings(guestRequest,another.id,peer.id,{name:'私聊'}),{status:400})
    const created=attempts.find(r=>r.status==='fulfilled').value
    assert.equal((await api.settings(guestRequest,another.id,created.id,{name:'仍可用'})).name,'仍可用')
  })
})
