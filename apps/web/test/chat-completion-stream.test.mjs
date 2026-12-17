import assert from 'node:assert/strict'
import test from 'node:test'
import { createChatCompletionStream } from '../src/mobile/chat-completion-stream.ts'

function fixture() {
  const subscriptions = new Map()
  let notifications = 0
  const stream = createChatCompletionStream((path, receive, lost) => {
    assert.equal(subscriptions.has(path), false)
    subscriptions.set(path, { receive, lost })
    return () => subscriptions.delete(path)
  }, () => notifications++)
  return { stream, subscriptions, count: () => notifications,
    open: path => stream.listen(path, () => {}, () => {}),
    send: (path, frame) => subscriptions.get(path).receive(JSON.stringify(frame)) }
}

test('only a live successful turn sends one Chat notification', () => {
  const { open, send, count, subscriptions } = fixture()
  const leave = open('chat')
  const done = { type: 'state', result: 'completed' }
  send('chat', { ...done, type: 'snapshot' })
  send('chat', { type: 'activity' })
  send('chat', { type: 'state', result: 'error' })
  assert.equal(count(), 0)
  send('chat', { type: 'snapshot', running: true })
  send('chat', done)
  send('chat', done)
  assert.equal(count(), 1)
  leave()
  assert.equal(subscriptions.size, 0)
})

test('an exhausted subscription is released on leaving even if the last turn was running', () => {
  const { open, send, subscriptions, count } = fixture()
  const leave = open('chat')
  send('chat', { type: 'activity' })
  subscriptions.get('chat').lost(4)
  leave()
  assert.equal(subscriptions.size, 0)
  assert.equal(count(), 0)
})

test('navigating away keeps only unfinished streams and reconnect settles once', () => {
  const { open, send, count, subscriptions, stream } = fixture()
  const leave = open('first')
  send('first', { type: 'activity' })
  leave()
  open('second')()
  assert.deepEqual([...subscriptions.keys()], ['first'])
  open('first')
  send('first', { type: 'snapshot', result: 'completed' })
  send('first', { type: 'state', result: 'completed' })
  assert.equal(count(), 1)
  const leaveOther = open('other')
  send('other', { type: 'activity' })
  leaveOther()
  send('other', { type: 'state', result: 'completed' })
  assert.equal(count(), 2)
  assert.deepEqual([...subscriptions.keys()], ['first'])
  stream.close()
  assert.equal(subscriptions.size, 0)
})

test('the detached turn keeps its original route and releases its one stream on a successful reconnect',()=>{
  const alerts=[],received=[],listeners=new Map()
  const stream=createChatCompletionStream((path,receive,lost,request)=>{
    listeners.set(path,{receive,lost,request})
    return ()=>listeners.delete(path)
  },target=>alerts.push(target))
  const target={kind:'chat',id:'session-a',deviceId:'a',group:'main',view:'mine'}
  const expected={...target}
  const leave=stream.listen('a',value=>received.push(value),()=>{},()=>'/a?known=cache',target)
  const first=listeners.get('a')
  assert.equal(first.request(),'/a?known=cache')
  first.receive('{"type":"snapshot","running":true}')
  leave()
  target.id='session-b'
  stream.listen('b',()=>{},()=>{},undefined,target)
  first.lost(-1)
  first.lost(2)
  first.receive('{"type":"snapshot","running":false,"result":"completed"}')
  first.receive('{"type":"state","result":"completed"}')
  assert.deepEqual(alerts,[expected])
  assert.deepEqual(received,['{"type":"snapshot","running":true}'])
  assert.deepEqual([...listeners.keys()],['b'])
  stream.close()
})

test('malformed or stale frames cannot complete a different session or reach a retired listener',()=>{
  const alerts=[],listeners=[],lost=[]
  const complete='{"type":"state","result":"completed"}'
  const stream=createChatCompletionStream((path,receive,disconnected)=>{
    listeners.push({receive,disconnected})
    return ()=>{receive(complete);disconnected(4)}
  },target=>alerts.push(target))
  const target={kind:'chat',id:'session-a',deviceId:'a',group:'main',view:'mine'}
  const open=destination=>stream.listen('a',()=>{},attempt=>lost.push(attempt),undefined,destination)
  const leave=open(target)
  listeners[0].receive('{"type":"activity"}')
  leave()
  const next={...target,group:'shared',view:'space'}
  open(next)
  listeners[0].receive(complete)
  listeners[0].disconnected(4)
  for (const invalid of ['null','bad','[]','{"type":"snapshot","running":"false"}','{"type":"state"}']){
    listeners[1].receive(invalid)
  }
  assert.deepEqual(alerts,[])
  listeners[1].receive(complete)
  listeners[1].receive('{"type":"activity"}')
  stream.close()
  assert.deepEqual(lost,[])
  assert.deepEqual(alerts,[next])
})

test('joining a shared stream skips historical completions but not the next live one',()=>{
  const {open,send,count}=fixture()
  open('chat')
  send('chat',{type:'snapshot',running:true})
  send('chat',{type:'state',result:'completed',replay:true})
  assert.equal(count(),0)
  send('chat',{type:'activity'})
  send('chat',{type:'state',result:'completed'})
  assert.equal(count(),1)
})
