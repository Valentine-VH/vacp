import assert from 'node:assert/strict'
import {createHash, randomBytes, randomUUID as uuid} from 'node:crypto'
import {once} from 'node:events'
import {createServer} from 'node:http'
import test from 'node:test'
import pg from 'pg'
import {WebSocket} from 'ws'

const token=()=>randomBytes(32).toString('base64url')
const digest=text=>createHash('sha256').update(text).digest('hex')

test('project reviews, uncertain results and lease-bound recovery', {
  skip:!process.env.VACP_TEST_DATABASE_URL,timeout:40000,
},async t=>{
  const schema='project_recovery_'+uuid().replaceAll('-','')
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  const admin=new pg.Client({connectionString:url.href})
  await admin.connect()
  await admin.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-csearch_path='+schema)
  process.env.DATABASE_URL=url.href
  const {pool,migrateIdentity}=await import('../dist/database.js')
  t.after(async()=>{
    await pool.end()
    await admin.query('DROP SCHEMA '+schema+' CASCADE')
    await admin.end()
  })
  await migrateIdentity()
  const {AgentTeamsController}=await import('../dist/agent-teams.js')
  const {bindTeamDevice,claimTeamDshTask,finishTeamDshTask,delegateTeamDshTask,updateTeamDshDraft}=await import('../dist/team-dsh.js')
  const api=new AgentTeamsController()
  const space=uuid(),user=uuid(),account=uuid(),host=uuid(),cookie=token(),grant='vacp_account_'+token()
  const req={headers:{cookie:'vacp_session='+cookie}}
  await pool.query("INSERT INTO vacp_users(id,email,salt,secret) VALUES($1,'owner@example.test','unused','')",[user])
  await pool.query("INSERT INTO vacp_sessions VALUES($1,$2,now()+interval '1 hour')",[digest(cookie),user])
  await pool.query("INSERT INTO vacp_workspaces VALUES($1,'Review')",[space])
  await pool.query("INSERT INTO vacp_members VALUES($1,$2,'owner')",[space,user])
  await pool.query("INSERT INTO vacp_plugin_accounts(id,user_id,plugin,device,plugin_version,token_hash) VALUES($1,$2,'dsh','Desk','0.0.1',$3)",[account,user,digest(grant)])
  const node=await bindTeamDevice(space,account,host,'Desk',true,true)
  const {id:roomId}=await api.create(req,space,{kind:'group',name:'Review',userIds:[],agentIds:[]})
  const worker=async displayName=>(await api.addSessionMember(req,space,roomId,{
    nodeId:node,displayName,binding:'fixed',duty:'worker',instructions:'develop',roles:[],
  })).id
  const agentId=await worker('First'),peer=await worker('Second')
  const draft={roomId,agentId,title:'Task',goal:'A',criteria:'v1',context:'initial'}
  const create=async()=>(await api.addTask(req,space,draft)).id
  const read=id=>api.boardTask(req,space,id)
  const update=(id,revision,action,fields={})=>api.updateTask(req,space,id,{revision,action,...fields})
  const send=(boardTaskId,revision=1,extra={})=>api.send(req,space,roomId,{
    boardTaskId,clientMessageId:uuid(),revision,agentId,content:'execute',...extra,
  })
  const claim=async()=>(await claimTeamDshTask(node)).packet
  const finish=(job,text='done',lease=job.lease)=>finishTeamDshTask(node,job.id,text,null,null,lease)
  const expire=(job,seconds=1)=>pool.query("UPDATE vacp_mock_tasks SET lease_until=now()-$2*interval '1 second' WHERE id=$1",[job.id,seconds])
  const close=(id,messageId,revision=2)=>update(id,revision,'closeUnknown',{confirmed:true,messageId})
  const parallel={gitMode:'worktree',parallel:[{agentId,instruction:'A'},{agentId:peer,instruction:'B'}]}
  const checkCounts=async(request=req)=>{
    const {tasks}=await api.board(request,space)
    const open=tasks.filter(task=>!task.closedAt)
    const counts=await api.board(request,space,{summary:'counts'})
    assert.deepEqual(counts,{
      review:open.filter(task=>task.status==='review').length,
      issues:open.filter(task=>['failed','expired','unknown'].includes(task.status)).length,
    })
    return counts
  }

  await t.test('board counts return only numbers and reject unsupported queries',async()=>{
    assert.deepEqual(await checkCounts(),{review:0,issues:0})
    for (const query of [{summary:'full'},{summary:['counts','counts']},{owner:user},{summary:'counts',extra:'1'}])
      await assert.rejects(api.board(req,space,query),{status:400})
    await assert.rejects(api.board(req,uuid(),{summary:'counts'}),{status:404})
  })

  await t.test('a changed brief cannot accept an old round, even with a current edit revision',async()=>{
    const id=await create()
    await send(id)
    const job=await claim()
    await update(id,2,'edit',{...draft,goal:'B'})
    assert.equal((await read(id)).status,'running')
    await finish(job)
    assert.equal((await read(id)).status,'todo')
    await checkCounts()
    await assert.rejects(update(id,3,'accept'),/重新派发/)
    for(const [i,fields] of [{criteria:'v2'},{context:'new'}].entries()) {
      await update(id,3+i,'edit',{...draft,...fields})
      assert.equal((await read(id)).needsDispatch,true)
      await assert.rejects(update(id,4+i,'accept'),{status:409})
    }
    await send(id,5)
    await finish(await claim())
    await update(id,6,'edit',{...draft,context:'new',title:'Retitled'})
    const review=await read(id)
    assert.equal(review.needsDispatch,false)
    assert.equal(review.status,'review')
    assert.equal(review.messages.length,2)
    assert.deepEqual(await checkCounts(),{review:1,issues:0})
    await assert.rejects(update(id,6,'accept'),{status:409})
    await update(id,7,'accept')
    assert.equal((await read(id)).status,'accepted')
    assert.deepEqual(await checkCounts(),{review:0,issues:0})
    await assert.rejects(update(id,8,'edit',draft),{status:409})
  })

  await t.test('only matching legacy briefs migrate, including auto-tracked Team messages',async()=>{
    const direct=await api.send(req,space,roomId,{agentId,content:'Original'})
    await finish(await claim())
    // Recreate a pre-retirement delivery explicitly. Team no longer tracks new messages.
    await api.addTask(req,space,{roomId,messageId:direct.id})
    const match=await create(),changed=await create(),retry=await create()
    const embedded=(await api.addTask(req,space,{...draft,context:'initial\n\n本次要求\nembedded'})).id
    for (const id of [match,changed,retry,embedded]) {await send(id);await finish(await claim())}
    await send(retry,2)
    await finish(await claim())
    await update(embedded,2,'edit',draft)
    await update(changed,2,'edit',{...draft,criteria:'edited'})
    await pool.query('UPDATE vacp_chat_messages SET project_requirements=NULL WHERE project_task_id=ANY($1::uuid[])',[[direct.id,match,changed,retry,embedded]])
    await pool.query("DELETE FROM vacp_identity_migrations WHERE name='project-delivery-brief-v1'")
    await migrateIdentity()
    await migrateIdentity()
    for(const id of [direct.id,match,retry]) assert.equal((await read(id)).status,'review')
    assert.equal((await read(embedded)).status,'todo')
    assert.equal((await read(changed)).status,'todo')
    await assert.rejects(update(changed,3,'accept'),{status:409})
  })

  await t.test('another workspace member cannot see the owner’s pending counts',async()=>{
    const other=uuid(),session=token(),request={headers:{cookie:'vacp_session='+session}}
    await pool.query("INSERT INTO vacp_users(id,email,salt,secret) VALUES($1,'other@example.test','unused','')",[other])
    await pool.query("INSERT INTO vacp_sessions VALUES($1,$2,now()+interval '1 hour')",[digest(session),other])
    await assert.rejects(api.board(request,space,{summary:'counts'}),{status:404})
    await pool.query("INSERT INTO vacp_members VALUES($1,$2,'viewer')",[space,other])
    assert.ok((await checkCounts()).review>0)
    assert.deepEqual(await checkCounts(request),{review:0,issues:0})
  })

  await t.test('only the original late lease completes once, including across a WebSocket reconnect',async t=>{
    const id=await create(),round=await send(id),job=await claim()
    await updateTeamDshDraft(node,job.id,1,'last progress',job.lease)
    await expire(job)
    await updateTeamDshDraft(node,job.id,2,'expired progress',job.lease)
    assert.equal((await read(id)).messages[0].agentDraft,'last progress')
    await finish(job,'unleased',null)
    await finish(job,'stale',uuid())
    assert.equal((await read(id)).status,'unknown')
    await assert.rejects(send(id,2),{status:409})
    await assert.rejects(update(id,2,'accept'),{status:409})
    const {installDshConnector}=await import('../dist/dsh-conversations.js')
    const server=createServer().listen(0,'127.0.0.1')
    await once(server,'listening')
    const stop=installDshConnector(server)
    const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/api/v1/dsh-connector/ws')
    t.after(()=>{ws.terminate();stop();server.close()})
    await once(ws,'open')
    const push=value=>ws.send(JSON.stringify(value))
    const receive=async()=>JSON.parse((await once(ws,'message',{signal:AbortSignal.timeout(4000)}))[0])
    push({type:'hello',v:1,workspace:space,token:grant,instance:{instanceId:host,hostName:'Desk',version:'0.0.1'},teamMembers:true})
    assert.equal((await receive()).teamResultAck,true)
    push({type:'catalog',sessions:[],groups:[],teamSettings:{enabled:true,webAllowed:true}})
    const counts=async()=>(await pool.query('SELECT member_count::int AS count FROM vacp_team_completion_counts WHERE user_id=$1',[user])).rows[0].count
    const previous=await counts()
    for (const text of ['received','duplicate']) {
      push({type:'team-result',id:job.id,lease:job.lease,status:'completed',text})
      assert.deepEqual(await receive(),{type:'team-result-ack',id:job.id,lease:job.lease})
      const detail=await read(id)
      assert.equal(detail.status,'review')
      assert.equal(detail.messages[0].agentDraft,null)
      assert.equal(detail.messages[0].agentReply,'received')
    }
    assert.equal(await counts(),previous+1)
    await assert.rejects(close(id,round.id),{status:409})
    const another=await create()
    await send(another)
    const partial=await claim()
    assert.equal(partial.context.projectId,another)
    assert.notEqual(partial.context.projectSessionKey,job.context.projectSessionKey)
    push({type:'team-result',id:partial.id,lease:partial.lease,status:'completed',
      text:'partial summary',incomplete:true,reason:'wait-agent-timeout'})
    assert.equal((await receive()).id,partial.id)
    const interrupted=await read(another)
    assert.equal(interrupted.status,'failed')
    assert.match(interrupted.runtimeError,/子 Agent 超时/)
    assert.equal(interrupted.messages[0].agentReply,'partial summary')
    assert.equal(await counts(),previous+1)
    await send(another,2)
    const retry=await claim()
    assert.equal(retry.context.projectSessionKey,partial.context.projectSessionKey)
    await finish(retry)
    await update(another,3,'accept')
  })

  await t.test('ordinary Team delivery still accepts a matching late lease without a board',async()=>{
    const msg=await api.send(req,space,roomId,{agentId,content:'Late delivery'})
    const job=await claim()
    await expire(job)
    await finish(job,'late without board')
    const saved=await pool.query('SELECT m.project_task_id,t.result FROM vacp_chat_messages m JOIN vacp_mock_tasks t ON t.id=m.task_id WHERE m.id=$1',[msg.id])
    assert.deepEqual(saved.rows[0],{project_task_id:null,result:'late without board'})
  })

  await t.test('a missing parallel child holds the summary and can still report back',async()=>{
    const id=await create(),round=await send(id,1,parallel)
    const a=await claim(),b=await claim()
    await updateTeamDshDraft(node,a.id,1,'last worker progress',a.lease)
    await expire(a)
    await assert.rejects(close(id,round.id),/仍有成员/)
    await finish(b)
    assert.equal((await read(id)).status,'unknown')
    assert.equal((await read(id)).messages[0].agentStatus,'unknown')
    assert.equal((await checkCounts()).issues,1)
    assert.equal((await read(id)).messages[0].childTasks.find(c=>c.id===a.id).draft,'last worker progress')
    assert.equal(await claimTeamDshTask(node),undefined)
    await assert.rejects(send(id,2),{status:409})
    await finish(a,'late')
    const summary=await claim()
    assert.equal(summary.id,round.taskId)
    assert.deepEqual(summary.context.childResults.map(c=>c.status),['completed','completed'])
    await finish(summary)
    assert.equal((await read(id)).status,'review')
  })

  await t.test('closing an unconfirmed round fences late results and preserves completed siblings',async()=>{
    for (const options of [{},parallel]) {
      const id=await create(),round=await send(id,1,options)
      const job=await claim()
      if (options.parallel) await finish(await claim(),'preserved')
      await expire(job,601)
      await finish(job,'too late')
      assert.equal((await read(id)).status,'unknown')
      await assert.rejects(update(id,2,'closeUnknown',{messageId:round.id}),{status:400})
      await assert.rejects(close(id,uuid()),{status:409})
      await close(id,round.id)
      const ended=await read(id)
      assert.equal(ended.status,'failed')
      assert.ok(ended.closedAt)
      assert.equal((await checkCounts()).issues,0)
      await assert.rejects(close(id,round.id),{status:409})
      await send(id,3)
      const retry=await claim()
      await finish(job,'old result')
      assert.equal((await read(id)).status,'running')
      await finish(retry,'new result')
      const state=await read(id)
      assert.equal(state.status,'review')
      assert.equal(state.closedAt,null)
      assert.equal(state.messages[1].agentReply,'new result')
      assert.match(state.messages[0].agentReply,/已核实/)
      if (options.parallel) assert.ok(state.messages[0].childTasks.some(c=>c.result==='preserved'))
    }
  })

  await t.test('manual closure and a final result cannot both win',async()=>{
    const id=await create(),round=await send(id),job=await claim()
    await expire(job)
    const [closed,reported]=await Promise.allSettled([close(id,round.id),finish(job,'raced')])
    assert.equal(reported.status,'fulfilled')
    const state=await read(id)
    if (closed.status==='fulfilled') {
      assert.equal(state.status,'failed')
      assert.match(state.messages[0].agentReply,/已核实/)
    } else {
      assert.equal(closed.reason.status,409)
      assert.equal(state.status,'review')
      assert.equal(state.messages[0].agentReply,'raced')
    }
  })

  await t.test('a changed primary cancels pending assignments but cannot replace a live worker',async()=>{
    const id=await create()
    await send(id,1,parallel)
    const child=await claim()
    const [room]=(await api.list(req,space)).filter(r=>r.id===roomId)
    const primary=room.participants.find(item=>item.id===agentId)
    await api.editSessionMember(req,space,roomId,agentId,{displayName:'Edited',duty:'worker',version:primary.version})
    assert.equal(await claimTeamDshTask(node),undefined)
    assert.equal((await read(id)).status,'running')
    await assert.rejects(send(id,2),{status:409})
    await finish(child)
    assert.equal((await read(id)).status,'failed')
    assert.ok((await checkCounts()).issues>0)
  })

  await t.test('project retries retain the member session and delegate with independent keys',async()=>{
    await api.settings(req,space,roomId,{replyMode:'leader',leaderId:agentId})
    const {id:projectId}=await api.addProject(req,space,{name:'First'})
    const {id}=await api.addTask(req,space,{...draft,projectId})
    const key=member=>'p-'+digest([space,roomId,member,projectId].join(':'))
    await send(id,1,{projectId:uuid()})
    const root=await claim()
    assert.equal(root.context.projectSessionKey,key(agentId))
    assert.deepEqual(root.context.history,[])
    await delegateTeamDshTask(node,root.id,root.lease,[{targetAgentId:peer,input:'test'}])
    const child=await claim()
    assert.equal(child.context.projectSessionKey,key(peer))
    assert.equal(child.context.targetAgentId,peer)
    await finish(child)
    const resumed=await claim()
    assert.equal(resumed.id,root.id)
    await finishTeamDshTask(node,resumed.id,'done',null,'session-vacp-team-'+key(agentId),resumed.lease)
    const stored=await pool.query('SELECT team_context FROM vacp_mock_tasks WHERE id=$1',[root.id])
    assert.equal(stored.rows[0].team_context.nativeSessionId,'session-vacp-team-'+key(agentId))
    await send(id,2)
    const retry=await claim()
    assert.equal(retry.context.projectSessionKey,key(agentId))
    await finish(retry)
    const other=await api.addProject(req,space,{name:'Other'})
    await update(id,3,'edit',{...draft,projectId:other.id})
    await send(id,4)
    const moved=await claim()
    assert.notEqual(moved.context.projectSessionKey,key(agentId))
    assert.deepEqual(moved.context.quotedMessages,[])
    await finish(moved)
  })

  await t.test('replaying an expired delegation cannot start new child work',async()=>{
    await api.settings(req,space,roomId,{replyMode:'leader',leaderId:agentId})
    const id=await create()
    await send(id)
    const job=await claim()
    await expire(job)
    await delegateTeamDshTask(node,job.id,job.lease,[{targetAgentId:peer,input:'test'}])
    const state=await read(id)
    assert.equal(state.status,'failed')
    assert.match(state.messages[0].agentReply,/分工请求已过期/)
    assert.deepEqual(state.messages[0].childTasks,[])
    assert.equal(await claimTeamDshTask(node),undefined)
  })
})
