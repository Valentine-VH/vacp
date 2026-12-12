import type { WorkbenchTransport } from './transport'

// Match the Android workbench's background session timeout.
export const mobileBackgroundGraceMs = 10 * 60_000
export const maxStreamRetries = 3
export const offlineAttempt = -1

type WatchOptions = {
  backgroundGraceMs?: number
  requestPath?: () => string
  onForeground?: () => void
}

export function watch(transport: Pick<WorkbenchTransport, 'subscribe'>, path: string, data: (text: string) => void,
  lost: (attempt: number) => void, { backgroundGraceMs = 0, requestPath, onForeground }: WatchOptions = {}) {
  let epoch = 0
  let failures = 0
  let waitingForNetwork = false
  let close: (() => void) | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let networkTimer: ReturnType<typeof setTimeout> | undefined
  let backgroundTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: number | undefined

  function disconnect() {
    ++epoch
    clearTimeout(retryTimer)
    clearTimeout(networkTimer)
    close?.()
    close = undefined
  }

  function offline() {
    if (failures > maxStreamRetries || waitingForNetwork) return
    disconnect()
    waitingForNetwork = true
    lost(offlineAttempt)
  }

  function connect() {
    if (failures > maxStreamRetries) return
    if (navigator.onLine === false) return offline()
    disconnect()
    if (deadline !== undefined && Date.now() >= deadline) return
    if (waitingForNetwork) {
      waitingForNetwork = false
      lost(failures)
    }
    const current = epoch
    const stop = transport.subscribe(requestPath?.() ?? path, text => {
      if (current !== epoch) return
      failures = 0
      data(text)
    }, () => {
      if (current !== epoch) return
      if (navigator.onLine === false) return offline()
      // Retire this subscription immediately. Native clients may report a close twice.
      disconnect()
      if (++failures <= maxStreamRetries) retryTimer = setTimeout(connect, 1000 * 2 ** (failures - 1))
      lost(failures)
    })
    if (current === epoch) close = stop
    else stop()
  }

  function resume() {
    if (failures > maxStreamRetries || navigator.onLine === false) return
    if (!waitingForNetwork && !failures) lost(0)
    connect()
  }

  function visibilityChanged() {
    if (document.visibilityState === 'hidden') {
      if (deadline !== undefined) return
      deadline = Date.now() + backgroundGraceMs
      if (backgroundGraceMs === 0) disconnect()
      else backgroundTimer = setTimeout(disconnect, backgroundGraceMs)
    } else if (deadline !== undefined) {
      // WebView can freeze timers while the screen is off.
      const expired = Date.now() >= deadline
      deadline = undefined
      clearTimeout(backgroundTimer)
      if (expired || !close) resume()
      else onForeground?.()
    }
  }

  const restart = (event: Event) => {
    if (failures > maxStreamRetries || (event.type === 'online' && close)) return
    clearTimeout(networkTimer)
    networkTimer = setTimeout(resume, 750)
  }
  visibilityChanged()
  connect()
  document.addEventListener('visibilitychange', visibilityChanged)
  window.addEventListener('vacp-reconnected', restart)
  window.addEventListener('online', restart)
  window.addEventListener('offline', offline)
  return () => {
    clearTimeout(backgroundTimer)
    clearTimeout(networkTimer)
    disconnect()
    document.removeEventListener('visibilitychange', visibilityChanged)
    window.removeEventListener('vacp-reconnected', restart)
    window.removeEventListener('online', restart)
    window.removeEventListener('offline', offline)
  }
}
