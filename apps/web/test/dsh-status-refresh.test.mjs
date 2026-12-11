import assert from 'node:assert/strict'
import test from 'node:test'
import {setImmediate} from 'node:timers/promises'
import {refreshVisibleStatuses} from '../src/dsh-status-refresh.ts'

test('visible rows retry at most twice, reuse checked unknowns and stop when hidden',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const reads=[], cache=new Map()
  const request=async path=>{
    reads.push(path)
    if (path==='offline') throw Error('offline')
    return path==='checked' || (path==='timeout' && reads.filter(p=>p===path).length>1)
  }
  const rows=[['timeout',1],['checked',1],['offline',1]]
  const stop=refreshVisibleStatuses(rows,cache,request)
  await setImmediate()
  t.mock.timers.tick(4000);await setImmediate()
  t.mock.timers.tick(4000);await setImmediate()
  t.mock.timers.tick(4000);await setImmediate()
  stop()
  assert.deepEqual(reads,['timeout','checked','offline','timeout','offline','offline'])
  const hide=refreshVisibleStatuses([['offline',2]],cache,request)
  await setImmediate()
  hide()
  t.mock.timers.tick(8000);await setImmediate()
  assert.equal(reads.length,7)
})
