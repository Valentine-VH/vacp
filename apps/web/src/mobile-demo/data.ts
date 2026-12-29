import type { TraceEntry } from '../DshTrajectory'

export const people = { me: '我', lin: '林澄', dsh: '测试工作站', field: '联调笔记本', build: '构建设备' }
export type Actor = keyof typeof people
type Agent = Exclude<Actor, 'me' | 'lin'>

type Device = {
  actor: Agent
  plugin: 'dsh'|'va-harness'
  instance: string
  platform: string
  online: boolean
  groups: string[]
}

export const devices: Device[] = [
  { actor: 'dsh', plugin:'dsh', instance: '63a4c011', platform: 'Windows', online: true, groups: ['默认工作区', '未分组'] },
  { actor: 'field', plugin:'va-harness', instance: 'c7b07ad2', platform: 'macOS', online: true, groups: ['移动实验室', '未分组'] },
  { actor: 'build', plugin:'dsh', instance: 'a5e2819f', platform: 'Linux', online: false, groups: ['默认工作区'] },
]

export type Message = {
  id: string; actor: Actor; time: string; text: string; files?: string[]
  agentReply?: string; replyToMessageId?: string
}
type Thread = { id: string; title: string; time: string; messages: Message[] }
export type Session = Thread & { kind: 'chat'; device: Agent; group: string }
export type Room = Thread & { kind: 'team'; members: Actor[]; leader: Agent }
export type Conversation = Session | Room

export const initialThreads: Conversation[] = [
  {
    kind: 'chat', id: 'mobile', title: '移动端联调记录', device: 'dsh', group: '默认工作区', time: '10:42',
    messages: [
      { id: 'm1', actor: 'me', time: '10:40', text: '帮我整理一下移动端的联调结果。' },
      { id: 'm2', actor: 'dsh', time: '10:42', text: '登录、流式回复和附件收发已验证。下一步测试弱网重连。' },
    ],
  },
  {
    kind: 'chat', id: 'reconnect', title: '弱网重连验证', device: 'dsh', group: '默认工作区', time: '09:36',
    messages: [{ id: 'n1', actor: 'dsh', time: '09:36', text: '恢复连接后，从上次确认的消息继续。' }],
  },
  {
    kind: 'chat', id: 'files', title: '附件联调清单', device: 'dsh', group: '默认工作区', time: '09:10',
    messages: [{ id: 'f1', actor: 'dsh', time: '09:10', text: '还需要复测大文件和重复上传。', files: ['附件清单.md'] }],
  },
  {
    kind: 'chat', id: 'inbox', title: '临时笔记', device: 'dsh', group: '未分组', time: '08:55',
    messages: [{ id: 'i1', actor: 'me', time: '08:55', text: '这里放临时讨论。' }],
  },
  {
    kind: 'chat', id: 'field-test', title: '真机测试记录', device: 'field', group: '移动实验室', time: '10:18',
    messages: [{ id: 'p1', actor: 'field', time: '10:18', text: '已记录小屏手机的键盘及返回手势表现。' }],
  },
  {
    kind: 'team', id: 'mobile-team', title: '移动端联调', members: ['me', 'lin'], leader: 'dsh', time: '10:38',
    messages: [
      { id: 't1', actor: 'lin', time: '10:35', text: '体验时留意会话切换，我来核对联调清单。',
        agentReply: '收到，已整理登录、附件和断线恢复三个验证点。' },
    ],
  },
  {
    kind: 'team', id: 'device-team', title: '设备验收', members: ['me', 'lin'], leader: 'field', time: '09:50',
    messages: [{ id: 't3', actor: 'lin', time: '09:50', text: '真机记录都放在这个房间里。' }],
  },
]

export function excerpt(thread: Conversation) {
  const last = thread.messages[thread.messages.length - 1]
  return last?.agentReply || last?.text || last?.files?.join('、') || '还没有消息'
}

export function exampleReply(text: string, files: string[], kind: Conversation['kind']) {
  if (files.length) return '已在本地演示中显示附件名。可以继续发消息，检查附件与正文的排版。'
  if (/重连|弱网/.test(text)) return '本地演示无需联网。发出消息后先返回会话列表，稍后再打开，就能看到完整回复。'
  if (/附件|文件/.test(text)) return '点输入框旁的「＋」，选择「相册」或「文件」。发送前可以预览图片或移除附件。'
  if (kind === 'team') return '收到。这条记录留在本房间，大家可以继续补充移动端的联调结果。'
  return '收到。可以到「团队」查看同事的联调记录，也可以在「设备」中打开另一台设备的会话。'
}

export type Playback = { phase: 'thinking' | 'lookup' | 'writing'; draft: string }
export const phaseMs = 700
const summary = '本地演示 · 按消息内容和附件数量匹配页面内置的示例回复。'

// Reserve the two positions between a prompt and a reply for the sample tool.
// The catalogue and the transcript must use the same stable message numbers.
const chatSeq = (index: number) => 3 * index + 1
export function chatTail(thread: Session) {
  const replySeqs = thread.messages.flatMap((m, i) => m.actor === 'me' ? [] : [chatSeq(i)])
  return {lastSeq: thread.messages.length ? chatSeq(thread.messages.length - 1) : 0, replySeqs: replySeqs.slice(-8)}
}

export function roomRecent(thread: Room) {
  return thread.messages.slice(-8).reverse().map((m, i) => ({
    sequence: thread.messages.length - i, mine: m.actor === 'me', reply: !!m.agentReply,
  }))
}

export function chatFrames(thread: Session, live?: Playback) {
  const trace: TraceEntry[] = []
  const messages = thread.messages.map((message, i, all) => {
    const seq = chatSeq(i), time = Date.parse(message.time), own = message.actor === 'me'
    trace.push({seq, time, type: own ? 'user/message' : 'assistant/message'})
    const next = all[i + 1]
    const phase = next ? (next.actor === 'me' ? undefined : 'writing') : live?.phase
    if (own && (phase === 'lookup' || phase === 'writing')) {
      trace.push({seq: seq + 1, time: time + phaseMs, type: 'tool/call', callId: message.id,
        name: '匹配示例回复', detail: '仅查询页面内置的提示语'})
      if (phase === 'writing') trace.push({seq: seq + 2, time: time + 2 * phaseMs, type: 'tool/result',
        callId: message.id, result: 'success'})
    }
    return {seq, role: own ? 'user' : 'assistant', text: message.text,
      reasoning: !own && all[i - 1]?.actor === 'me' ? summary : undefined,
      author: {name: people[message.actor], own}, files: message.files?.map(name => ({name}))}
  })
  const thinking = live?.phase === 'thinking'
  return [
    {type: 'snapshot', running: !!live, thinking, draft: live?.draft ?? '', messages},
    {type: 'telemetry', stats: {}, trace: trace.slice(-80)},
    ...(live ? [{type: 'draft', thinking, reasoning: summary}] : []),
  ]
}

export function demoWorkers(leader:Room['leader']) {
  return [leader,leader+'-peer'].map((id,index)=>({
    id,name:index?'测试助手':people[leader],nodeId:leader,online:true,kind:'agent',runtime:'dsh',canParallel:true,canInvoke:true,
  }))
}

export function demoParallelReply(leader:Room['leader'],plan:{agentId:string;instruction:string}[]) {
  const workers=demoWorkers(leader)
  return ['本地演示 · 独立工作树分工',...plan.map(item=>
    workers.find(worker=>worker.id===item.agentId)?.name+' · '+item.instruction)].join('\n')
}
