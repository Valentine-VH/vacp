import assert from 'node:assert/strict'
import test from 'node:test'
import { taskPrompt } from '../dist/project-board.js'

test('redispatch keeps the brief and rejects unresolved or active rounds',()=>{
  const task={goal:'修复构建',criteria:'测试通过',context:'',lastMessageId:'previous'}
  for(const status of ['expired','failed'])
    assert.match(taskPrompt({...task,status},'开始执行'),/修复构建[\s\S]*测试通过/)
  assert.throws(()=>taskPrompt({...task,status:'unknown'},'开始执行'),e=>e.getStatus()===409 && /避免重复派发/.test(e.message))
  for(const status of ['running','accepted'])
    assert.throws(()=>taskPrompt({...task,status},'开始执行'),/不能派发/)
})
