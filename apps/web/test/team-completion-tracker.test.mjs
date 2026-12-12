import assert from 'node:assert/strict'
import test from 'node:test'
import { completionTracker } from '../src/mobile/team-completion-tracker.ts'

test('one baseline, no duplicates on reconnect, one wake per changed category after sleep',()=>{
  const notifications=[]
  const track=completionTracker(kind=>notifications.push(kind))
  const send=(member,leader)=>track(JSON.stringify({member,leader}))
  send(3,6)
  send(3,6)
  assert.deepEqual(notifications,[])
  send(4,6)
  send(3,6)
  send(4,6)
  assert.deepEqual(notifications,['member'])
  send(8,10)
  send(8,10)
  assert.deepEqual(notifications,['member','member','leader'])
})

test('invalid frames cannot affect a new account or workspace baseline',()=>{
  const alerts=[]
  const track=completionTracker(kind=>alerts.push(kind))
  for (const bad of ['','null','{}','{"member":-1,"leader":0}','{"member":0.1,"leader":5}']) track(bad)
  track('{"member":5,"leader":0}')
  const next=completionTracker(kind=>alerts.push(kind))
  next('{"member":10,"leader":20}')
  next('{"member":10,"leader":21}')
  assert.deepEqual(alerts,['leader'])
})
