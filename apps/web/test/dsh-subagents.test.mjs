import assert from 'node:assert/strict'
import test from 'node:test'
import {agentTime,agentTokens,childFrame,emptyChild,mergeChildMessages} from '../src/dsh-subagents.ts'

test('a reconnected subagent keeps large drafts until the final message replaces them',()=>{
  const prefix='鲸'.repeat(40000)
  const suffix='尾🐳'.repeat(14000)
  const start=childFrame(emptyChild,{type:'snapshot',messages:[],draft:prefix,running:true})
  const live=childFrame(start,{type:'draft',text:suffix})
  assert.ok(live.draft===prefix+suffix)
  const end=childFrame(live,{type:'message',message:{seq:1,role:'assistant',text:prefix+suffix}})
  assert.equal(end.draft,'')
  assert.ok(end.messages[0].text===prefix+suffix)
})

test('subagent details merge history, draft and committed events independently of the root',()=>{
  const task={seq:4,role:'user',text:'任务'}
  const reply={seq:7,role:'assistant',text:'结果'}
  const start=childFrame(emptyChild,{type:'snapshot',messages:[task],before:4,draft:'',running:true})
  const update=childFrame(start,{type:'draft',text:'结'})
  const final=childFrame(update,{type:'message',message:reply})
  assert.equal(update.draft,'结')
  assert.equal(final.draft,'')
  assert.deepEqual(childFrame(final,{type:'message',message:reply}).messages,[task,reply])
  assert.deepEqual(mergeChildMessages([{seq:2},{seq:4,text:'旧副本'}],final.messages),[{seq:2},task,reply])
  const done=childFrame(final,{type:'state',result:'completed'})
  assert.equal(done.running,false)
  assert.deepEqual(childFrame(done,{type:'subagent-unavailable'}),{...emptyChild,unavailable:true})
  assert.equal(emptyChild.messages.length,0)
})

test('subagent metrics match the DSH list and count active time',()=>{
  assert.equal(agentTime(115900),'1分55秒')
  assert.equal(agentTime(11000),'11秒')
  assert.equal(agentTime(11000,51000),'1分2秒')
  assert.equal(agentTime(11000,-1200),'11秒')
  assert.equal(agentTokens(261021),'261K tok')
  assert.equal(agentTokens(89208),'89.2K tok')
})
