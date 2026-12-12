import assert from 'node:assert/strict'
import test from 'node:test'
import { toolDiagnostics } from '../src/tool-diagnostics.ts'

test('tool streaks survive interleaving, reset on recovery and do not cross turns',()=>{
  const events=[]
  const run=(name,result='error')=>{
    const callId=String(events.length)
    events.push({type:'tool/call',name,callId,seq:events.length},{type:'tool/result',callId,result,detail:'缺少必填参数 name'})
  }
  run('skill');run('glob');run('skill');run('glob')
  assert.equal(toolDiagnostics(events).latest,undefined)
  run('skill')
  assert.equal(toolDiagnostics(events).latest.streak,3)
  assert.deepEqual(toolDiagnostics(events).summary.get('glob'),{total:2,failed:2,completed:0})
  run('skill','completed')
  assert.equal(toolDiagnostics(events).latest,undefined)
  run('glob')
  assert.equal(toolDiagnostics(events).latest.name,'glob')
  events.push({type:'turn/start',turn:2})
  run('glob')
  assert.equal(toolDiagnostics(events).latest,undefined)
})

test('orphaned results and duplicate events do not inflate counts',()=>{
  const result={type:'tool/result',callId:'a',result:'error'}
  const {summary,latest}=toolDiagnostics([result,{type:'tool/call',callId:'a',name:'skill'},result,result,result])
  assert.equal(summary.get('skill').failed,1)
  assert.equal(latest,undefined)
})
