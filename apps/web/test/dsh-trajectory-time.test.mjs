import assert from 'node:assert/strict'
import test from 'node:test'
import {layoutTraceTime,occupiedTime} from '../src/dsh-trajectory-time.ts'
import {agentEvents,timedRows,toTraceRows} from '../src/dsh-trajectory.ts'
import {toolDiagnostics} from '../src/tool-diagnostics.ts'
import {dshProgress} from '../src/dsh-chat-rounds.ts'
import {stepTitle,turnSummary} from '../src/components/chat/execution-steps.ts'

test('overlapping rounds and untimed-turn context events share the same time coordinates',()=>{
  const {intervals,labels}=layoutTraceTime([
    {seq:1,turn:1,time:1000},
    {seq:2,turn:2,time:1500},
    {seq:3,time:1500},
    {seq:4,turn:1,time:2000,duration:1000},
    {seq:5,turn:2,time:2400,duration:900},
  ])
  assert.deepEqual(intervals.get(1),{start:5,end:5})
  assert.equal(intervals.get(4).start,labels[0].offset)
  assert.equal(intervals.get(2).end,intervals.get(3).end)
  assert.equal(intervals.get(5).start,labels[1].offset)
  const width=seq=>intervals.get(seq).end-intervals.get(seq).start
  assert.ok(Math.abs(width(5)/width(4)-0.9)<1e-9)
})

test('idle gaps are compressed without shifting short markers or changing duration ratios',()=>{
  const {intervals,labels}=layoutTraceTime([
    {seq:1,turn:1,time:1100,duration:100},
    {seq:2,turn:2,time:61000},
    {seq:3,turn:2,time:61200,duration:200},
  ])
  assert.ok(Math.abs(labels[1].offset-intervals.get(1).end-14)<1e-9)
  assert.equal(intervals.get(2).end,intervals.get(3).start)
  assert.ok(Math.abs((intervals.get(3).end-intervals.get(3).start)-2*(intervals.get(1).end-intervals.get(1).start))<1e-9)
})

test('turn duration is not user input and model generation continues without repeated request headers',()=>{
  const rows=toTraceRows([
    {seq:0,time:0,type:'turn/start',turn:1},
    {seq:1,time:100,type:'step/start',turn:1,step:1},
    {seq:2,time:110,type:'user/message'},
    {seq:3,time:130,type:'context/update'},
    {seq:4,time:150,type:'request/header',name:'model-a'},
    {seq:5,time:2150,type:'assistant/message',turn:1,step:1},
    {seq:6,time:2200,type:'tool/call',callId:'a',name:'wait_agent',detail:'job a'},
    {seq:7,time:118000,type:'tool/result',callId:'a'},
    {seq:8,time:118020,type:'step/end',turn:1,step:1},
    {seq:9,time:118100,type:'step/start',turn:1,step:2},
    {seq:10,time:120990,type:'assistant/message',turn:1,step:2},
    {seq:11,time:120998,type:'step/end',turn:1,step:2},
    {seq:12,time:121000,type:'turn/end',turn:1},
  ],[])
  const spans=timedRows(rows)
  assert.deepEqual(spans.map(s=>[s.lane,s.duration]),[
    ['turn',121000],['wait',115800],['model',2890],['model',2000],
  ])
  assert.equal(spans[1].label,'等待消息')
  assert.equal(spans[1].detail,'job a')
  assert.equal(spans[2].includesPreparation,true)
  assert.equal(spans[2].name,'model-a')
  assert.equal(spans[3].includesPreparation,false)
  assert.equal(rows.find(row=>row.lane==='input').type,'user/message')
  const {intervals,width,ruler}=layoutTraceTime(spans)
  assert.ok(intervals.get(12).end<=width && intervals.get(12).end>width*0.98)
  assert.equal(ruler.at(-1).ms,121000)
})

test('message waits stay out of both tool wall time and tool diagnostics, even when concurrent',()=>{
  const rows=toTraceRows([
    {seq:1,time:100,type:'turn/start',turn:1},
    {seq:2,time:200,type:'tool/call',callId:'w',name:'wait_agent'},
    {seq:3,time:250,type:'tool/call',callId:'r',name:'read'},
    {seq:4,time:300,type:'tool/result',callId:'r'},
    {seq:5,time:5200,type:'tool/result',callId:'w'},
    {seq:6,time:5300,type:'turn/end',turn:1},
  ],[])
  const spans=timedRows(rows)
  assert.equal(occupiedTime(spans.filter(row=>row.lane==='tool')),50)
  assert.equal(occupiedTime(spans.filter(row=>row.lane==='wait')),5000)
  assert.deepEqual(rows.filter(row=>row.lane==='wait').map(row=>row.label),['等待消息','等待结束'])
  assert.deepEqual([...toolDiagnostics(rows).summary.keys()],['read'])
  const items=dshProgress([],rows,false)
  assert.equal(stepTitle(items[0]),'等待消息')
  const open=rows.slice(0,2)
  assert.equal(turnSummary({items:dshProgress([],open,true),running:true}).label,'等待消息')
  assert.equal(timedRows(open,2200,true)[0].duration,2000)
  assert.equal(timedRows(open,2200,false).length,0)
  assert.equal(timedRows([...open,rows[5]],6000,true).some(row=>row.lane==='wait'),false)
})

test('child turns use their own time ranges and retain gaps and overlaps independently of parent waits',()=>{
  const rows=toTraceRows([
    {seq:1,time:1000,type:'turn/start',turn:7},
    {seq:2,time:1800,type:'tool/call',name:'wait_agent',callId:'w'},
    {seq:3,time:3000,type:'tool/result',callId:'w'},
    {seq:4,time:6000,type:'turn/end',turn:7},
  ],[])
  const children=[
    {name:'A',runs:[{start:1100,end:3300,turn:1},{start:4000,end:4500,turn:2}]},
    {name:'B',runs:[{start:1300,end:3500,turn:1}]},
    {name:'legacy',duration:5000},
    {name:'old',runs:[{start:200,end:600}]},
    {name:'private',status:'unavailable',runs:[{start:1000,end:6000}]},
  ]
  const events=agentEvents(rows,children)
  assert.equal(events.length,6)
  assert.equal(new Set(events.map(row=>row.seq)).size,6)
  assert.ok(events.every(row=>row.turn===7 && row.seq<0))
  const spans=timedRows([...rows,...events])
  const agents=spans.filter(row=>row.lane==='subagent')
  assert.deepEqual(agents.map(row=>[row.name,row.startTime,row.duration]),[
    ['A',1100,2200],['B',1300,2200],['A',4000,500],
  ])
  assert.equal(occupiedTime(agents),2900)
  assert.equal(occupiedTime(spans.filter(row=>row.lane==='wait')),1200)
  const {intervals,ruler}=layoutTraceTime(spans)
  assert.equal(ruler.at(-1).ms,5000)
  assert.ok(intervals.get(agents[0].seq).start<intervals.get(3).start)
  assert.ok(intervals.get(agents[0].seq).end>intervals.get(3).end)
})

test('a live child can outlive a parent round and overlap the next one without extending either round',()=>{
  const rows=toTraceRows([
    {seq:1,time:100,type:'turn/start',turn:1},
    {seq:2,time:200,type:'turn/end',turn:1},
    {seq:3,time:500,type:'turn/start',turn:2},
    {seq:4,time:600,type:'turn/end',turn:2},
  ],[])
  const children=[{name:'A',status:'running',runs:[{start:150,end:350,live:true}]}]
  assert.equal(timedRows(agentEvents(rows,children))[0].duration,200)
  const events=agentEvents(rows,children,650)
  const spans=timedRows([...rows,...events],650,false)
  assert.equal(spans.length,3)
  assert.equal(spans[0].duration,500)
  assert.equal(spans[0].live,true)
  assert.equal(layoutTraceTime(spans).ruler.at(-1).ms,550)
  assert.equal(agentEvents(rows,children,650,2)[0].turn,2)
  assert.deepEqual(agentEvents(rows,children,400,2),[])
})

test('overlapping tool intervals count wall time once while retaining each call',()=>{
  const spans=timedRows(toTraceRows([
    {seq:0,time:500,type:'tool/call',name:'a',callId:'a',turn:1},
    {seq:1,time:600,type:'tool/call',name:'b',callId:'b',turn:1},
    {seq:2,time:640,type:'tool/result',callId:'b',turn:1},
    {seq:3,time:700,type:'tool/result',callId:'a',turn:1},
    {seq:4,time:900,type:'tool/call',name:'c',callId:'c',turn:1},
    {seq:5,time:910,type:'tool/result',callId:'c',turn:1},
  ],[]))
  assert.deepEqual(spans.map(row=>row.duration),[200,40,10])
  assert.equal(occupiedTime(spans),210)
})

test('incomplete windows and mismatched turns, step numbers and clocks never invent durations',()=>{
  const rows=toTraceRows([
    {seq:1,time:0,type:'assistant/message',turn:1,step:1},
    {seq:2,time:100,type:'turn/end',turn:1},
    {seq:3,time:200,type:'turn/start',turn:2},
    {seq:4,time:210,type:'step/start',turn:2,step:1},
    {seq:5,time:230,type:'assistant/message',turn:2,step:2},
    {seq:6,time:250,type:'tool/call',callId:'a',turn:2},
    {seq:7,time:260,type:'tool/result',callId:'a',turn:3},
    {seq:8,time:270,type:'command/run',name:'a'},
    {seq:9,time:280,type:'command/done',name:'other'},
    {seq:10,time:290,type:'compaction/start',compactionId:'1'},
    {seq:11,time:285,type:'compaction/end',compactionId:'1'},
  ],[])
  assert.deepEqual(timedRows(rows),[])
  assert.equal(rows.length,11)
})
