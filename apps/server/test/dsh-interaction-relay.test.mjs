import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { DshConversationsController, installDshConnector } from '../dist/dsh-conversations.js'
import { pool } from '../dist/database.js'
import { connectDshChannel, mountQuestionBridge } from '../../../plugins/dsh/remote-conversations.js'

test('the device owner can resume a pending approval over SSE, while a shared viewer only sees its status', {timeout:15000}, async t=>{
  const workspace=randomUUID(), ownerCookie='o'.repeat(43), memberCookie='m'.repeat(43)
  const ownerHash=createHash('sha256').update(ownerCookie).digest('hex')
  t.mock.method(pool,'query',async (sql,args)=>{
    if(sql.includes('FROM vacp_plugin_accounts')) return {rows:[{id:'device',userId:'owner',name:'DSH'}]}
    if(sql.includes('FROM vacp_sessions')) return {rows:[{id:args[0]===ownerHash?'owner':'member'}]}
    if(sql.includes('FROM vacp_workspaces')) return {rows:[{id:workspace,name:'Shared'}]}
    if(sql.includes('INSERT INTO vacp_agent_workspace_devices')) return {rows:[]}
    throw Error('Unexpected query')
  })
  const api=new DshConversationsController(), agent={session:{id:'session-test'}}
  const server=createServer((req,res)=>{
    api.stream(req,{raw:res,hijack(){}},workspace,'device',agent.session.id).catch(()=>{
      res.writeHead(404);res.end()
    })
  }).listen(0,'127.0.0.1')
  await once(server,'listening')
  const origin='http://127.0.0.1:'+server.address().port
  const stop=installDshConnector(server)
  const hooks=new Map(),links=new Map()
  const bridge=mountQuestionBridge({on:(event,fn)=>hooks.set(event,fn)},links)
  const controller={async page(){return {records:[
    {event:{type:'tool/call',seq:1,data:{name:'edit',callId:'file-edit',arguments:JSON.stringify({file_path:'src/demo.ts'})}}},
    {event:{type:'tool/result',seq:2,data:{message:{toolCallId:'file-edit'},meta:{diffs:[{path:'src/demo.ts',oldText:'old',newText:'new'}]}}}},
    {event:{type:'tool/call',seq:3,data:{name:'write',callId:'sensitive',arguments:JSON.stringify({file_path:'.env.local',content:'private'})}}},
  ]}},async *follow(_request,signal){
    yield {type:'snapshot',records:[]}
    if(!signal.aborted) await once(signal,'abort')
  }}
  let memberAccess='read'
  const link=connectDshChannel(controller,{}, {address:origin,token:'vacp_account_'+'a'.repeat(43)},workspace,
    ()=>new Map([[agent.session.id,{id:agent.session.id,title:'Test',groups:['shared']}]]),
    ()=>true,undefined,undefined,()=>false,undefined,()=>[{id:'shared',name:'Shared',memberAccess}],undefined,undefined,async()=>true,bridge)
  links.set(workspace,link)
  const abort=new AbortController()
  t.after(()=>{abort.abort();link.close();stop();server.closeAllConnections();server.close()})
  const request=cookie=>({headers:{cookie:'vacp_session='+cookie}})
  async function watch(cookie) {
    const response=await fetch(origin,{headers:request(cookie).headers,signal:abort.signal})
    assert.equal(response.status,200)
    const reader=response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer=''
    return {close:()=>reader.cancel(),async next(){
      while(!buffer.includes('\n\n')) {
        const {value,done}=await reader.read()
        assert.ok(!done,'stream closed before interaction')
        buffer+=value
      }
      const end=buffer.indexOf('\n\n'),event=buffer.slice(0,end)
      buffer=buffer.slice(end+2)
      return JSON.parse(event.slice('data: '.length))
    }}
  }
  for(let attempt=0;attempt<100;attempt++){
    if((await api.discover(request(ownerCookie),workspace)).length) break
    await new Promise(r=>setTimeout(r,20))
  }
  const details='approval scope '.repeat(1700)
  const edits=cookie=>api.changes(request(cookie),workspace,'device',agent.session.id)
  assert.deepEqual((await edits(ownerCookie)).files,[{seq:1,path:'src/demo.ts',op:'edit',state:'completed',hunks:[{before:'old',after:'new'}]}])
  await assert.rejects(edits(memberCookie),{status:403})
  const pending=hooks.get('approval/request')({agent,toolName:'echo',reason:details},async()=>'unavailable')
  const member=await watch(memberCookie),owner=await watch(ownerCookie)
  assert.equal((await member.next()).type,'snapshot')
  assert.deepEqual(await member.next(),{type:'owner-action'})
  assert.equal((await owner.next()).type,'snapshot')
  const {pending:card}=await owner.next()
  assert.equal(card.items[0].detail,details)
  const inbox=()=>api.pending(request(ownerCookie),workspace)
  for(let i=0;i<50 && !(await inbox()).length;i++) await new Promise(r=>setTimeout(r,20))
  assert.deepEqual((await inbox()).map(item=>[item.id,item.group]),[[agent.session.id,'shared']])
  assert.deepEqual(await api.pending(request(memberCookie),workspace),[])
  memberAccess='operate'
  link.refresh()
  for(let i=0;i<50 && (await api.discover(request(memberCookie),workspace))[0]?.groups[0]?.memberAccess!=='operate';i++)
    await new Promise(r=>setTimeout(r,20))
  assert.equal((await api.discover(request(memberCookie),workspace))[0].groups[0].memberAccess,'operate')
  await assert.rejects(edits(memberCookie),{status:403})
  assert.deepEqual(await api.pending(request(memberCookie),workspace),[])
  await owner.close()
  const resumed=await watch(ownerCookie)
  await resumed.next()
  assert.deepEqual((await resumed.next()).pending,card)
  const body={id:card.id,answers:[{id:'decision',selected:['拒绝']}]}
  await assert.rejects(api.answerQuestion(request(memberCookie),workspace,'device',agent.session.id,{...body,owner:true}),{status:403})
  await api.answerQuestion(request(ownerCookie),workspace,'device',agent.session.id,body)
  assert.equal(await pending,'rejected')
  let cleared=await resumed.next()
  while (cleared.type==='model' || cleared.type==='telemetry') cleared=await resumed.next()
  assert.deepEqual(cleared,{type:'question',pending:null})
  for(let i=0;i<50 && (await inbox()).length;i++) await new Promise(r=>setTimeout(r,20))
  assert.deepEqual(await inbox(),[])
  await assert.rejects(api.answerQuestion(request(ownerCookie),workspace,'device',agent.session.id,body),{status:409})
})
