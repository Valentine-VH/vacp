import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mobileBackgroundGraceMs, watch } from '../src/mobile/watch.ts'

function setup(t, grace = mobileBackgroundGraceMs) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  const window = new EventTarget()
  const restore = []
  for (const [key, value] of Object.entries({ document, window, navigator: { onLine: true } })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    restore.push(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key])
  }
  const streams = [], frames = [], attempts = []
  let foregrounds = 0
  const stop = watch({ subscribe(path, frame, lost) {
    const stream = { path, frame, lost, closes: 0 }
    streams.push(stream)
    return () => stream.closes++
  } }, 'chat', text => frames.push(text), attempt => attempts.push(attempt), {
    backgroundGraceMs: grace, onForeground: () => foregrounds++, requestPath: () => 'chat/' + streams.length,
  })
  t.after(() => {
    stop()
    for (const reset of restore) reset()
  })
  function visibility(state) {
    document.visibilityState = state
    document.dispatchEvent(new Event('visibilitychange'))
  }
  return { streams, frames, attempts, stop, visibility, window, foregrounds: () => foregrounds }
}

test('short hides keep receiving on the original stream and each return cancels its deadline', t => {
  const s = setup(t)
  for (let i = 0; i < 2; i++) {
    s.visibility('hidden')
    t.mock.timers.tick(mobileBackgroundGraceMs - 1)
    s.streams[0].frame(String(i))
    s.visibility('visible')
  }
  t.mock.timers.tick(mobileBackgroundGraceMs)
  assert.deepEqual(s.frames, ['0', '1'])
  assert.equal(s.foregrounds(), 2)
  assert.deepEqual(s.attempts, [])
  assert.equal(s.streams.length, 1)
  assert.equal(s.streams[0].closes, 0)
})

test('continuous background closes once at ten minutes and restores a fresh snapshot on return', t => {
  const s = setup(t)
  s.visibility('hidden')
  t.mock.timers.tick(mobileBackgroundGraceMs - 1)
  s.visibility('hidden')
  assert.equal(s.streams[0].closes, 0)
  t.mock.timers.tick(1)
  assert.equal(s.streams[0].closes, 1)
  s.streams[0].lost()
  s.window.dispatchEvent(new Event('online'))
  t.mock.timers.tick(5000)
  assert.equal(s.streams.length, 1)
  s.visibility('visible')
  s.streams[0].frame('stale')
  s.streams[1].frame('snapshot')
  assert.deepEqual(s.frames, ['snapshot'])
  assert.deepEqual(s.streams.map(s => s.path), ['chat/0', 'chat/1'])
  assert.equal(s.streams[0].closes, 1)
})

test('waking after a frozen timer still observes the deadline', t => {
  const s = setup(t)
  s.visibility('hidden')
  t.mock.timers.setTime(Date.now() + mobileBackgroundGraceMs + 1)
  s.visibility('visible')
  t.mock.timers.tick(10)
  assert.equal(s.streams.length, 2)
  assert.equal(s.streams[0].closes, 1)
  assert.equal(s.streams[1].closes, 0)
})

test('real failures recover during grace and unmount cancels every pending restart', t => {
  const s = setup(t)
  s.visibility('hidden')
  s.streams[0].lost()
  t.mock.timers.tick(1000)
  s.streams[1].frame('online')
  s.visibility('visible')
  assert.equal(s.streams.length, 2)
  assert.deepEqual(s.attempts, [1])
  s.visibility('hidden')
  s.streams[1].lost()
  s.window.dispatchEvent(new Event('online'))
  s.stop()
  t.mock.timers.tick(mobileBackgroundGraceMs)
  s.visibility('visible')
  assert.equal(s.streams.length, 2)
  assert.equal(s.streams[1].closes, 1)
})

test('desktop disconnects on hide and opens again on return', t => {
  const s = setup(t, 0)
  s.visibility('hidden')
  assert.equal(s.streams[0].closes, 1)
  s.visibility('visible')
  assert.equal(s.streams.length, 2)
})
