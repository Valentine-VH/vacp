import type { TeamFile } from '../components/chat/TeamDeliverables'
import type { TeamHistory } from './team-history'

export type TeamProcess = {kind:'progress'|'tool'|'thinking';text:string}[]

export type TeamChildTask = {
  modelAlias?:string|null
  id: string; agentName: string; status: string; result: string | null; draft?: string | null; process?: TeamProcess | null
  input?: string; waitReason?: 'host_busy' | null; requestedRoleName?: string | null
}

export type TeamMessage = {
  canRetry?:boolean|null
  sequence?:string|null
  modelAlias?:string|null;handoffFrom?:string|null
  boardTaskId?:string|null
  id: string; sender: string; senderId: string; body: string; createdAt: string; replyToMessageId: string | null
  targetAgentId: string | null; agentName: string | null; agentStatus: string | null; agentReply: string | null
  agentRuntime?: 'mock' | 'dsh'; agentDraft?: string | null; taskId?: string; files?: TeamFile[]
  agentProcess?: TeamProcess | null; agentWaitReason?: 'host_busy' | null
  childTasks: TeamChildTask[]
}

type Listener = {
  messages: (items: TeamMessage[]) => void
  history?: (earlier:boolean,loading:boolean)=>void
  error?: (error: unknown) => void
  connection?: (attempt: number) => void
}
type Observe = (path: string, changed: () => void, lost: (attempt: number) => void) => () => void
const pending = new Set(['queued', 'running', 'waiting', 'offline'])

// Multiple views of one room share the same snapshot and subscription.
export function createTeamRoomFeed(read: (path: string) => Promise<TeamMessage[]>, observe: Observe, canRead: () => boolean,
  openHistory?:(path:string)=>TeamHistory) {
  const rooms = new Map<string, ReturnType<typeof open>>()

  function open(path: string, sync:boolean) {
    const history=sync ? openHistory?.(path) : undefined
    let earlier=false,loading=false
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

    function loadEarlier() {
      if (!history || !earlier || loading || closed || !canRead()) return
      loading=true
      for (const listener of listeners) listener.history?.(earlier,true)
      if (reading) dirty=true
      else { clearTimeout(timer);void refresh() }
    }

    async function refresh() {
      due = Infinity
      if (closed || !canRead()) return
      if (reading) { dirty = true; return }
      reading = true
      lastRead = Date.now()
      let delay = 120_000
      const older=loading
      try {
        let items:TeamMessage[]
        if (history) {
          const page=await history.read(older)
          if (!page || closed) return
          items=page.messages
          earlier=page.earlier
          if (page.catchUp || older) dirty=true
        } else items=await read(path + '/messages')
        if (closed) return
        snapshot = items
        if (items.some(m => pending.has(m.agentStatus ?? '') || m.childTasks.some(t => pending.has(t.status)))) delay = 15_000
        for (const listener of listeners) listener.messages(items)
      } catch (error) {
        if (closed) return
        const status=(error as {status?:number})?.status
        if (status===401 || status===403 || status===404 || status===409) {
          snapshot=undefined
          earlier=false
          history?.clear()
          if (status===409) dirty=true
          else {
            stop()
            attempt=4
            dirty=false
            for (const listener of listeners) listener.connection?.(attempt)
          }
        }
        delay = 5000
        if (!closed) for (const listener of listeners) listener.error?.(error)
      } finally {
        reading = false
        if (older || !earlier) loading=false
        if (history && !closed) for (const listener of listeners) listener.history?.(earlier,loading)
        if (dirty || attempt <= 3) schedule(dirty ? 0 : delay)
        dirty = false
      }
    }

    function connect() {
      stop()
      if (attempt !== 0) {
        attempt = 0
        for (const listener of listeners) listener.connection?.(0)
      }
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
        if (history) listener.history?.(earlier,loading)
        if (snapshot) listener.messages(snapshot)
        if (listeners.size === 1) connect()
        else if (!reading && attempt<=3) changed()
        return () => {
          listeners.delete(listener)
          if (listeners.size) return
          closed = true
          clearTimeout(timer)
          stop()
          history?.close()
          rooms.delete(path)
        }
      },
      changed, connect, loadEarlier,
      forget(){history?.clear();snapshot=undefined},
    }
  }
  return {
    listen(path: string, listener: Listener, sync=false) {
      let entry = rooms.get(path)
      if (!entry) { entry = open(path,sync); rooms.set(path, entry) }
      return entry.listen(listener)
    },
    refresh(path: string) { rooms.get(path)?.changed() },
    forget(path:string) {
      const entry=rooms.get(path)
      if (entry) entry.forget()
      else openHistory?.(path).clear()
    },
    loadEarlier(path:string) { rooms.get(path)?.loadEarlier() },
    reconnect(path: string) { rooms.get(path)?.connect() },
  }
}
export type TeamRoomFeed = ReturnType<typeof createTeamRoomFeed>
