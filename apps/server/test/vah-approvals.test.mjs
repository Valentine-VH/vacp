import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { WebSocket } from 'ws'
import { AgentConversationsController, installAgentConnector } from '../dist/agent-conversations.js'
import { digest } from '../dist/crypto.js'
import { pool } from '../dist/database.js'

const api=new AgentConversationsController()
const cookie='o'.repeat(43),owner={headers:{cookie:'vacp_session='+cookie}}
const peer={headers:{cookie:'vacp_session='+'p'.repeat(43)}}
const item={id:'decision',question:'允许调用工具吗？',detail:'参数',fixed:true,options:[{label:'允许一次'},{label:'拒绝'}]}
const card=(entry=item)=>({id:randomUUID(),kind:'approval',ownerOnly:true,items:[entry]})
const answer=(id,label='拒绝')=>({id,answers:[{id:'decision',selected:[label],custom:''}]})

async function connect(t,approvals,workspace='default') {
  const instance={instanceId:randomUUID(),hostName:'test',version:'0.0.1'}
  const account={id:randomUUID(),userId:'owner',name:'VAH',plugin:'va-harness'}
  const route=account.id+'~'+instance.instanceId
  t.mock.method(pool,'query',async(sql,args)=>{
    if (sql.includes('UPDATE vacp_plugin_account_instances')) return {rowCount:1}
    if (sql.includes('FROM vacp_plugin_accounts')) return {rows:[account]}
    if (sql.includes('FROM vacp_sessions')) return {rows:[{id:args[0]===digest(cookie)?'owner':'peer'}]}
    if (sql.includes('FROM vacp_workspaces')) return {rows:workspace==='default'?[]:[{id:workspace,name:'Shared'}]}
    if (sql.includes('INSERT INTO vacp_agent_workspace_devices') || sql.includes('FROM vacp_remote_prompts')) return {rows:[]}
    throw Error('Unexpected query: '+sql)
  })
  const server=createServer().listen(0,'127.0.0.1')
  await once(server,'listening')
  const stop=installAgentConnector(server)
  const socket=new WebSocket('ws://127.0.0.1:'+server.address().port+'/api/v1/agent-connector/ws')
  const packets=[],streams=[]
  t.after(()=>{
    streams.forEach(stream=>stream.end())
    socket.terminate()
    stop()
    server.close()
  })
  socket.on('message',data=>packets.push(JSON.parse(data)))
  await once(socket,'open')
  const send=packet=>socket.send(JSON.stringify(packet))
  async function waitFor(type,session) {
    for (let i=0;i<200;i++) {
      const index=packets.findIndex(p=>p.type===type && (!session || p.session===session))
      if (index!==-1) return packets.splice(index,1)[0]
      await delay(5)
    }
    throw Error('Missing '+type)
  }
  async function flush() {
    const pong=once(socket,'pong')
    socket.ping()
    await pong
  }
  send({type:'hello',v:1,workspace,plugin:account.plugin,instance,token:'vacp_va_account_'+'a'.repeat(43),
    approvals,modelPicker:true,modelRouting:true,files:true})
  const welcome=await waitFor('welcome')
  async function publish(flags={}) {
    const row={title:'Test',groups:['g'],updatedAt:1,question:true,questionAccess:'owner'}
    send({type:'catalog',groups:[{id:'g',name:'G',memberAccess:'operate'}],
      sessions:[{...row,id:'chat',...flags},{...row,id:'readonly',readOnly:true},{...row,id:'shared',questionAccess:'operate'}]})
    await flush()
  }
  await publish()
  async function open(session='chat') {
    const raw=Object.assign(new EventEmitter(),{frames:[],writeHead(){},flushHeaders(){},
      write(line){if (line.startsWith('data: ')) this.frames.push(JSON.parse(line.slice(6)))},
      end(){this.writableEnded=true;this.emit('close')}})
    streams.push(raw)
    await api.stream(owner,{raw,hijack(){}},workspace,route,session)
    return raw
  }
  const question=(watch,pending)=>send({type:'frame',id:watch.id,frame:{type:'question',pending}})
  const submit=(body,session='chat',actor=owner)=>api.answerQuestion(actor,workspace,route,session,body)
  return {welcome,route,packets,send,waitFor,flush,publish,open,question,submit}
}

test('VAH approvals require an explicit opt-in on a personal connection',async t=>{
  for (const [name,opt,scope] of [['old client',undefined,'default'],['string flag','true','default'],['workspace',true,randomUUID()]]) {
    await t.test(name,{timeout:5000},async t=>{
      const h=await connect(t,opt,scope)
      assert.equal(h.welcome.approvals,undefined)
      assert.equal((await api.discover(owner,scope))[0].capabilities.questions,false)
      assert.deepEqual(await api.pending(owner,scope),[])
      const out=await h.open(), pending=card()
      h.question(await h.waitFor('watch'),pending)
      await h.flush()
      assert.deepEqual(out.frames,[])
      await assert.rejects(h.submit(answer(pending.id)),{status:409})
    })
  }
})

test('VAH relays only complete, owner-only decisions from a live writable session', {timeout:10000},async t=>{
  const h=await connect(t,true)
  assert.equal(h.welcome.approvals,true)
  assert.equal((await api.discover(owner))[0].capabilities.questions,true)
  assert.deepEqual((await api.pending(owner)).map(r=>[r.scope,r.id]),[['default','chat']])
  assert.deepEqual(await api.pending(peer),[])
  const {sessions}=await api.catalogue(owner,undefined,h.route,'g')
  assert.deepEqual(sessions.filter(r=>r.question).map(r=>r.id),['chat'])
  assert.ok(sessions.every(r=>!r.modelPicker))
  await assert.rejects(api.models(owner,undefined,h.route,'chat'),{status:409})
  const readonly=await h.open('readonly'), pending=card({...item,question:'题'.repeat(512),detail:'参'.repeat(4096)})
  h.question(await h.waitFor('watch','readonly'),pending)
  await h.flush()
  assert.deepEqual(readonly.frames,[])
  const body=answer(pending.id,'允许一次')
  await assert.rejects(h.submit(body,'readonly'),{status:403})
  await assert.rejects(h.submit(body,'chat',peer),{status:404})
  await assert.rejects(h.submit(body),{status:409})
  const out=await h.open(),watch=await h.waitFor('watch','chat')
  for (const bad of [{...pending,ownerOnly:false},{...pending,kind:'question'},{...pending,id:'bad'},
    card({...item,fixed:false}),card({...item,options:item.options.toReversed()}),card({...item,multiSelect:true}),
    card({...item,question:'题'.repeat(513)}),card({...item,detail:'参'.repeat(4097)})]) h.question(watch,bad)
  await h.flush()
  assert.deepEqual(out.frames,[])
  h.question(watch,pending)
  await h.flush()
  assert.deepEqual(out.frames,[{type:'question',pending}])
  await assert.rejects(h.submit(answer(randomUUID())),{status:409})
  await assert.rejects(h.submit(answer(pending.id,'始终允许')),{status:400})
  await assert.rejects(h.submit({id:pending.id,answers:[{...body.answers[0],custom:'extra'}]}),{status:400})
  assert.equal(h.packets.length,0)
  const posted=h.submit(body)
  const request=await h.waitFor('question-request')
  assert.deepEqual(request,{type:'question-request',id:request.id,owner:true,session:'chat',question:body})
  await assert.rejects(h.submit(body),{status:409})
  h.send({type:'model-response',id:request.id,result:true})
  assert.deepEqual(await posted,{accepted:true})
  await assert.rejects(h.submit(body),{status:409})
  assert.equal(out.frames.at(-1).pending,null)
  assert.ok((await h.open()).frames.every(f=>!f.pending))

  const local=card()
  h.question(watch,local)
  await h.flush()
  const stale=assert.rejects(h.submit(answer(local.id)),{status:409})
  const second=await h.waitFor('question-request')
  assert.deepEqual(second.question,answer(local.id))
  h.question(watch,null)
  h.send({type:'model-response',id:second.id,result:false})
  await stale
  await assert.rejects(h.submit(answer(local.id)),{status:409})

  const malformed=card()
  h.question(watch,malformed)
  h.question(watch,card({...item,detail:'参'.repeat(4097)}))
  await h.flush()
  assert.equal(out.frames.at(-1).pending,null)
  await assert.rejects(h.submit(answer(malformed.id)),{status:409})

  const ended=card()
  h.question(watch,ended)
  h.send({type:'frame',id:watch.id,frame:{type:'state',result:'completed'}})
  await h.flush()
  assert.ok((await h.open()).frames.every(f=>!f.pending))
  await assert.rejects(h.submit(answer(ended.id)),{status:409})

  const expired=card()
  h.question(watch,expired)
  await h.publish({question:false})
  assert.equal(out.frames.at(-1).pending,null)
  assert.deepEqual(await api.pending(owner),[])
  await assert.rejects(h.submit(answer(expired.id)),{status:409})
  await h.publish({readOnly:true})
  assert.equal(out.writableEnded,true)
  assert.deepEqual(await api.pending(owner),[])
  await assert.rejects(h.submit(answer(expired.id)),{status:403})
})
