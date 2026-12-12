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
