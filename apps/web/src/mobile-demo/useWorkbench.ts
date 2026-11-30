import { useEffect, useRef, useState } from 'react'
import { devices, exampleReply, initialThreads, type Conversation, type Device, type Message, type Route, type Session } from './data'

function clockTime() {
  return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date())
}

function promote(threads: Conversation[], id: string, change: (thread: Conversation) => Conversation) {
  const thread = threads.find(item => item.id === id)
  return thread ? [change(thread), ...threads.filter(item => item.id !== id)] : threads
}

type Draft = { text: string; files: { name: string; size: number }[]; error?: string }
const emptyDraft: Draft = { text: '', files: [] }

export function useWorkbench() {
  const [route, navigate] = useState<Route>({ page: 'chat' })
  const [device, setDevice] = useState(devices[0])
  const [group, setGroup] = useState(device.groups[0])
  const [threads, setThreads] = useState(initialThreads)
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [pending, setPending] = useState<string[]>([])
  const timers = useRef(new Map<string, number>())
  useEffect(() => {
    const running = timers.current
    return () => { running.forEach(timer => window.clearInterval(timer)); running.clear() }
  }, [])

  const thread = threads.find(item => item.id === route.id && item.kind === route.page)
  const sessions = threads.filter((item): item is Session =>
    item.kind === 'chat' && item.device === device.actor && item.group === group)
  const draft = thread && drafts[thread.id] || emptyDraft

  function selectDevice(next: Device) {
    if (!next.online) return
    setDevice(next)
    setGroup(next.groups[0])
    navigate({ page: 'chat' })
  }

  function createSession() {
    const session: Session = { kind: 'chat', id: crypto.randomUUID(), title: '新会话',
      device: device.actor, group, time: clockTime(), messages: [] }
    setThreads(items => [session, ...items])
    navigate({ page: 'chat', id: session.id })
  }

  function editDraft(change: (current: Draft) => Draft) {
    if (thread) setDrafts(items => ({ ...items, [thread.id]: change(items[thread.id] || emptyDraft) }))
  }

  function attach(files: File[]) {
    if (!files.length) return
    editDraft(current => {
      const next = [...current.files, ...files.map(({ name, size }) => ({ name, size }))]
      if (next.length > 3 || next.reduce((total, file) => total + file.size, 0) > 8 * 1024 * 1024)
        return { ...current, error: '每条消息最多 3 个附件，合计不超过 8 MiB。' }
      return { ...current, files: next, error: undefined }
    })
  }

  function send() {
    const text = draft.text.trim()
    const files = draft.files.map(file => file.name)
    if (!thread || (!text && !files.length) || timers.current.has(thread.id)) return
    const id = thread.id
    const time = clockTime()
    const userMessage: Message = { id: crypto.randomUUID(), actor: 'me', text, files, time }
    const reply: Message = { id: crypto.randomUUID(), actor: thread.kind === 'chat' ? thread.device :
      thread.members.find(actor => actor === 'field' || actor === 'dsh') ?? 'dsh', text: '', time }
    setThreads(items => promote(items, id, item => ({
      ...item, time, title: item.title === '新会话' && !item.messages.length ? (text || files[0]).slice(0, 22) : item.title,
      messages: [...item.messages, userMessage, reply],
    })))
    setDrafts(items => ({ ...items, [id]: emptyDraft }))
    setPending(items => [...items, id])
    const answer = exampleReply(text, files, thread.kind)
    let end = 0
    const timer = window.setInterval(() => {
      end += 4
      const partial = answer.slice(0, end)
      setThreads(items => items.map(item => item.id !== id ? item : {
        ...item, messages: item.messages.map(message => message.id === reply.id ? { ...message, text: partial } : message),
      }))
      if (end >= answer.length) {
        window.clearInterval(timer)
        timers.current.delete(id)
        setPending(items => items.filter(value => value !== id))
      }
    }, 85)
    timers.current.set(id, timer)
  }

  return { route, navigate, device, selectDevice, group, setGroup, threads, sessions, thread,
    createSession, draft, editDraft, attach, send, replying: !!thread && pending.includes(thread.id) }
}

export type Workbench = ReturnType<typeof useWorkbench>
