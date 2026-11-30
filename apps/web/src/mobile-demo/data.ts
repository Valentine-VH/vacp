export type Page = 'chat' | 'team' | 'agent'
export type Route = { page: Page; id?: string }
export type Actor = 'me' | 'lin' | 'dsh' | 'field' | 'build'

export const people: Record<Actor, { name: string; initials: string }> = {
  me: { name: '我', initials: '我' },
  lin: { name: '林澄', initials: '林' },
  dsh: { name: '测试工作站', initials: 'DS' },
  field: { name: '联调笔记本', initials: 'LT' },
  build: { name: '构建设备', initials: 'CI' },
}

export type Device = {
  actor: Actor
  instance: string
  platform: string
  online: boolean
  groups: string[]
}

export const devices: Device[] = [
  { actor: 'dsh', instance: '63a4c011', platform: 'Windows', online: true, groups: ['默认工作区', '未分组'] },
  { actor: 'field', instance: 'c7b07ad2', platform: 'macOS', online: true, groups: ['移动实验室', '未分组'] },
  { actor: 'build', instance: 'a5e2819f', platform: 'Linux', online: false, groups: ['默认工作区'] },
]

export type Message = { id: string; actor: Actor; time: string; text: string; files?: string[] }
type Thread = { id: string; title: string; time: string; messages: Message[] }
export type Session = Thread & { kind: 'chat'; device: Actor; group: string }
export type Room = Thread & { kind: 'team'; members: Actor[] }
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
    kind: 'team', id: 'mobile-team', title: '移动端联调', members: ['me', 'lin', 'dsh'], time: '10:38',
    messages: [
      { id: 't1', actor: 'lin', time: '10:35', text: '体验时留意会话切换，我来核对联调清单。' },
      { id: 't2', actor: 'dsh', time: '10:38', text: '收到，已整理登录、附件和断线恢复三个验证点。' },
    ],
  },
  {
    kind: 'team', id: 'device-team', title: '设备验收', members: ['me', 'lin', 'field'], time: '09:50',
    messages: [{ id: 't3', actor: 'lin', time: '09:50', text: '真机记录都放在这个房间里。' }],
  },
]

export function excerpt(thread: Conversation) {
  const last = thread.messages[thread.messages.length - 1]
  return last?.text || last?.files?.join('、') || '还没有消息'
}

export function exampleReply(text: string, files: string[], kind: Conversation['kind']) {
  if (files.length) return '已在本地演示中显示附件名。可以继续发消息，检查附件与正文的排版。'
  if (/重连|弱网/.test(text)) return '可以先发一条消息，切换网络，再核对会话里是否只保留了一份回复。'
  if (/附件|文件/.test(text)) return '点击输入框旁的回形针选择文件，即可预览附件在消息里的显示效果。'
  if (kind === 'team') return '收到。这条记录留在本房间，大家可以继续补充移动端的联调结果。'
  return '收到。下一步可以切到 Team 查看同事的联调记录，或在 Agent 里打开另一台设备的会话。'
}
