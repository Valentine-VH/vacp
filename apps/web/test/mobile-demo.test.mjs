import assert from 'node:assert/strict'
import test from 'node:test'
import { chatFrames, chatTail, exampleReply, initialThreads, roomRecent } from '../src/mobile-demo/data.ts'
import { dshProgress, groupDshRounds } from '../src/dsh-chat-rounds.ts'
import { unreadChat, unreadRoom } from '../src/mobile/conversation-index.ts'

test('demo tool playback survives reopening and only the completed reply becomes unread', () => {
  const thread = structuredClone(initialThreads.find(t => t.id === 'mobile'))
  const now = Date.now()
  thread.messages.forEach((m, i) => { m.time = new Date(now - (2 - i) * 5000).toISOString() })
  thread.messages.push({id: 'q', actor: 'me', text: '文件', time: new Date(now).toISOString()})
  const seen = {seq: chatTail(thread).lastSeq}
  for (const phase of ['thinking', 'lookup', 'writing']) {
    const draft = phase === 'writing' ? '点输入框' : ''
    const [snapshot, {trace}, summary] = chatFrames(thread, {phase, draft})
    assert.equal(snapshot.messages.at(-1).seq, seen.seq)
    assert.equal(snapshot.thinking, phase === 'thinking')
    assert.equal(snapshot.draft, draft)
    assert.match(summary.reasoning, /本地演示/)
    const round = groupDshRounds(snapshot.messages, trace, snapshot.running).at(-1)
    assert.equal(round.active, true)
    const steps = dshProgress(round.replies, trace.filter(row => row.seq > round.after), true)
    assert.deepEqual(steps.map(item => item.status), {thinking: [], lookup: ['loading'], writing: ['success']}[phase])
    assert.equal(unreadChat(chatTail(thread), seen), 0)
  }
  thread.messages.push({id: 'a', actor: 'dsh', text: exampleReply('文件', [], 'chat'), time: new Date(now + 3000).toISOString()})
  const [snapshot, {trace}] = chatFrames(thread)
  const rounds = groupDshRounds(snapshot.messages, trace, snapshot.running)
  assert.equal(rounds.length, 2)
  assert.match(rounds.at(-1).answer.reasoning, /本地演示/)
  assert.match(rounds.at(-1).answer.text, /「＋」/)
  assert.equal(chatTail(thread).lastSeq, rounds.at(-1).answer.seq)
  assert.equal(unreadChat(chatTail(thread), seen), 1)
  assert.equal(unreadChat(chatTail(thread), {seq: rounds.at(-1).answer.seq}), 0)
})

test('demo Team metadata covers eight messages and counts a late answer at the original position', () => {
  const thread = {messages: Array.from({length: 10}, () => ({actor: 'me', text: 'local sample'}))}
  const tail = () => ({sequence: 10, recent: roomRecent(thread)})
  const mark = {seq: 10, reply: false}
  assert.equal(tail().recent.length, 8)
  assert.deepEqual(tail().recent[0], {sequence: 10, mine: true, reply: false})
  assert.equal(unreadRoom(tail(), mark, 'me'), 0)
  thread.messages.at(-1).agentReply = 'done'
  assert.equal(unreadRoom(tail(), mark, 'me'), 1)
})

test('Team demo offers two workers on one device and shows each assignment', async () => {
  const {demoWorkers,demoParallelReply}=await import('../src/mobile-demo/data.ts')
  const workers=demoWorkers('dsh')
  assert.equal(new Set(workers.map(a=>a.id)).size,2)
  assert.ok(workers.every(a=>a.canParallel && a.nodeId==='dsh'))
  const result=demoParallelReply('dsh',workers.map((a,i)=>({agentId:a.id,instruction:'任务'+i})))
  assert.match(result,/测试工作站 · 任务0\n测试助手 · 任务1/)
})
