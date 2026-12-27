import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { connectDshChannel } from '../remote-conversations.js'

function fakeChannel(t, controller, packets, workspaceModels) {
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
    undefined,undefined,undefined,undefined,undefined,workspaceModels)
  t.after(()=>link.close())
  return {socket,link}
}

test('long native text survives reconnect, continued streaming, commit and history without oversized frames',async t=>{
  const packets=[]
  const prefix='鲸'.repeat(47999)+'🐳'+'中文'.repeat(9000)
  const delta='a'.repeat(47999)+'🐳'+'最后一行'
  const body=prefix+delta
  const record=(seq,text)=>({event:{seq,type:'assistant/message',data:{message:{content:[{type:'text',text}]}}}})
  const records=[record(1,body),record(2,body)]
  const {socket}=fakeChannel(t,{
    async *follow(){
      yield {type:'snapshot',records,assistantStream:{activeAttempt:{stream:[{type:'text-chunks',texts:[prefix]}]}}}
      yield {type:'assistant-stream',frame:{type:'chunk',chunk:{type:'text-delta',text:delta}}}
      yield {type:'event',...record(3,body)}
      await new Promise(()=>{})
    },
    async page({beforeSeq}){return {records:records.filter(row=>row.event.seq<beforeSeq)}}
  },packets)
  socket.onopen()
  socket.receive({type:'welcome',v:1,longText:true})
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true,cacheScope:'a'.repeat(64)})
  await setImmediate()
  const frames=packets.filter(p=>p.type==='frame').map(p=>p.frame)
  const snapshot=frames.find(f=>f.type==='snapshot')
  const chunks=frames.filter(f=>f.type==='draft' && f.text).map(f=>f.text)
  assert.ok(chunks.every(s=>s.isWellFormed() && s.length<=48000))
  assert.ok(snapshot.draft+chunks.join('')===body)
  assert.ok(frames.find(f=>f.type==='message').message.text===body)
  assert.deepEqual(snapshot.messages.map(m=>m.seq),[2])
  assert.ok(snapshot.messages[0].text===body)
  socket.receive({type:'history-request',id:'older',session:'shared',before:2,rounds:3})
  await setImmediate()
  const page=packets.find(p=>p.id==='older')
  assert.ok(page.messages[0].text===body)
  assert.equal(page.hasMore,false)
  assert.ok(packets.every(packet=>Buffer.byteLength(JSON.stringify(packet))<512*1024))
})

test('escaped text respects byte budgets and still advances history with old and new servers',async t=>{
  const packets=[]
  const records=[{event:{seq:42,type:'assistant/message',data:{content:[
    {type:'text',text:('🐳\u0001"\\').repeat(60000)},
    {type:'reasoning',text:'\u0001'.repeat(16000)}
  ]}}}]
  const {socket}=fakeChannel(t,{async page(){return {records,hasMore:true}}},packets)
  socket.onopen()
  for (const longText of [false,true]) {
    socket.receive({type:'welcome',v:1,longText})
    socket.receive({type:'history-request',session:'shared',id:'page'+longText,rounds:3})
    await setImmediate()
    const page=packets.find(packet=>packet.id==='page'+longText)
    assert.equal(page.before,42)
    assert.ok(Buffer.byteLength(JSON.stringify(page))<400*1024)
    const text=page.messages[0].text
    assert.ok(text.isWellFormed() && text.endsWith('请在 DSH 查看完整内容]'))
    assert.equal(text.length>48000,longText)
  }
})

test('history uses native events with its controller receiver, even when the page alias is removed',async t=>{
  const packets=[]
  const controller={
    async events({address,beforeSeq,maxMessages},signal){
      assert.equal(this,controller)
      assert.deepEqual(address,{kind:'session',sessionId:'shared'})
      assert.equal(beforeSeq,15)
      assert.equal(maxMessages,48)
      assert.ok(signal instanceof AbortSignal)
      return {records:roundRecords(),hasMore:false}
    },
  }
  const {socket}=fakeChannel(t,controller,packets)
  socket.onopen()
  const hello=packets.find(p=>p.type==='hello')
  assert.equal(hello.history,true)
  assert.equal(hello.historyRounds,true)
  assert.equal(hello.chatFiles,true)
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'history-request',session:'shared',id:'modern',before:15,rounds:5})
  await setImmediate()
  const page=packets.find(p=>p.id==='modern')
  assert.deepEqual(page.messages.map(m=>m.seq),[5,6,7,8,9,10,11,12,13,14])
  assert.equal(page.before,5)
})

test('history rechecks the native reader after the device handshake',async t=>{
  const packets=[]
  const controller={}
  const {socket}=fakeChannel(t,controller,packets)
  socket.onopen()
  const hello=packets.find(p=>p.type==='hello')
  assert.equal(hello.history,false)
  assert.equal(hello.historyProbe,true)
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'history-request',session:'shared',id:'early',rounds:5})
  await setImmediate()
  assert.equal(packets.find(p=>p.id==='early')?.unsupported,true)
  controller.events=async()=>({records:roundRecords()})
  socket.receive({type:'history-request',session:'shared',id:'ready',rounds:5})
  await setImmediate()
  assert.equal(packets.find(p=>p.id==='ready')?.messages.length,10)
})

test('registered gateway models cannot enable or serve a picker without the DSH model controller',async t=>{
  const packets=[]
  const controller={projections:async()=>({values:{}}),selectModel:t.mock.fn()}
  const registry={refresh:t.mock.fn(),pickerGroups:t.mock.fn(()=>[{id:'vacp-a',models:[{id:'chat'}]}])}
  const {socket}=fakeChannel(t,controller,packets,registry)
  socket.onopen()
  assert.equal(packets.find(packet=>packet.type==='hello').modelPicker,false)
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'model-request',session:'shared',id:'read'})
  socket.receive({type:'model-request',session:'shared',id:'write',selection:{provider:'vacp-a',model:'chat'}})
  await setImmediate()
  for (const id of ['read','write']) assert.equal(packets.find(packet=>packet.id===id)?.result,null)
  assert.equal(registry.refresh.mock.callCount(),0)
  assert.equal(registry.pickerGroups.mock.callCount(),0)
  assert.equal(controller.selectModel.mock.callCount(),0)
})

// 7 轮对话：每轮一条用户消息 + 一条助手消息，seq 递增。
function roundRecords() {
  const records=[]
  let seq=0
  for (let round=1;round<=7;round++) {
    records.push({event:{seq:++seq,type:'user/message',data:{turn:round,source:{kind:'user'},
      message:{content:[{type:'text',text:'问题'+round}]}}}})
    records.push({event:{seq:++seq,type:'assistant/message',data:{turn:round,
      message:{content:[{type:'text',text:'回答'+round}]}}}})
  }
  return records
}

test('five rounds with six assistant steps each fit the opening snapshot',async t=>{
  const packets=[]
  const records=roundRecords().flatMap(row=>Array(row.event.type==='user/message'?1:6).fill(row))
    .map(({event},i)=>({event:{...event,seq:i+1}}))
  const {socket}=fakeChannel(t,{
    async *follow({maxMessages}){
      yield {type:'snapshot',records:records.slice(-maxMessages)}
      await new Promise(()=>{})
    },
  },packets)
  socket.onopen()
  socket.receive({type:'welcome',v:1,longText:true})
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  await setImmediate()
  const snapshot=packets.find(p=>p.frame?.type==='snapshot').frame
  assert.equal(snapshot.messages.length,35)
  assert.deepEqual(snapshot.messages.filter(m=>m.role==='user').map(m=>m.turn),[3,4,5,6,7])
})

test('snapshot carries the last 5 rounds and supports a smaller explicit page to fill cache gaps', async t=>{
  const packets=[]
  const records=roundRecords()
  const pages=[]
  const controller={
    async *follow(){ yield {type:'snapshot',records}; await new Promise(()=>{}) },
    async page(request){
      pages.push(request)
      const before=request.beforeSeq ?? Infinity
      const filtered=records.filter(record=>record.event.seq<before)
      const max=request.maxMessages ?? 24
      return {records:filtered.slice(-max),hasMore:filtered.length>max}
    },
  }
  const {socket}=fakeChannel(t,controller,packets)
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  assert.equal(packets.find(packet=>packet.type==='hello').historyRounds,true)
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  await setImmediate()
  const snapshot=packets.find(packet=>packet.type==='frame' && packet.frame.type==='snapshot')?.frame
  // 快照只带最近 5 轮（第 3 轮用户消息起）。
  assert.deepEqual(snapshot.messages.map(message=>[message.seq,message.role,message.text]),[
    [5,'user','问题3'],[6,'assistant','回答3'],
    [7,'user','问题4'],[8,'assistant','回答4'],
    [9,'user','问题5'],[10,'assistant','回答5'],
    [11,'user','问题6'],[12,'assistant','回答6'],
    [13,'user','问题7'],[14,'assistant','回答7'],
  ])
  // 上拉一页 3 轮：宿主取回 5 轮（seq 1-10），裁到最近 3 轮并给出下一页游标。
  socket.receive({type:'history-request',id:'page1',session:'shared',before:11,limit:48,rounds:3})
  await setImmediate()
  const page1=packets.find(packet=>packet.id==='page1')
  assert.deepEqual(page1.messages.map(message=>message.seq),[5,6,7,8,9,10])
  assert.equal(page1.hasMore,true)
  assert.equal(page1.before,5)
  assert.deepEqual(pages.at(-1),{address:{kind:'session',sessionId:'shared'},beforeSeq:11,maxMessages:48})
  // 再上拉：只剩 2 轮时整页返回，且没有更早内容。
  socket.receive({type:'history-request',id:'page2',session:'shared',before:5,limit:48,rounds:3})
  await setImmediate()
  const page2=packets.find(packet=>packet.id==='page2')
  assert.deepEqual(page2.messages.map(message=>message.seq),[1,2,3,4])
  assert.equal(page2.hasMore,false)
  const cacheScope='a'.repeat(64)
  socket.receive({type:'watch',id:'initial',session:'shared',cacheScope})
  await setImmediate()
  const tagged=packets.find(p=>p.id==='initial' && p.frame?.type==='snapshot').frame.messages
  const known=tagged.map(entry=>entry.cacheTag)
  records.at(-1).event.data.message.content[0].text='修订后的回答'
  socket.receive({type:'watch',id:'reconnect',session:'shared',cacheScope,known})
  await setImmediate()
  const delta=packets.find(p=>p.id==='reconnect' && p.frame?.type==='snapshot').frame
  assert.deepEqual(delta.messages.map(m=>m.text),['修订后的回答'])
  assert.deepEqual(delta.retained.map(m=>m.seq),tagged.slice(0,-1).map(m=>m.seq))
  socket.receive({type:'history-request',id:'gap',session:'shared',before:11,after:8,rounds:3,cacheScope})
  await setImmediate()
  const gap=packets.find(p=>p.id==='gap')
  assert.deepEqual(gap.messages.map(m=>m.seq),[9,10])
  assert.equal(gap.before,5)
})

test('history falls back to message-count paging when the server omits rounds', async t=>{
  const packets=[]
  const records=roundRecords()
  const controller={
    async *follow(){ yield {type:'snapshot',records}; await new Promise(()=>{}) },
    async page(request){
      const filtered=records.filter(record=>record.event.seq<(request.beforeSeq ?? Infinity))
      const max=request.maxMessages ?? 24
      return {records:filtered.slice(-max),hasMore:filtered.length>max}
    },
  }
  const {socket}=fakeChannel(t,controller,packets)
  socket.onopen()
  socket.receive({type:'welcome',v:1})
  socket.receive({type:'watch',id:'watcher',session:'shared',owner:true})
  socket.receive({type:'history-request',id:'legacy',session:'shared',before:9,limit:6})
  await setImmediate()
  const legacy=packets.find(packet=>packet.id==='legacy')
  // 旧语义：按消息条数向上取 6 条（seq<9 的 8 条中最近 6 条）。
  assert.deepEqual(legacy.messages.map(message=>message.seq),[3,4,5,6,7,8])
  assert.equal(legacy.hasMore,true)
})
