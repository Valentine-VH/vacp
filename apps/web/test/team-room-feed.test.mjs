import assert from 'node:assert/strict'
import test from 'node:test'
import { createTeamRoomFeed } from '../src/mobile/team-room-feed.ts'

function fixture(t, read) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 })
  const observers = new Map()
  const requests = []
  const feed = createTeamRoomFeed(path => {
    requests.push(path)
    return read(path)
  }, (path, changed, lost) => {
    assert.ok(!observers.has(path))
    observers.set(path, { changed, lost })
    changed()
    return () => observers.delete(path)
  }, () => true)
  async function tick(ms) {
    t.mock.timers.tick(ms)
    await Promise.resolve()
  }
  return { feed, observers, requests, tick }
}

test('two views of one room share a stream, baseline and reconciliation', async t => {
  const { feed, observers, requests, tick } = fixture(t, async () => [])
  let snapshots = 0
  const view = feed.listen('room', { messages() { snapshots++ } })
  const notification = feed.listen('room', { messages() { snapshots++ } })
  await tick(0)
  assert.equal(snapshots, 2)
  assert.equal(requests.length, 1)
  await tick(119_999)
  assert.equal(requests.length, 1)
  await tick(1)
  assert.equal(requests.length, 2)
  view()
  assert.equal(observers.size, 1)
  notification()
  assert.equal(observers.size, 0)
  await tick(240_000)
  assert.equal(requests.length, 2)
})

test('signals during a slow read produce one trailing read, including the completed child task', async t => {
  const wait = []
  const { feed, observers, requests, tick } = fixture(t, () => new Promise(resolve => wait.push(resolve)))
  const snapshots = []
  const stop = feed.listen('room', { messages: items => snapshots.push(items) })
  await tick(0)
  for (let i = 0; i < 30; i++) observers.get('room/updates').changed()
  wait.shift()([{ childTasks: [{ status: 'running' }] }])
  await tick(499)
  assert.equal(requests.length, 1)
  await tick(1)
  wait.shift()([{ childTasks: [{ status: 'succeeded' }] }])
  await tick(0)
  assert.equal(snapshots.at(-1)[0].childTasks[0].status, 'succeeded')
  assert.equal(requests.length, 2)
  stop()
})

test('reconcile pending tasks even with no signal, and discard the previous room response after leaving', async t => {
  let finish
  const { feed, requests, tick } = fixture(t, path => path === 'a/messages'
    ? new Promise(resolve => {finish = resolve})
    : Promise.resolve([{agentStatus: 'running', childTasks: []}]))
  const visible = []
  const leave = feed.listen('a', { messages() { visible.push('a') } })
  await tick(0)
  leave()
  const stop = feed.listen('b', { messages() { visible.push('b') } })
  finish([])
  await tick(0)
  await tick(15_000)
  assert.deepEqual(visible, ['b','b'])
  assert.deepEqual(requests, ['a/messages','b/messages','b/messages'])
  stop()
})

test('a closed stream rechecks access, forgets the snapshot after denial and supports manual reconnect', async t => {
  let allowed = true
  const error = Object.assign(new Error('Forbidden'), {status:403})
  const { feed, observers, requests, tick } = fixture(t, async () => {
    if (!allowed) throw error
    return []
  })
  const errors = []
  const saved = []
  const stop = feed.listen('room', { messages() {}, error: e => errors.push(e.status) })
  await tick(0)
  allowed = false
  observers.get('room/updates').lost(4)
  await tick(500)
  await tick(120_000)
  assert.equal(requests.length, 2)
  assert.deepEqual(errors,[403])
  const leave = feed.listen('room', { messages: items => saved.push(items) })
  assert.deepEqual(saved, [])
  allowed = true
  feed.reconnect('room')
  await tick(0)
  assert.deepEqual(saved,[[]])
  leave();stop()
})

test('manual Team reconnect clears the retry button before any new frame arrives', () => {
  let disconnect
  const feed = createTeamRoomFeed(async () => [], (_path, _receive, lost) => {
    disconnect = lost
    return () => {}
  }, () => false)
  const attempts = []
  const stop = feed.listen('room', { messages() {}, connection: value => attempts.push(value) })
  disconnect(4)
  feed.reconnect('room')
  assert.deepEqual(attempts, [0, 4, 0])
  stop()
})
