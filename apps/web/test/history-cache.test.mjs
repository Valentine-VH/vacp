import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { dropHistoryCache, historyWindow, readHistoryCache, readHistoryPage, writeHistoryCache } from '../src/components/chat/history-cache.ts'

const channel = 'dsh-conversations/device/session'
const key = 'vacp:chat-history:user'
const messagesThrough = count => Array.from({ length: count }, (_, index) => ({ seq: (index + 1) * 2 }))
const storage = new Map()
Object.defineProperty(globalThis, 'localStorage', {
  value: { getItem: name => storage.get(name) ?? null, setItem: (name, value) => storage.set(name, value), removeItem:name=>storage.delete(name) },
  configurable: true,
})
beforeEach(() => storage.clear())

test('twelve cached rounds with multiple replies reopen as 5 + 5 + 2 across storage shards',()=>{
  const rows=Array.from({length:84},(_,i)=>({seq:i+1,role:i%7?'assistant':'user'}))
  writeHistoryCache('user',channel,rows,false)
  const head=readHistoryCache('user',channel)
  assert.deepEqual(head.messages,rows.slice(49))
  const pending=[]
  for(const page of [rows.slice(14,49),rows.slice(0,14)]) {
    while(head.pages.length && !historyWindow(pending).full)
      pending.unshift(...readHistoryPage('user',channel,head.pages.pop()))
    assert.deepEqual(pending.splice(historyWindow(pending).start),page)
  }
  assert.equal(pending.length,0)
  assert.deepEqual(historyWindow(rows,71),{start:70,rounds:2,full:false})
})

test('storage pressure replaces stale clipped text with a whole recent message and reopens paging',()=>{
  const latest={seq:33,text:'鲸'.repeat(100000)+'🐳'}
  writeHistoryCache('user',channel,[{...latest,text:latest.text.slice(0,48000)}],false)
  const set=localStorage.setItem
  localStorage.setItem=(name,value)=>{
    if (value.length>110000) throw new DOMException('full','QuotaExceededError')
    set(name,value)
  }
  try {
    writeHistoryCache('user',channel,[{seq:20,text:'x'.repeat(80000)},latest],false,0)
    const restored=readHistoryCache('user',channel)
    assert.ok(restored.messages.length===1 && restored.messages[0].text===latest.text)
    assert.equal(restored.hasMore,true)
    assert.equal(restored.before,33)
  } finally {localStorage.setItem=set}
})

test('trimming a fully loaded history reopens paging from the first retained message', () => {
  writeHistoryCache('user', channel, messagesThrough(320), false, 0)

  const restored = readHistoryCache('user', channel)
  assert.equal(restored.messages.length, 24)
  assert.equal(restored.pages.reduce((sum,page)=>sum+page.count,restored.messages.length),300)
  assert.equal(restored.hasMore, true)
  assert.equal(restored.before, 42)
  assert.equal(messagesThrough(320).filter(message => message.seq < restored.before).length, 20)
})

test('legacy capped history discards the stale cursor and restores paging', () => {
  storage.set(key, JSON.stringify({
    [channel]: { savedAt: 1, messages: messagesThrough(320).slice(-300), before: 0, hasMore: false },
  }))
  const restored = readHistoryCache('user', channel)
  assert.equal(restored.before, restored.pages[0].first)
  assert.equal(restored.hasMore, true)
})

test('opening a conversation reads its head only and paging reads one older shard',()=>{
  const messages=messagesThrough(72)
  const gaps=[{after:96,before:110}]
  writeHistoryCache('user',channel,messages,true,2,[],gaps)
  const reads=[]
  const get=localStorage.getItem
  localStorage.getItem=name=>{reads.push(name);return get(name)}
  try {
    const head=readHistoryCache('user',channel)
    assert.deepEqual(head.messages,messages.slice(-24))
    assert.deepEqual(head.gaps,gaps)
    assert.equal(reads.length,1)
    const previous=readHistoryPage('user',channel,head.pages.at(-1))
    assert.deepEqual(previous,messages.slice(24,48))
    assert.equal(reads.length,2)
  } finally {localStorage.getItem=get}
})

test('migrating the original web cache keeps other sessions and respects an empty snapshot',()=>{
  const entry={messages:[{seq:9}],hasMore:false}
  storage.set(key,JSON.stringify({[channel]:entry,other:entry}))
  const scoped=JSON.stringify(['https://server',channel])
  assert.deepEqual(readHistoryCache('user',scoped,channel).messages,entry.messages)
  assert.deepEqual(JSON.parse(storage.get(key)),{other:entry})
  dropHistoryCache('user',scoped,channel)
  assert.equal(readHistoryCache('user',scoped,channel),undefined)
})

test('short histories round trip without changing an opaque server cursor', () => {
  const messages = [{ seq: 25, text: 'short reply' }]
  writeHistoryCache('user', channel, messages, true, 12)
  const restored = readHistoryCache('user', channel)
  assert.deepEqual(restored.messages, messages)
  assert.equal(restored.before, 12)
  assert.equal(restored.hasMore, true)
})
