import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { readHistoryCache, writeHistoryCache } from '../src/components/chat/history-cache.ts'

const channel = 'dsh-conversations/device/session'
const key = 'vacp:chat-history:user'
const messagesThrough = count => Array.from({ length: count }, (_, index) => ({ seq: (index + 1) * 2 }))
const storage = new Map()
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: name => storage.get(name) ?? null, setItem: (name, value) => storage.set(name, value) },
  configurable: true,
})
beforeEach(() => storage.clear())

test('trimming a fully loaded history reopens paging from the first retained message', () => {
  writeHistoryCache('user', channel, messagesThrough(320), false, 0)

  const restored = readHistoryCache('user', channel)
  assert.equal(restored.messages.length, 300)
  assert.equal(restored.hasMore, true)
  assert.equal(restored.before, 42)
  assert.equal(messagesThrough(320).filter(message => message.seq < restored.before).length, 20)
})

test('legacy capped history discards the stale cursor and restores paging', () => {
  storage.set(key, JSON.stringify({
    [channel]: { savedAt: 1, messages: messagesThrough(320).slice(-300), before: 0, hasMore: false },
  }))
  const restored = readHistoryCache('user', channel)
  assert.equal(restored.before, restored.messages[0].seq)
  assert.equal(restored.hasMore, true)
})

test('short histories round trip without changing an opaque server cursor', () => {
  const messages = [{ seq: 25, text: 'short reply' }]
  writeHistoryCache('user', channel, messages, true, 12)
  const restored = readHistoryCache('user', channel)
  assert.deepEqual(restored.messages, messages)
  assert.equal(restored.before, 12)
  assert.equal(restored.hasMore, true)
})
