import assert from 'node:assert/strict'
import {test} from 'node:test'
import {dshProgress} from '../src/dsh-chat-rounds.ts'
import {currentTeamStep,sameProgress,stepTitle,turnSummary} from '../src/components/chat/execution-steps.ts'
import {stepDuration,watchStepTime} from '../src/components/chat/step-clock.ts'

test('the current step follows live calls, carries failures, and gives questions and reconnection priority',()=>{
  const items=dshProgress([],[
    {seq:1,type:'tool/call',name:'read',callId:'r'},
    {seq:2,type:'tool/call',name:'skill',callId:'s'},
    {seq:3,type:'tool/call',name:'subagent_fork',callId:'f'},
    {seq:4,type:'tool/result',result:'error',callId:'s'},
    {seq:5,type:'compaction/end',result:'error'},
  ],true)
  const live={items,thinking:false,waiting:false,running:true}
  assert.deepEqual(turnSummary(live),{label:'续聊子代理',failures:2})
  assert.equal(turnSummary({...live,items:[...items].reverse()}).label,'续聊子代理')
  assert.equal(turnSummary({...live,waiting:true}).label,'等待确认')
  assert.equal(turnSummary({...live,paused:true}).label,'等待重新连接')
  assert.equal(turnSummary({...live,items:[],thinking:true}).label,'正在思考')
  assert.equal(turnSummary({...live,items:[]}).label,'正在生成回复')
  assert.deepEqual(turnSummary({...live,running:false}),{label:'执行过程 · 4 步',failures:2})
  assert.equal(stepTitle({kind:'command',name:'test'}),'执行命令 · test')
  assert.equal(stepTitle(items[1]),'调用工具 · skill')
  assert.equal(stepTitle(items[3]),'上下文整理失败')
})

test('streaming text can reuse a trace, but changes to status, duration and detail always invalidate it',()=>{
  const progress={items:[
    {kind:'tool',seq:3,name:'read',detail:'one',status:'success',duration:15},
    {kind:'command',seq:4,name:'test',status:'loading'},
    {kind:'compaction',seq:5,failed:false,duration:300},
  ],thinking:false,waiting:false,running:true,start:100}
  assert.equal(sameProgress(progress,structuredClone(progress)),true)
  assert.equal(sameProgress(progress,{...progress,items:progress.items.slice(1)}),false)
  for(const patch of [{running:false},{paused:true},{thinking:true},{waiting:true},{start:200},{end:301},{compact:true}]){
    assert.equal(sameProgress(progress,{...progress,...patch}),false)
  }
  for(const [i,patch] of [[0,{status:'error'}],[0,{name:'read2'}],[0,{detail:'two'}],[0,{duration:16}],
    [1,{seq:11}],[1,{kind:'tool'}],[2,{failed:true}],[2,{duration:301}]]){
    const updated=structuredClone(progress)
    Object.assign(updated.items[i],patch)
    assert.equal(sameProgress(progress,updated),false)
  }
})

test('team summaries distinguish the latest reply from an earlier tool and follow workers during handoff',()=>{
  const task={agentStatus:'running',agentProcess:[{kind:'tool',text:'write'}]}
  assert.equal(currentTeamStep(task),'调用工具 · write')
  assert.equal(currentTeamStep({...task,agentDraft:'live text'}),'正在生成回复')
  assert.equal(currentTeamStep({...task,agentProcess:[{kind:'thinking',text:'sensitive'}]}),'正在思考')
  for(const state of ['queued','failed','succeeded','unknown','offline','expired']){
    assert.equal(currentTeamStep({...task,agentStatus:state}),'')
  }
  const child={status:'running',agentName:'检查',process:[{kind:'progress',text:'运行   测试'}]}
  const waiting={...task,agentStatus:'waiting',childTasks:[child,{status:'offline'}]}
  assert.equal(currentTeamStep(waiting),'检查 · 运行 测试')
  assert.equal(currentTeamStep({...waiting,childTasks:[child,child]}),'2 个分工执行中')
})

test('durations distinguish a completed subsecond step from a live timer and never print invalid values',()=>{
  assert.equal(stepDuration(500),'不到 1 秒')
  assert.equal(stepDuration(500,true),'0 秒')
  assert.equal(stepDuration(1599),'1 秒')
  assert.equal(stepDuration(61299),'1 分 1 秒')
  assert.equal(stepDuration(3720999),'1 小时 2 分')
  for(const invalid of [-10,Infinity,NaN])assert.equal(stepDuration(invalid),'')
})

function testClock(t,withObserver=true) {
  const document=Object.assign(new EventTarget(),{hidden:false})
  const intervals=new Set()
  const observed=new Set()
  let notify
  let now=1_000_000
  class Observer{
    constructor(listener){notify=listener}
    observe(element){observed.add(element)}
    unobserve(element){observed.delete(element)}
    disconnect(){observed.clear()}
  }
  t.mock.method(Date,'now',()=>now)
  t.mock.method(globalThis,'setInterval',callback=>{intervals.add(callback);return callback})
  t.mock.method(globalThis,'clearInterval',interval=>intervals.delete(interval))
  for(const [name,value] of Object.entries({document,IntersectionObserver:withObserver?Observer:undefined})){
    const saved=Object.getOwnPropertyDescriptor(globalThis,name)
    Object.defineProperty(globalThis,name,{configurable:true,value})
    t.after(()=>saved?Object.defineProperty(globalThis,name,saved):delete globalThis[name])
  }
  return {
    intervals,observed,
    tick(ms=1000){now+=ms;for(const fire of intervals)fire()},
    intersect(target,isIntersecting){notify([{target,isIntersecting}])},
    hide(value){document.hidden=value;document.dispatchEvent(new Event('visibilitychange'))},
  }
}

test('only visible running rows share a timer and foreground recovery catches up without replaying ticks',t=>{
  const clock=testClock(t)
  const a={},b={},ticks=[],other=[]
  const removeA=watchStepTime(a,now=>ticks.push(now))
  const removeB=watchStepTime(b,now=>other.push(now))
  try{
    assert.equal(clock.intervals.size,0)
    clock.intersect(a,true)
    clock.intersect(b,true)
    assert.equal(clock.intervals.size,1)
    clock.tick()
    assert.deepEqual(ticks,[1_000_000,1_001_000])
    assert.deepEqual(other,ticks)
    clock.intersect(a,false)
    clock.tick()
    assert.deepEqual(ticks,[1_000_000,1_001_000])
    assert.equal(other.at(-1),1_002_000)
    clock.intersect(b,false)
    assert.equal(clock.intervals.size,0)
    clock.hide(true)
    clock.intersect(a,true)
    clock.tick(30_000)
    assert.equal(clock.intervals.size,0)
    clock.hide(false)
    assert.deepEqual(ticks,[1_000_000,1_001_000,1_032_000])
    assert.equal(clock.intervals.size,1)
    clock.hide(true)
    assert.equal(clock.intervals.size,0)
    clock.hide(false)
  }finally{removeA();removeB()}
  clock.intersect(a,true)
  assert.equal(clock.observed.size,0)
  assert.equal(clock.intervals.size,0)
})

test('WebViews without IntersectionObserver still pause on visibility and unsubscribe cleanly',t=>{
  const clock=testClock(t,false)
  const ticks=[]
  const remove=watchStepTime({},time=>ticks.push(time))
  try{
    clock.tick()
    clock.hide(true)
    clock.tick(2000)
    clock.hide(false)
    assert.deepEqual(ticks,[1_000_000,1_001_000,1_003_000])
  }finally{remove()}
  assert.equal(clock.intervals.size,0)
})
