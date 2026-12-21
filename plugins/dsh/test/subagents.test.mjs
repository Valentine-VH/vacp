import assert from 'node:assert/strict'
import test from 'node:test'
import {childRunCache,readChildRuns,resolveSubagent,subagentFrame,subagentIndex} from '../subagents.js'

const address={kind:'subagent',parentSessionId:'root',childSessionId:'a',mode:'continuable'}
const boundary=(seq,type,turn,time)=>({event:{type:'turn/'+type,seq,time,data:{turn}}})

test('native history keeps child intervals across page cuts without inheriting parent turns or sending messages',async()=>{
  const seen=[]
  const controller={
    async projections({sessionId}) {
      assert.equal(sessionId,'a')
      return {values:{subagent:{seq:3,mode:'continuable'}}}
    },
    async page(request) {
      assert.deepEqual(request.address,address)
      assert.ok(request.turnWindow.minMessages>0 && request.turnWindow.minMessages<=request.maxMessages)
      seen.push(request.beforeSeq)
      if (!request.beforeSeq) return {hasMore:true,records:[
        boundary(6,'end',2,1300),boundary(7,'start',3,8100),boundary(8,'end',3,9000),
        boundary(9,'start',4,9100),boundary(10,'end',4,9000),boundary(11,'start',5,9200),
      ]}
      return {hasMore:true,records:[
        boundary(0,'start',1,100),boundary(1,'end',1,800),
        {event:{seq:3,type:'subagent/descriptor'}},boundary(4,'start',2,1000),
        {event:{seq:5,type:'assistant/message',data:{text:'private'}}},
      ]}
    },
  }
  const runs=await readChildRuns(controller,address,undefined,new AbortController().signal)
  assert.deepEqual(seen,[undefined,6])
  assert.deepEqual(runs,[{turn:2,start:1000,end:1300},{turn:3,start:8100,end:9000}])
})

test('the DSH descriptor can arrive inside the first turn and only the last sixteen runs are retained',async()=>{
  const records=[boundary(0,'start',1,500),{event:{seq:1,type:'subagent/descriptor'}},boundary(2,'end',1,600)]
  const read=()=>readChildRuns({page:async()=>({records})},address,1,new AbortController().signal)
  assert.deepEqual(await read(),[{turn:1,start:500,end:600}])
  for(let turn=2;turn<=22;turn++)records.push(boundary(2*turn-1,'start',turn,turn*500),boundary(2*turn,'end',turn,turn*500+100))
  const runs=await read()
  assert.equal(runs.length,16)
  assert.equal(runs[0].turn,7)
  assert.equal(runs.at(-1).turn,22)
})

test('history cache reuses settled turns, a live run starts at active.since and revoked watches stop reading',async t=>{
  t.mock.method(Date,'now',()=>10000)
  const abort=new AbortController()
  t.after(()=>abort.abort())
  let reads=0
  const loaded=Promise.withResolvers()
  const history=childRunCache({async page(){
    reads++
    return {records:[boundary(4,'start',1,500),boundary(5,'end',1,1500)]}
  }},abort.signal,loaded.resolve,()=>true)
  const child={parent:'root',descriptor:3,turn:2,running:true,
    timing:{settledMs:1000,active:{since:9000,through:9500}}}
  const frame=()=>subagentFrame([{id:'a',mode:'continuable',createdAt:100}],{id:'root'},
    new Map([['a',child]]),()=>true,history).items[0]
  assert.deepEqual(frame().runs,[{start:9000,end:10000,turn:2,live:true}])
  await loaded.promise
  child.tokens=10000
  assert.deepEqual(frame().runs,[{start:500,end:1500,turn:1},{start:9000,end:10000,turn:2,live:true}])
  assert.equal(frame().duration,2000)
  abort.abort()
  child.running=false
  frame()
  assert.equal(reads,1)
})

test('direct children use native running, timing, and token buckets without counting repeated calls',t=>{
  t.mock.method(Date,'now',()=>9000)
  const index=subagentIndex([
    {sessionId:'root'},
    {sessionId:'a',parentSessionId:'root',origin:'subagent',running:true,projections:{values:{
      subagentTiming:{settledMs:1000,active:{since:5000,through:6000}},
      tokenUsage:{uncachedInputTokens:2,outputTokens:6,cacheReadTokens:5,cacheWriteTokens:1,reasoningTokens:4},
    }}},
    {sessionId:'b',parentSessionId:'root',origin:'subagent',projections:{values:{
      subagentTiming:{settledMs:4000,lastTurnCompleted:true}}}},
    {sessionId:'c',parentSessionId:'root',origin:'subagent',projections:{values:{
      subagentTiming:{settledMs:1200,lastTurnCompleted:false}}}},
    {sessionId:'d',parentSessionId:'root',origin:'subagent'},
    {sessionId:'e',parentSessionId:'other',origin:'subagent',running:true},
  ])
  const catalog=['a','b','c','d','a','e','session-vacp-team-test'].map(id=>({id,mode:'continuable',name:id}))
  catalog.push({id:'x',mode:'external'})
  const {items}=subagentFrame(catalog,{id:'root'},index,()=>true)
  assert.equal(index.has('root'),false)
  assert.deepEqual(items.map(i=>[i.id,i.status,i.duration]),[
    ['a','running',5000],['b','completed',4000],['c','stopped',1200],
    ['d','inactive',undefined],['e','unavailable',undefined],['x','external',undefined],
  ])
  assert.equal(items[0].tokens,14)
  assert.equal(items[4].tokens,undefined)
})

test('every subagent hop requires a matching catalogue, child header and descriptor',async()=>{
  const index=new Map([['a',{parent:'root'}],['b',{parent:'a'}],['other',{parent:'elsewhere'}],
    ['external',{parent:'root'}],['stray',{parent:'root'}]])
  const projections={
    root:{subagentCatalog:[{id:'a',mode:'continuable'},{id:'other',mode:'one-shot'},{id:'external',mode:'external'}]},
    a:{subagent:{mode:'continuable',seq:10},subagentCatalog:[{id:'b',mode:'one-shot'}]},
    b:{subagent:{mode:'one-shot',seq:20}},
  }
  const controller={projections:async({sessionId})=>({values:projections[sessionId]})}
  const resolve=(branch,archived)=>resolveSubagent(controller,'root',branch,index,id=>id!==archived,new AbortController().signal)
  assert.deepEqual((await resolve('a.b')).address,{kind:'subagent',parentSessionId:'a',childSessionId:'b',mode:'one-shot'})
  for(const branch of ['b','other','stray','a.root','a.a','a..b','external','missing'])assert.equal(await resolve(branch),undefined)
  assert.equal(await resolve('a.b','a'),undefined)
  projections.a.subagent.mode='one-shot'
  assert.equal(await resolve('a.b'),undefined)
  projections.a.subagent=null
  assert.equal(await resolve('a'),undefined)
})
