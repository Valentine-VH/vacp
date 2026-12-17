import type { ChatTarget } from './conversation-index'

type Stop = () => void
type Listener = (text: string) => void
type Disconnected = (attempt: number) => void
type Observe = (path: string, receive: Listener, lost: Disconnected, requestPath?:()=>string) => Stop

// The open thread and its notification share one stream. After leaving the
// thread we only keep it alive long enough to observe an in-flight turn end.
export function createChatCompletionStream(observe: Observe, notify: (target?:ChatTarget) => void) {
  const streams = new Map<string, { running: boolean; stop: Stop }>()

  function listen(path: string, receive: Listener, lost: Disconnected, requestPath?:()=>string, target?:ChatTarget) {
    const previous = streams.get(path)
    const entry = { running: previous?.running ?? false, stop: () => {} }
    const destination=target && {kind:target.kind,id:target.id,deviceId:target.deviceId,group:target.group,view:target.view}
    streams.set(path, entry)
    previous?.stop()
    let attached = true
    function release() {
      if (streams.get(path) !== entry) return
      streams.delete(path)
      entry.stop()
    }
    entry.stop = observe(path, text => {
      if (streams.get(path) !== entry) return
      let frame:{type?:unknown;running?:unknown;result?:unknown;replay?:boolean}
      try {frame=JSON.parse(text)} catch {return}
      if (typeof frame?.type!=='string')return
      if (frame.type==='state' && typeof frame.result!=='string')return
      if (frame.type==='snapshot' && frame.running!==undefined && typeof frame.running!=='boolean')return
      if (frame.type === 'activity' || (frame.type === 'snapshot' && frame.running===true)) {
        entry.running = true
      } else if (frame.type === 'state' || frame.type === 'snapshot') {
        const completed = entry.running && frame.result === 'completed'
        entry.running = false
        if (completed && frame.replay!==true) notify(destination)
      }
      if (attached) receive(text)
      else if (!entry.running) release()
    }, attempt => {
      if (streams.get(path) !== entry) return
      if (attempt > 3) entry.running = false
      if (attached) lost(attempt)
      else if (attempt > 3) release()
    },requestPath)
    return () => {
      attached = false
      if (!entry.running) release()
    }
  }
  function close() {
    const closed=Array.from(streams.values())
    streams.clear()
    for (const entry of closed) entry.stop()
  }
  return { listen, close }
}

export type ChatCompletionStream = ReturnType<typeof createChatCompletionStream>
