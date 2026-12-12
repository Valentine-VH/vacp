import assert from 'node:assert/strict'
import test from 'node:test'
import { previousDispatch } from '../src/task-dispatch.ts'

const agent=id=>({id,nodeId:'host',ownDevice:true,dsh:true,duty:'worker'})
const child=id=>({id,agentName:id,input:'目标\n\n你的分工\n'+id+' 的分工'})
const report=id=>({id,agentId:id,mode:'worktree',report:{branch:'vacp/'+id}})
const task={
  agentId:'A',agents:[agent('A'),agent('B')],status:'todo',
  models:[{alias:'model',isDefault:true}],requestedModel:'model',
  messages:[{taskId:'old',childTasks:[]},{taskId:'summary',body:'目标',modelAlias:'model',childTasks:[child('B'),child('A')]}],
  reports:[{id:'old',mode:'diff'},{id:'summary',parallel:true},report('A'),report('B')],
}

test('a revised brief keeps the latest parallel plan, per-member branch and explicit model',()=>{
  const previous=previousDispatch(task)
  assert.equal(previous.mode,'parallel')
  assert.equal(previous.model,'model')
  assert.deepEqual(previous.peers,['B'])
  assert.deepEqual(previous.instructions,{A:'A 的分工',B:'B 的分工'})
  assert.deepEqual(previous.workers,[{name:'B',branch:'vacp/B'},{name:'A',branch:'vacp/A'}])
  assert.equal(previous.missingPeers,false)
})

test('an unavailable parallel plan keeps the primary isolated and omits invalid peers and routes',()=>{
  for (const peer of [undefined,{...agent('B'),nodeId:'another'},{...agent('B'),duty:'reviewer'}]) {
    const previous=previousDispatch({...task,agents:[agent('A'),peer].filter(Boolean),models:[]})
    assert.equal(previous.mode,'worktree')
    assert.deepEqual(previous.peers,[])
    assert.equal(previous.missingPeers,true)
    assert.equal(previous.model,undefined)
  }
})

test('a worktree is only reused for an eligible device and the last round determines the next mode',()=>{
  const isolated={...task,requestedModel:null,messages:[{taskId:'A',agentName:'A',modelAlias:'model',childTasks:[]}]}
  assert.equal(previousDispatch(isolated).mode,'worktree')
  assert.equal(previousDispatch(isolated).model,undefined)
  const lost=previousDispatch({...isolated,agents:[{...agent('A'),ownDevice:false}]})
  assert.equal(lost.mode,'off')
  assert.equal(lost.isolated,true)
  const plain=previousDispatch({...task,messages:[...task.messages,{taskId:'plain',childTasks:[]}]})
  assert.equal(plain.mode,'off')
  assert.deepEqual(plain.workers,[])
})
