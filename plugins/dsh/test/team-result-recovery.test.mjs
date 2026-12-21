import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { connectDshChannel } from '../remote-conversations.js'

async function until(check) {
  const deadline=performance.now()+5000
  while (!check()) {
    assert.ok(performance.now()<deadline,'Team turn did not settle')
    await setImmediate()
  }
  await setImmediate()
}

async function channel(t,ack=true) {
  const root=await realpath(await mkdtemp(join(tmpdir(),'vacp-results-')))
  const workspace=randomUUID(),roomId=randomUUID(),targetAgentId=randomUUID(),peer=randomUUID()
  const sockets=[]
  class Socket {
    static OPEN=1
    readyState=1
    bufferedAmount=0
    packets=[]
    constructor(){sockets.push(this)}
    send(body){
      const packet=JSON.parse(body)
      if (this.failSend && packet.type==='team-result') throw new Error('Socket write failed')
      this.packets.push(packet)
    }
    get results(){return this.packets.filter(packet=>packet.type==='team-result')}
    receive(msg){this.onmessage({data:JSON.stringify(msg)})}
    async welcome(ack) {
      this.onopen()
      this.receive({type:'welcome',v:1,...(ack && {teamResultAck:true})})
      await setImmediate()
    }
    async advance(ms){
      while (ms>10_000) {
        t.mock.timers.tick(10_000)
        await this.beat()
        ms-=10_000
      }
      t.mock.timers.tick(ms)
    }
    async beat(){this.receive({type:'heartbeat'});await setImmediate()}
    ack({id,lease}){this.receive({type:'team-result-ack',id,lease})}
    close(code=1006) {
      if (this.readyState!==1) return
      this.readyState=3
      this.onclose({code})
    }
  }
  const original=globalThis.WebSocket
  globalThis.WebSocket=Socket
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const current=()=>sockets.at(-1)
  const state={runs:0,finished:0,enabled:true,allowed:true}
  let cwd,request,tool
  const agent={
    session:{},runMaintenance:run=>run(),ctx:{
      get:()=>({setPolicy(){},overrideOf:()=> 'never'}),
      tools:{register(value){tool=value;return ()=>{tool=undefined}}},
    },
  }
  const controller={
    list:async()=>({items:[]}),create:async info=>{cwd=info.cwd;return info},
    resolveAgent:async()=>({agent}),
    prompt:async input=>{state.runs++;request=input},
    async *follow(_,signal) {
      try {
        yield {type:'snapshot',records:[]}
        yield {type:'event',event:{type:'user/message',data:{source:{rpcId:request.requestId}}}}
        if (state.mode.startsWith('wait')) {
          if (state.mode!=='wait-empty')
            yield {type:'event',event:{type:'assistant/message',data:{content:[{type:'text',text:'阶段进度'},{type:'tool-call',name:'wait_agent'}]}}}
          yield {type:'event',event:{type:'tool/call',data:{callId:'w',name:'wait_agent'}}}
          if (state.mode==='wait-local' || state.mode==='wait-328') {
            await new Promise(resolve=>{
              state.resume=resolve
              if (state.mode==='wait-328') setTimeout(resolve,328_000)
            })
          }
          const message={source:{callId:state.mode==='wait-other'?'other':'w'},
            content:[{type:'text',text:JSON.stringify({timedOut:state.mode!=='wait-ready'})}]}
          yield {type:'event',event:{type:'tool/result',data:{message}}}
          if (state.mode!=='wait-complete') {
            yield {type:'event',event:{type:'turn/end',data:{reason:{kind:'blocked'}}}}
            return
          }
        }
        if (state.mode==='interrupt') {
          await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
          signal.throwIfAborted()
        }
        if (state.mode==='delegate') await tool.execute({targetAgentId:peer,input:'review'},{agent})
        if (state.mode==='file') {
          await writeFile(join(cwd,'out.bin'),Buffer.alloc(256*1024,42))
          yield {type:'event',event:{type:'deliverables/presented',data:{files:[{path:'out.bin'}]}}}
        }
        yield {type:'event',event:{type:'assistant/message',data:{content:[{type:'text',text:'done'}]}}}
        yield {type:'event',event:{type:'turn/end',data:{reason:{kind:state.mode==='fail'?'error':'completed'}}}}
      } finally {
        // A final turn/end has arrived, but runTeamPrompt is still closing the stream.
        if (state.mode==='disconnect-final') current().close()
        state.finished++
      }
    },
  }
  const uploads={uploadStream:async()=>({receiptId:'upload'})}
  const link=connectDshChannel(controller,uploads,{address:'http://localhost',token:'test'},workspace,
    ()=>new Map(),()=>true,{},root,()=>false,undefined,()=>[],undefined,
    ()=>({setPreset:({preset})=>({currentValue:preset})}),async()=>state.allowed,new Map(),
    {read:()=>({enabled:state.enabled,webAllowed:true}),roomFor:async()=>undefined})
  t.after(async()=>{
    link.close()
    globalThis.WebSocket=original
    await rm(root,{recursive:true,force:true})
  })
  await current().welcome(ack)
  async function run(mode='complete',id=randomUUID()) {
    state.mode=mode
    const job={type:'team-prompt',id,lease:randomUUID(),input:'go',context:{workspaceId:workspace,roomId,targetAgentId,
      ...(mode==='delegate' && {canDelegate:true,collaborators:[{id:peer}]})},
      ...(mode==='upload' && {files:[{name:'in.txt',data:'YWJj'}]}),
      ...(mode==='file' && {outputLimits:{enabled:true,maxFiles:1,maxTotalKiB:256}})}
    const {runs,finished}=state
    current().receive(job)
    await until(()=>['wait-local','wait-328'].includes(mode)?!!state.resume:mode==='interrupt'?state.runs>runs:state.finished>finished)
    return job
  }
  async function reconnect(ack=true) {
    current().close()
    t.mock.timers.tick(1000)
    await current().welcome(ack)
    return current()
  }
  return {link,state,sockets,run,reconnect,socket:current()}
}

test('only the matching task and lease acknowledge a result, duplicate prompts never rerun it',async t=>{
  const {socket,run,state}=await channel(t)
  const job=await run()
  const [result]=socket.results
  assert.equal(result.status,'completed')
  assert.equal(result.text,'done')
  socket.ack({...job,lease:randomUUID()})
  socket.ack({...job,id:randomUUID()})
  socket.receive(job)
  await socket.beat()
  assert.deepEqual(socket.results,[result,result])
  socket.ack(job)
  socket.ack(job)
  socket.receive(job)
  await socket.beat()
  assert.equal(socket.results.length,2)
  assert.equal(state.runs,1)
})

test('reconnect replays failure and delegation after the catalogue, with distinct leases for one task',async t=>{
  const {socket,run,state,reconnect}=await channel(t)
  const first=await run('delegate')
  const second=await run('fail',first.id)
  assert.deepEqual(socket.results.map(r=>r.status),['delegate','failed'])
  assert.equal(socket.results[0].assignments[0].input,'review')
  assert.equal(socket.results[1].reason,'turn-failed')
  const next=await reconnect()
  assert.deepEqual(next.packets.map(p=>p.type),['hello','catalog','team-result','team-result'])
  assert.deepEqual(next.results,socket.results)
  socket.ack(second)
  next.ack(first)
  await next.beat()
  assert.deepEqual(next.results,[...socket.results,socket.results[1]])
  next.ack(second)
  await next.beat()
  assert.equal(next.results.length,3)
  assert.equal(state.runs,2)
})

test('a disconnected running task has no synthetic result, a completed turn survives stream cleanup',async t=>{
  const {run,reconnect,state}=await channel(t)
  await run('interrupt')
  const second=await reconnect()
  await until(()=>state.finished===1)
  await second.beat()
  assert.deepEqual(second.results,[])
  const done=await run('disconnect-final')
  assert.deepEqual(second.results,[])
  const third=await reconnect()
  assert.deepEqual(third.results.map(r=>[r.id,r.status,r.text]),[[done.id,'completed','done']])
  assert.equal(state.runs,2)
})

test('legacy welcome keeps one-shot delivery and drops buffered results when downgraded',async t=>{
  const {socket,run,reconnect}=await channel(t,false)
  await run()
  await socket.beat()
  assert.equal(socket.results.length,1)
  const next=await reconnect()
  assert.deepEqual(next.results,[])
  await run()
  assert.equal(next.results.length,1)
  const legacy=await reconnect(false)
  await legacy.beat()
  assert.deepEqual(legacy.results,[])
})

test('a failed socket write retries only the result, with the same lease as the upload receipt',async t=>{
  const {socket,run,state}=await channel(t)
  socket.failSend=true
  const {id,lease}=await run('upload')
  assert.deepEqual(socket.results,[])
  socket.failSend=false
  await socket.beat()
  assert.deepEqual(socket.packets.filter(p=>p.type==='team-files-received'),[{type:'team-files-received',id,lease}])
  assert.deepEqual(socket.results.map(r=>[r.id,r.lease,r.text]),[[id,lease,'done']])
  assert.equal(state.runs,1)
})

test('large results wait for socket capacity and the next ACK drains an unsent frame',async t=>{
  const {socket,run,state}=await channel(t)
  socket.bufferedAmount=512*1024
  const first=await run('file')
  await run('file')
  assert.equal(socket.readyState,1)
  assert.deepEqual(socket.results,[])
  socket.bufferedAmount=0
  await socket.beat()
  assert.equal(socket.results.length,1)
  assert.equal(socket.results[0].id,first.id)
  assert.equal(Buffer.from(socket.results[0].files[0].data,'base64').length,256*1024)
  socket.ack(first)
  await setImmediate()
  assert.equal(socket.results.length,2)
  assert.notEqual(socket.results[1].id,first.id)
  assert.equal(state.runs,2)
})

test('buffer retains at most 16 results and retries never extend the ten-minute lifetime',async t=>{
  const {socket,run}=await channel(t)
  for (let i=0;i<17;i++) await run()
  const latest=socket.results.slice(1)
  await socket.beat()
  assert.deepEqual(socket.results.slice(17),latest)
  for (let n=0;n<60;n++) {
    t.mock.timers.tick(10_000)
    await socket.beat()
  }
  const count=socket.results.length
  await socket.beat()
  assert.equal(socket.results.length,count)
  assert.equal(socket.readyState,1)
})

test('local revocation or disabling Team permanently drops pending deliveries',async t=>{
  const {link,socket,state,run,reconnect}=await channel(t)
  await run()
  state.allowed=false
  await socket.beat()
  state.allowed=true
  await socket.beat()
  assert.equal(socket.results.length,1)
  await run()
  state.enabled=false
  link.refresh()
  state.enabled=true
  assert.deepEqual((await reconnect()).results,[])
})

for (const code of [1008,4001,'explicit']) {
  test('closed or replaced channel never reopens to send pending results: '+code,async t=>{
    const {link,socket,sockets,run}=await channel(t)
    await run()
    if (code==='explicit') link.close()
    else socket.close(code)
    t.mock.timers.tick(20_000)
    assert.equal(sockets.length,1)
    assert.equal(socket.results.length,1)
  })
}

test('blocked wait timeout preserves a marked partial summary across replay',async t=>{
  const {socket,run,reconnect}=await channel(t)
  await run('wait-timeout')
  const [result]=socket.results
  assert.equal(result.incomplete,true)
  assert.equal(result.reason,'wait-agent-timeout')
  assert.match(result.text,/未完成.*\n阶段进度/)
  assert.deepEqual((await reconnect()).results[0],result)
})

test('only a correlated timeout followed by blocked produces an incomplete result',async t=>{
  const {socket,run}=await channel(t)
  for (const mode of ['wait-ready','wait-other','wait-complete','wait-empty']) {
    const job=await run(mode)
    const result=socket.results.at(-1)
    if (mode==='wait-empty') assert.match(result.text,/未完成.*\n暂无/)
    else {
      assert.equal(result.incomplete,undefined)
      if (mode==='wait-complete') assert.equal(result.text,'done')
      else assert.equal(result.reason,'turn-failed')
    }
    socket.ack(job)
  }
})

test('a 328s native turn survives the 300s wait boundary',async t=>{
  const {socket,run,state}=await channel(t)
  const job=await run('wait-328')
  await socket.advance(300_000)
  socket.receive(job)
  await setImmediate()
  assert.equal(socket.results.length,0)
  await socket.advance(28_000)
  await until(()=>socket.results.length===1)
  assert.match(socket.results[0].text,/本轮受阻.*\n阶段进度/)
  assert.equal(state.runs,1)
})

test('local deadline publishes before stream cleanup and replacement leases do not repeat work',async t=>{
  const {socket,run,state}=await channel(t)
  const job=await run('wait-local')
  await socket.advance(345_000)
  await until(()=>socket.results.length===1)
  const [partial]=socket.results
  assert.equal(state.finished,0)
  assert.equal(partial.reason,'wait-agent-timeout')
  assert.equal(partial.incomplete,true)
  assert.match(partial.text,/未完成.*插件时限.*\n阶段进度/)
  socket.ack(job)
  state.resume()
  await until(()=>state.finished===1)
  assert.equal(socket.results.length,1)
  socket.receive(job)
  const replacement={...job,lease:randomUUID()}
  socket.receive(replacement)
  await until(()=>socket.results.length===2)
  assert.equal(socket.results[1].lease,replacement.lease)
  assert.equal(socket.results[1].text,partial.text)
  assert.equal(socket.results[1].incomplete,true)
  assert.equal(state.runs,1)
})
