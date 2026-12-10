import assert from 'node:assert/strict'
import test from 'node:test'
import {teamTaskProgress,teamTaskState} from '../src/components/chat/team-task-state.ts'

test('the card distinguishes an occupied host from ordinary dispatch and from an offline device',()=>{
  assert.notEqual(teamTaskState('queued','host_busy'),teamTaskState('queued'))
  assert.equal(teamTaskState('offline','host_busy'),'等待设备上线')
  assert.equal(teamTaskState('running','host_busy'),'执行中')
  assert.deepEqual(teamTaskProgress([]),{count:'',blocker:''})
  const children=[{agentName:'开发',status:'succeeded'},{agentName:'测试',status:'queued',waitReason:'host_busy'}]
  assert.deepEqual(teamTaskProgress(children),{count:'分工完成 1/2',blocker:'测试 · 宿主忙，正在排队'})
})

test('a child requiring reconciliation remains visible even when a sibling is offline',()=>{
  assert.deepEqual(teamTaskProgress([
    {agentName:'测试',status:'offline'},
    {agentName:'开发',status:'unknown'},
    {agentName:'设计',status:'succeeded'},
  ]),{count:'分工完成 1/3',blocker:'开发 · 执行结果待核对'})
})
