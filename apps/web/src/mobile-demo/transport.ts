import type { WorkbenchTransport } from '@vacp/mobile-workbench/transport'
import {
  chatFrames, chatTail, demoWorkers, demoParallelReply, devices, exampleReply, excerpt, initialThreads, people, phaseMs, roomRecent,
  type Actor, type Conversation, type Message, type Playback, type Room, type Session,
} from './data'

const user = { id: 'mobile-demo', email: 'demo@example.test', nickname: '本地体验者', platformRole: 'user' }
const space = { id: 'mobile-demo', name: '本地示例', role: 'member', permissions: [] }
const limits = { enabled: true, maxFiles: 3, maxTotalKiB: 8192 }
const now = () => new Date().toISOString()
const started = now()
const nodes = devices.map(device => ({
  plugin:device.plugin,canContinue:device.online,
  id: device.instance, instanceId: device.instance, hostName: people[device.actor], name: device.platform,
  email: user.email, own: true, online: device.online, scopes: device.online ? [space] : [],
  supportsGroups: true, groups: device.groups.map(name => ({id: name, name,canCreate:device.online})),
}))
const grants = nodes.map(node => ({
  id: node.id, userId: user.id, email: user.email, nickname: user.nickname, plugin: node.plugin, device: node.name,
  pluginVersion: 'demo', status: 'active', createdAt: started, lastSeen: started, canManage: false,
  instances: [{id: node.id, hostName: node.hostName, online: node.online, lastSeen: started, pluginVersion: 'demo'}],
}))

// Put the fixed sample times before today's live messages, even on an early morning visit.
const threads = structuredClone(initialThreads)
const yesterday = new Date()
yesterday.setDate(yesterday.getDate() - 1)
for (const thread of threads) {
  for (const item of [thread, ...thread.messages]) {
    const [hour, minute] = item.time.split(':').map(Number)
    item.time = new Date(yesterday.setHours(hour, minute, 0, 0)).toISOString()
  }
}

const replies = new Map<string, Playback>()
const changes = new EventTarget()
const actorId = (actor: Actor) => actor === 'me' ? user.id : actor

function session(thread: Session) {
  const blank = !thread.messages.length
  return {id: thread.id, title: thread.title, scope: 'default', blank, files: devices.find(d=>d.actor===thread.device)?.plugin==='dsh', modelPicker: false,
    updatedAt: Date.parse(thread.time), ...chatTail(thread), running: replies.has(thread.id),
    preview: blank ? undefined : excerpt(thread), outcome: blank || replies.has(thread.id) ? undefined : 'completed'}
}

function room(thread: Room) {
  const last = thread.messages.at(-1)
  return {id: thread.id, name: thread.title, kind: 'group', createdBy: user.id, updatedAt: thread.time,
    leaderId: thread.leader, replyMode: 'leader', participants: [
      ...thread.members.map(actor => ({id: actorId(actor), name: people[actor], online: true, kind: 'human'})),
      ...demoWorkers(thread.leader),
    ], tail: last && {id: last.id, senderId: actorId(last.actor), sequence: thread.messages.length,
      preview: excerpt(thread), reply: !!last.agentReply, recent: roomRecent(thread)}}
}

function roomMessages(thread: Room) {
  // Team attaches the agent's draft and its completed reply to the same human message.
  return thread.messages.map((message, i, all) => {
    const draft = i === all.length - 1 ? replies.get(thread.id)?.draft : undefined
    return {
      id: message.id, sequence: String(i + 1), senderId: actorId(message.actor), sender: people[message.actor],
      body: message.text, createdAt: message.time, childTasks: [], replyToMessageId: message.replyToMessageId,
      files: message.files?.map((name, index) => ({id: String(index), name})),
      agentName: message.agentReply || draft !== undefined ? people[thread.leader] : null,
      agentStatus: message.agentReply ? 'succeeded' : draft !== undefined ? 'running' : null,
      agentReply: message.agentReply, agentDraft: draft,
    }
  })
}

type Input = { parallel?:{agentId:string;instruction:string}[]; id?: string; group?: string; text?: string; content?: string; files?: {name: string}[]; replyToMessageId?: string }

function send(thread: Conversation, input: Input) {
  if (replies.has(thread.id)) throw Object.assign(Error('请等待本地回复完成。'), {status: 409})
  const text = input.text ?? input.content ?? ''
  const files = input.files?.map(file => file.name) ?? []
  if (!text && !files.length) throw Error('请输入消息或选择附件。')
  if (thread.kind === 'chat' && !thread.messages.length) thread.title = (text || files[0]).slice(0, 22)
  thread.time = now()
  const message: Message = {id: crypto.randomUUID(), actor: 'me', text, files, time: thread.time, replyToMessageId: input.replyToMessageId}
  thread.messages.push(message)
  const answer = thread.kind === 'team' && input.parallel ? demoParallelReply(thread.leader,input.parallel) : exampleReply(text, files, thread.kind)
  const notify = (chunk?: string) => changes.dispatchEvent(new MessageEvent(thread.id, {data: chunk}))
  const live: Playback = {phase: thread.kind === 'chat' ? 'thinking' : 'writing', draft: ''}
  replies.set(thread.id, live)
  notify()
  let end = 0
  function advance() {
    if (live.phase !== 'writing') {
      live.phase = live.phase === 'thinking' ? 'lookup' : 'writing'
      notify()
      setTimeout(advance, live.phase === 'writing' ? 100 : phaseMs)
      return
    }
    end += 4
    if (end < answer.length) {
      live.draft = answer.slice(0, end)
      notify(answer.slice(end - 4, end))
      setTimeout(advance, 100)
      return
    }
    replies.delete(thread.id)
    thread.time = now()
    if (thread.kind === 'team') message.agentReply = answer
    else thread.messages.push({id: crypto.randomUUID(), actor: thread.device, text: answer, time: thread.time})
    notify()
  }
  setTimeout(advance, live.phase === 'thinking' ? phaseMs : 100)
  return {status: 'accepted'}
}

function request(path: string, method = 'GET', input: Input = {}) {
  const [route, query] = path.replace(/^workspaces\/[^/]+\//, '').split('?')
  const params = new URLSearchParams(query)
  const [base, target, id, action] = route.split('/')
  if (method === 'GET') {
    if (route === 'auth/me') return user
    if (route === 'workspaces') return [space]
    if (route === 'agent-plugin-sessions') return grants
    if (route === 'agent-conversations/devices') return nodes
    if (route === 'agent-conversations/pending' || route === 'agent-conversations/team-hosts') return []
    if (target === 'file-relay-settings') return limits
    if (route === 'agent-teams/rooms') return params.has('kind') || params.has('archived') ? [] :
      threads.filter(t => t.kind === 'team').map(room)
    if (route === 'agent-teams/directory') return []
    if (action === 'history') return {messages: [], hasMore: false}
    if (action === 'catalogue') {
      const device = devices.find(item => item.instance === id)
      if (!device?.online) return {available: false, unavailableReason: 'offline', sessions: []}
      const sessions = threads.filter((t): t is Session =>
        t.kind === 'chat' && t.device === device.actor && t.group === params.get('group'))
      return {available: true, createScope: 'default', syncedAt: Date.now(), sessions: sessions.map(session)}
    }
  }
  if (base === 'agent-conversations' && id === 'sessions' && method === 'POST') {
    const device = devices.find(item => item.instance === target)
    if (device?.online && input.group && input.id) {
      const created: Session = {kind: 'chat', id: input.id, title: '新会话', time: now(), messages: [],
        device: device.actor, group: input.group}
      threads.unshift(created)
      return session(created)
    }
  }
  if (action === 'messages') {
    const thread = threads.find(t => t.id === id)
    if (thread && method === 'POST') return send(thread, input)
    if (thread?.kind === 'team' && method === 'GET') return roomMessages(thread)
  }
  throw Error('本地示例暂不支持此操作。')
}

// Never fall back to the Web transport. A successful logout would show the real login form.
const unavailable = async (): Promise<never> => { throw Error('本地示例无需登录。') }
export const demoTransport: WorkbenchTransport = {
  platform: 'web', login: unavailable, logout: unavailable,
  async download() { throw Error('本地示例只保留附件名，无法下载文件。') },
  async api<T>(path: string, method?: string, body?: object) {
    return request(path, method, body) as T
  },
  subscribe(path, receive) {
    const id = path.split('?')[0].split('/').at(-2)
    const thread = threads.find(t => t.id === id)
    if (!thread) return () => {}
    const update = (event?: Event) => {
      if (thread.kind === 'team') return receive('{}')
      const text = event instanceof MessageEvent && event.data
      if (text) return receive(JSON.stringify({type: 'draft', text}))
      for (const frame of chatFrames(thread, replies.get(thread.id))) receive(JSON.stringify(frame))
    }
    changes.addEventListener(thread.id, update)
    update()
    return () => changes.removeEventListener(thread.id, update)
  },
}
