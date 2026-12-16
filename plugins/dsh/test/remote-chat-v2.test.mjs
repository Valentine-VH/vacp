import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { connectDshChannel } from '../remote-conversations.js'
import { argSummary, traceEvent } from '../session-telemetry.js'

function fakeChannel(t, controller, packets, commandsService) {
  let socket
  class Socket {
    static OPEN=1
    readyState=1
    bufferedAmount=0
    constructor(){socket=this}
    send(value){packets.push(JSON.parse(value))}
    close(){this.onclose({code:1000})}
    receive(value){this.onmessage({data:JSON.stringify(value)})}
  }
  const original=globalThis.WebSocket
  globalThis.WebSocket=Socket
  t.after(()=>{globalThis.WebSocket=original})
  const shared=new Map([['shared',{id:'shared',groups:[]}]])
  const link=connectDshChannel(controller,null,{address:'http://localhost:3320',token:'test'},'default',
    ()=>shared,()=>true,{},undefined,()=>false,undefined,()=>[],undefined,undefined,async()=>true,new Map(),
    undefined,undefined,undefined,undefined,commandsService)
  t.after(()=>link.close())
  return {socket,link}
}

test('a mixed DSH delivery keeps both card positions and reads only the requested published file', async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'vacp-presented-'))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const name='测试文档.docx'
  const content=Buffer.from('PK\x03\x04document')
  await writeFile(join(cwd,name),content)
  const event={type:'deliverables/presented',seq:940,time:Date.now(),data:{turn:23,files:[
    {path:join(cwd,'test-image.png')},{path:join(cwd,name)},
  ]}}
  let listReads=0
  const packets=[]
  const {socket}=fakeChannel(t,{
    async *follow(){yield {type:'snapshot',records:[{event}]};yield {type:'event',event}},
    async page(){return {records:[{event}]}},
    async list(){listReads++;return {items:[{sessionId:'shared',cwd}]}},
  },packets)
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'watch',id:'viewer',session:'shared',owner:true})
  await setImmediate()
  const frames=packets.filter(p=>p.type==='frame').map(p=>p.frame)
  const files=[{name:'test-image.png',bytes:0,image:0,file:0},{name,bytes:0,file:1}]
  assert.deepEqual(frames.find(f=>f.type==='snapshot').messages[0].files,files)
  assert.deepEqual(frames.find(f=>f.type==='message').message.files,files)
  assert.equal(listReads,0)
  async function request(id,seq,index,maxBytes){
    socket.receive({type:'model-request',id,session:'shared',file:{seq,index,maxBytes}})
    const deadline=Date.now()+2000
    while(!packets.some(p=>p.id===id) && Date.now()<deadline) await setImmediate()
    return packets.find(p=>p.id===id).result
  }
  assert.deepEqual(await request('doc',940,1,512),{name,data:content.toString('base64')})
  assert.equal(await request('unlisted',940,2,512),null)
  assert.equal(await request('different-event',941,1,512),null)
  assert.equal(await request('too-large',940,1,4),null)
})

test('assistant messages carry reasoning, tool-call details and whitelisted usage; drafts stream reasoning', async t=>{
  const packets=[]
  const long='思'.repeat(17000)
  const records=[
    {event:{seq:5,type:'assistant/message',data:{turn:1,message:{content:[
      {type:'reasoning',text:'先想'},
      {type:'reasoning',text:'再想'},
      {type:'text',text:'答案'},
      {type:'tool-call',id:'c1',name:'read_file',arguments:JSON.stringify({path:'docs/ 计划.md'})},
      {type:'tool-call',id:'c2',name:'run_command',arguments:'不是 JSON'},
    ]},usage:{inputTokens:10,outputTokens:20,reasoningTokens:3,cacheReadTokens:'bad',cacheWriteTokens:-1,totalTokens:33}}}},
    {event:{seq:6,type:'assistant/message',data:{turn:2,message:{content:[{type:'reasoning',text:long}]}}}},
  ]
  const controller={
    async *follow(){
      yield {type:'snapshot',records:records.slice(0,1)}
      yield {type:'event',event:records[0].event}
      yield {type:'event',event:records[1].event}
      yield {type:'assistant-stream',frame:{type:'chunk',chunk:{type:'reasoning-delta',text:'思考增量'}}}
    },
    async page(){return {records}},
    async prompt(){return {accepted:true}},
    async state(){return {queue:[]}},
    async updateQueue(){return {accepted:true}},
    async fork(){return {sessionId:'child'}},
    async resolveAgent(){return {agent:{}}},
  }
  const commandsService={list:async()=>[],execute:async()=>undefined}
  const {socket}=fakeChannel(t,controller,packets,commandsService)
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  const hello=packets.find(packet=>packet.type==='hello')
  assert.equal(hello.queueEdit,true)
  assert.equal(hello.slashCommands,true)
  assert.equal(hello.forkChat,true)
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  await setImmediate()
  const frames=packets.filter(packet=>packet.type==='frame').map(packet=>packet.frame)
  const snapshot=frames.find(frame=>frame.type==='snapshot')
  assert.deepEqual(snapshot.messages[0],{seq:5,role:'assistant',turn:1,text:'答案',tools:true,thinking:true,
    reasoning:'先想再想',
    toolCalls:[{name:'read_file',detail:'docs/ 计划.md'},{name:'run_command'}],
    usage:{inputTokens:10,outputTokens:20,reasoningTokens:3}})
  assert.equal(frames.find(frame=>frame.type==='message' && frame.message.seq===6).message.reasoning.length,16000)
  const message=frames.find(frame=>frame.type==='message').message
  assert.equal(message.seq,5)
  assert.deepEqual(message.toolCalls,snapshot.messages[0].toolCalls)
  // 推理增量：先翻转 thinking，再追加 reasoning draft 流。
  const drafts=frames.filter(frame=>frame.type==='draft')
  assert.deepEqual(drafts,[{type:'draft',thinking:true},{type:'draft',reasoning:'思考增量'}])
})

test('queue-update supports edit and remove and rejects invalid actions', async t=>{
  const packets=[], updates=[]
  let queue=[{id:'item-1',placement:'queued',content:[{type:'text',text:'稍后处理'}]}]
  const controller={
    async *follow(){ yield {type:'snapshot',records:[]}; await new Promise(()=>{}) },
    async state(){return {queue}},
    async updateQueue(request){updates.push(request);queue=[];return {accepted:true}},
  }
  const {socket}=fakeChannel(t,controller,packets)
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  await new Promise(resolve=>setTimeout(resolve,50))
  socket.receive({type:'queue-update',id:'edit1',session:'shared',itemId:'item-1',action:'edit',text:'改后内容'})
  socket.receive({type:'queue-update',id:'edit2',session:'shared',itemId:'item-1',action:'edit',text:'   '})
  socket.receive({type:'queue-update',id:'edit3',session:'shared',itemId:'item-1',action:'edit',text:'x'.repeat(32001)})
  socket.receive({type:'queue-update',id:'remove1',session:'shared',itemId:'item-1',action:'remove'})
  socket.receive({type:'queue-update',id:'bogus',session:'shared',itemId:'item-1',action:'destroy'})
  socket.receive({type:'queue-update',id:'private1',session:'private',itemId:'item-1',action:'remove'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.deepEqual(updates.map(update=>update.action),[
    {kind:'edit',content:[{type:'text',text:'改后内容'}]},
    {kind:'remove'},
  ])
  const status=id=>packets.find(packet=>packet.id===id)?.status
  assert.equal(status('edit1'),'accepted')
  assert.equal(status('edit2'),'rejected')
  assert.equal(status('edit3'),'rejected')
  assert.equal(status('remove1'),'accepted')
  assert.equal(status('bogus'),'rejected')
  assert.equal(status('private1'),'rejected')
})

test('cancel stops the running turn on shared sessions and advertises stopChat', async t=>{
  const packets=[], cancels=[]
  const controller={
    async *follow(){ yield {type:'snapshot',records:[]}; await new Promise(()=>{}) },
    async state(){return {queue:[]}},
    async cancel(request,signal){
      cancels.push([request,signal])
      return request.sessionId==='shared' ? {accepted:true} : {accepted:false}
    },
  }
  const {socket}=fakeChannel(t,controller,packets)
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.equal(packets.find(packet=>packet.type==='hello').stopChat,true)
  socket.receive({type:'cancel',id:'stop1',session:'shared'})
  socket.receive({type:'cancel',id:'stop2',session:'private'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.deepEqual(cancels.map(([request])=>request),[{sessionId:'shared'}])
  assert.ok(cancels[0][1] instanceof AbortSignal)
  assert.equal(packets.find(packet=>packet.id==='stop1')?.status,'accepted')
  assert.equal(packets.find(packet=>packet.id==='stop2')?.status,'rejected')
})

test('command-request executes shared sessions only and reports misses', async t=>{
  const packets=[], calls=[]
  let behavior='hit'
  const commandsService={
    list:async()=>[],
    async execute(agent,line,args,signal){
      calls.push([agent,line,args,signal])
      if (behavior==='hit') return {commandId:'c1',result:{kind:'success',text:'ok'}}
      if (behavior==='throw') throw new Error('boom')
      return undefined
    },
  }
  const agent={id:'agent-1'}
  const controller={
    async *follow(){ yield {type:'snapshot',records:[]}; await new Promise(()=>{}) },
    async page(){return {records:[]}},
    async prompt(){return {accepted:true}},
    async resolveAgent(session){assert.equal(session,'shared');return {agent}},
  }
  const {socket}=fakeChannel(t,controller,packets,commandsService)
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  await new Promise(resolve=>setTimeout(resolve,50))
  socket.receive({type:'command-request',id:'cmd1',session:'shared',line:'/help 话题'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.deepEqual(calls.map(call=>[call[1],call[2]]),[['/help 话题',[]]])
  assert.ok(calls[0][0]===agent && calls[0][3] instanceof AbortSignal)
  assert.deepEqual(packets.find(packet=>packet.id==='cmd1'),
    {type:'command-response',id:'cmd1',result:{matched:true,kind:'success',text:'ok'}})
  behavior='miss'
  socket.receive({type:'command-request',id:'cmd2',session:'shared',line:'/unknown'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.deepEqual(packets.find(packet=>packet.id==='cmd2').result,{matched:false})
  behavior='throw'
  socket.receive({type:'command-request',id:'cmd3',session:'shared',line:'/boom'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.deepEqual(packets.find(packet=>packet.id==='cmd3').result,{matched:false})
  // 未共享会话与非斜杠行都不触碰宿主命令服务。
  const before=calls.length
  socket.receive({type:'command-request',id:'cmd4',session:'private',line:'/help'})
  socket.receive({type:'command-request',id:'cmd5',session:'shared',line:'普通消息'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.equal(calls.length,before)
  assert.deepEqual(packets.find(packet=>packet.id==='cmd4').result,{matched:false})
  assert.deepEqual(packets.find(packet=>packet.id==='cmd5').result,{matched:false})
})

test('fork-request calls controller.fork and answers with the child session id', async t=>{
  const packets=[], forks=[]
  const controller={
    async *follow(){ yield {type:'snapshot',records:[]}; await new Promise(()=>{}) },
    async page(){return {records:[]}},
    async prompt(){return {accepted:true}},
    async fork(request,signal){
      forks.push([request,signal])
      if (request.sessionId==='shared') return {sessionId:'child-1'}
      throw new Error('boom')
    },
  }
  const {socket}=fakeChannel(t,controller,packets)
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  assert.equal(packets.find(packet=>packet.type==='hello').forkChat,true)
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  socket.receive({type:'fork-request',id:'fork1',session:'shared',atSeq:42})
  socket.receive({type:'fork-request',id:'fork2',session:'shared'})
  socket.receive({type:'fork-request',id:'fork3',session:'shared',atSeq:-1})
  socket.receive({type:'fork-request',id:'fork4',session:'private'})
  await new Promise(resolve=>setTimeout(resolve,50))
  assert.deepEqual(forks.map(([request])=>request),[{sessionId:'shared',atSeq:42},{sessionId:'shared'}])
  assert.ok(forks[0][1] instanceof AbortSignal)
  assert.deepEqual(packets.find(packet=>packet.id==='fork1'),{type:'fork-response',id:'fork1',sessionId:'child-1'})
  assert.deepEqual(packets.find(packet=>packet.id==='fork2'),{type:'fork-response',id:'fork2',sessionId:'child-1'})
  // atSeq 非法或会话未共享：不做宿主调用，回执不带 sessionId。
  assert.deepEqual(packets.find(packet=>packet.id==='fork3'),{type:'fork-response',id:'fork3'})
  assert.deepEqual(packets.find(packet=>packet.id==='fork4'),{type:'fork-response',id:'fork4'})
})

test('the commands catalogue is pushed after snapshot and repushed on change with debounce', async t=>{
  const packets=[]
  let catalogue=[{name:'help',description:'帮助',input:{hint:'主题'}}]
  const agent={id:'agent-1'}
  const commandsService={list:async target=>{assert.equal(target,agent);return catalogue}}
  const controller={
    async *follow(){ yield {type:'snapshot',records:[]}; await new Promise(()=>{}) },
    async page(){return {records:[]}},
    async prompt(){return {accepted:true}},
    async resolveAgent(){return {agent}},
  }
  const {socket,link}=fakeChannel(t,controller,packets,commandsService)
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  await new Promise(resolve=>setTimeout(resolve,50))
  const commands=()=>packets.filter(packet=>packet.type==='frame' && packet.frame.type==='commands').map(packet=>packet.frame)
  assert.deepEqual(commands(),[{type:'commands',items:[{name:'help',description:'帮助',hint:'主题'}]}])
  // 目录变化：去抖 500ms 后重推，且条目上限 100。
  catalogue=[{name:'help',description:'帮助',input:{hint:'主题'}},...Array.from({length:104},(_,index)=>({name:'cmd'+index,description:'命令'}))]
  link.commandsChanged()
  await new Promise(resolve=>setTimeout(resolve,200))
  assert.equal(commands().length,1)
  await new Promise(resolve=>setTimeout(resolve,450))
  assert.equal(commands().length,2)
  assert.equal(commands().at(-1).items.length,100)
  assert.equal(commands().at(-1).items[1].name,'cmd0')
  assert.equal(commands().at(-1).items[1].hint,undefined)
})

test('tool validation diagnostics expose missing keys without relaying raw output',()=>{
  const failed=content=>traceEvent({seq:2,time:3,type:'tool/result',data:{callId:'c1',message:{isError:true,content}}})
  const row=failed([{type:'text',text:'Error: invalid arguments: missing required property "name" (secret)'}])
  assert.equal(row.detail,'缺少必填参数 name')
  assert.equal(row.callId,'c1')
  assert.equal(traceEvent({seq:3,time:4,type:'tool/result',data:{message:{toolCallId:'native-call'}}}).callId,'native-call')
  assert.equal(failed('invalid arguments: sensitive data').detail,'参数校验失败')
  assert.equal(failed('private path and token').detail,undefined)
})

test('argSummary picks fields by priority and traceEvent covers commands', ()=>{
  assert.equal(argSummary(JSON.stringify({title:'  多行\n标题 '})),'多行')
  assert.equal(argSummary(JSON.stringify({description:'描述',name:'n'})),'描述')
  assert.equal(argSummary(JSON.stringify({cmd:'pnpm  test',name:'x'})),'pnpm test')
  assert.equal(argSummary(JSON.stringify({path:'a/b.txt'})),'a/b.txt')
  assert.equal(argSummary(JSON.stringify({pattern:'^v\\d+$'})),'^v\\d+$')
  assert.equal(argSummary(JSON.stringify({url:'http://x/y',query:'q'})),'http://x/y')
  assert.equal(argSummary(JSON.stringify({name:'只有名字'})),'只有名字')
  assert.equal(argSummary('不是 JSON'),undefined)
  assert.equal(argSummary('{ }'),'空参数 {}')
  assert.equal(argSummary(JSON.stringify({title:'  '})),undefined)
  assert.equal(argSummary(JSON.stringify({title:'x'.repeat(300)})).length,200)
  assert.equal(argSummary(undefined),undefined)
  const call=traceEvent({seq:1,time:2,type:'tool/call',data:{turn:1,name:'read_file',callId:'c1',arguments:JSON.stringify({path:'a.txt'})}})
  assert.equal(call.detail,'a.txt')
  const run=traceEvent({seq:3,time:4,type:'command/run',data:{commandId:'c',name:'help',args:' /help 主题 ',source:'user'}})
  assert.equal(run.name,'help')
  assert.equal(run.detail,'/help 主题')
  const done=traceEvent({seq:5,time:6,type:'command/done',data:{commandId:'c',kind:'error',text:'失败'}})
  assert.equal(done.result,'error')
  assert.equal(traceEvent({seq:7,time:8,type:'command/done',data:{commandId:'c',kind:'success'}}).result,'completed')
})
