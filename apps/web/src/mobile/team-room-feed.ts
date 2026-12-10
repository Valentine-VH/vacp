import type { TeamFile } from '../components/chat/TeamDeliverables'

export type TeamProcess = {kind:'progress'|'tool'|'thinking';text:string}[]

export type TeamChildTask = {
  id: string; agentName: string; status: string; result: string | null; draft?: string | null; process?: TeamProcess | null
  input?: string; waitReason?: 'host_busy' | null; requestedRoleName?: string | null
}

export type TeamMessage = {
  id: string; sender: string; senderId: string; body: string; createdAt: string; replyToMessageId: string | null
  targetAgentId: string | null; agentName: string | null; agentStatus: string | null; agentReply: string | null
  agentRuntime?: 'mock' | 'dsh'; agentDraft?: string | null; taskId?: string; files?: TeamFile[]
  agentProcess?: TeamProcess | null; agentWaitReason?: 'host_busy' | null
  childTasks: TeamChildTask[]
}

type Listener = {
  messages: (items: TeamMessage[]) => void
  error?: (error: unknown) => void
  connection?: (attempt: number) => void
}
type Observe = (path: string, changed: () => void, lost: (attempt: number) => void) => () => void
const pending = new Set(['queued', 'running', 'waiting', 'offline'])

// Both the Team pane and native completion notifications consume the same room snapshot.
export function createTeamRoomFeed(read: (path: string) => Promise<TeamMessage[]>, observe: Observe, canRead: () => boolean) {
  const rooms = new Map<string, ReturnType<typeof open>>()

  function open(path: string) {
    const listeners = new Set<Listener>()
    let snapshot: TeamMessage[] | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let due = Infinity
    let lastRead = -Infinity
    let reading = false
    let dirty = false
    let closed = false
    let attempt = 0
    let stop = () => {}

    function schedule(delay: number) {
      if (closed || !canRead()) return
      const now = Date.now()
      const next = Math.max(now + delay, lastRead + 500)
      if (next >= due) return
      clearTimeout(timer)
      due = next
      timer = setTimeout(refresh, next - now)
    }

    function changed() {
      if (reading) dirty = true
      else schedule(0)
    }

    async function refresh() {
      due = Infinity
      if (closed || !canRead()) return
      if (reading) { dirty = true; return }
      reading = true
      lastRead = Date.now()
      let delay = 120_000
      try {
        const items = await read(path + '/messages')
        if (closed) return
        snapshot = items
        if (items.some(m => pending.has(m.agentStatus ?? '') || m.childTasks.some(t => pending.has(t.status)))) delay = 15_000
        for (const listener of listeners) listener.messages(items)
      } catch (error) {
        snapshot = undefined
        delay = 5000
        if (!closed) for (const listener of listeners) listener.error?.(error)
      } finally {
        reading = false
        if (dirty || attempt <= 3) schedule(dirty ? 0 : delay)
        dirty = false
      }
    }

    function connect() {
      stop()
      attempt = 0
      stop = observe(path + '/updates', () => {
        attempt = 0
        for (const listener of listeners) listener.connection?.(0)
        changed()
      }, value => {
        attempt = value
        for (const listener of listeners) listener.connection?.(value)
        // A denied stream looks like a disconnect. Recheck access through the authenticated API.
        if (value === 1 || value > 3) changed()
      })
      // The server signals on subscribe. If the stream is slow, still load history.
      schedule(800)
    }
    return {
      listen(listener: Listener) {
        listeners.add(listener)
        listener.connection?.(attempt)
        if (snapshot) listener.messages(snapshot)
        if (listeners.size === 1) connect()
        else if (!reading) changed()
        return () => {
          listeners.delete(listener)
          if (listeners.size) return
          closed = true
          clearTimeout(timer)
          stop()
          rooms.delete(path)
        }
      },
      changed, connect,
    }
  }
  return {
    listen(path: string, listener: Listener) {
      let entry = rooms.get(path)
      if (!entry) { entry = open(path); rooms.set(path, entry) }
      return entry.listen(listener)
    },
    refresh(path: string) { rooms.get(path)?.changed() },
    reconnect(path: string) { rooms.get(path)?.connect() },
  }
}
export type TeamRoomFeed = ReturnType<typeof createTeamRoomFeed>
