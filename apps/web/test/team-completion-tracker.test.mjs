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

test('each increment carries only that category’s newest validated target and no message fields',()=>{
  const events=[]
  const track=completionTracker((kind,target)=>events.push([kind,target]))
  const room={kind:'room',id:'a1bf3111-86b1-4ddc-9d18-752d336d7407'}
  const task={kind:'task',id:'ff759310-9029-449b-8dce-f9cb377e2055'}
  const send=(member,leader,targets)=>track(JSON.stringify({member,leader,targets}))
  send(1,1,{member:room})
  send(3,2,{member:{...room,preview:'private'},leader:{...task,origin:'private'}})
  send(3,2,{member:task,leader:room})
  send(4,2,{member:task})
  assert.deepEqual(events,[['member',room],['leader',task],['member',task]])
})

test('legacy, inaccessible or invalid destinations still emit a generic notification and never reuse a stale ID',()=>{
  const events=[]
  const track=completionTracker((kind,target)=>events.push([kind,target]))
  const room={kind:'room',id:'a1bf3111-86b1-4ddc-9d18-752d336d7407'}
  track(JSON.stringify({member:0,leader:0,targets:{member:room}}))
  let member=0
  for(const targets of [undefined,null,{}, {leader:room},{member:{kind:'chat',id:room.id}},{member:{kind:'task',id:'new'}}]){
    track(JSON.stringify({member:++member,leader:0,targets}))
  }
  assert.deepEqual(events,Array.from({length:member},()=>['member',undefined]))
})
