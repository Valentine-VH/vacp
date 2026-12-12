type Stop = () => void
type Listener = (text: string) => void
type Disconnected = (attempt: number) => void
type Observe = (path: string, receive: Listener, lost: Disconnected, requestPath?:()=>string) => Stop

// The open thread and its notification share one stream. After leaving the
// thread we only keep it alive long enough to observe an in-flight turn end.
export function createChatCompletionStream(observe: Observe, notify: () => void) {
  const streams = new Map<string, { running: boolean; stop: Stop }>()

  function listen(path: string, receive: Listener, lost: Disconnected, requestPath?:()=>string) {
    const previous = streams.get(path)
    const entry = { running: previous?.running ?? false, stop: () => {} }
    previous?.stop()
    streams.set(path, entry)
    let attached = true
    function release() {
      if (streams.get(path) !== entry) return
      streams.delete(path)
      entry.stop()
    }
    entry.stop = observe(path, text => {
      if (streams.get(path) !== entry) return
      const frame = JSON.parse(text)
      if (frame.type === 'activity' || (frame.type === 'snapshot' && frame.running)) {
        entry.running = true
      } else if (frame.type === 'state' || frame.type === 'snapshot') {
        const completed = entry.running && frame.result === 'completed'
        entry.running = false
        if (completed) notify()
      }
      if (attached) receive(text)
      else if (!entry.running) release()
    }, attempt => {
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
    for (const entry of streams.values()) entry.stop()
    streams.clear()
  }
  return { listen, close }
}

export type ChatCompletionStream = ReturnType<typeof createChatCompletionStream>
