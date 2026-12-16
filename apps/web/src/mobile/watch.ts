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

export function watch(transport: Pick<WorkbenchTransport, 'subscribe'|'observeService'>, path: string, data: (text: string) => void,
  lost: (attempt: number) => void, { backgroundGraceMs = 0, requestPath, onForeground }: WatchOptions = {}) {
  let epoch = 0
  let failures = 0
  let serviceOnline = true
  const offlineHint = () => !transport.observeService && navigator.onLine === false
  let waitingForNetwork = false
  let close: (() => void) | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let networkTimer: ReturnType<typeof setTimeout> | undefined
  let backgroundTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: number | undefined

  function disconnect() {
    ++epoch
    clearTimeout(retryTimer)
    retryTimer=undefined
    clearTimeout(networkTimer)
    close?.()
    close = undefined
  }

  function offline() {
    if (transport.observeService) return
    if (failures > maxStreamRetries || waitingForNetwork) return
    disconnect()
    waitingForNetwork = true
    lost(offlineAttempt)
  }

  function connect() {
    if (!serviceOnline || failures > maxStreamRetries) return
    if (offlineHint()) return offline()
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
      if (offlineHint()) return offline()
      // Retire this subscription immediately. Native clients may report a close twice.
      disconnect()
      if (++failures <= maxStreamRetries) retryTimer = setTimeout(connect, 1000 * 2 ** (failures - 1))
      lost(failures)
    })
    if (current === epoch) close = stop
    else stop()
  }

  function resume() {
    if (!serviceOnline || failures > maxStreamRetries || offlineHint()) return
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
      if (expired || (!close && (!transport.observeService || !retryTimer))) resume()
      else onForeground?.()
    }
  }

  const restart = (event: Event) => {
    if (transport.observeService) return
    if (failures > maxStreamRetries || (event.type === 'online' && close)) return
    clearTimeout(networkTimer)
    networkTimer = setTimeout(resume, 750)
  }
  // Android owns connectivity. WebView network events can be stale on wake.
  const unobserve=transport.observeService?.(online=>{
    if (online===serviceOnline) return
    serviceOnline=online
    disconnect()
    if (online) resume()
  })
  visibilityChanged()
  connect()
  document.addEventListener('visibilitychange', visibilityChanged)
  window.addEventListener('vacp-reconnected', restart)
  window.addEventListener('online', restart)
  window.addEventListener('offline', offline)
  return () => {
    unobserve?.()
    clearTimeout(backgroundTimer)
    clearTimeout(networkTimer)
    disconnect()
    document.removeEventListener('visibilitychange', visibilityChanged)
    window.removeEventListener('vacp-reconnected', restart)
    window.removeEventListener('online', restart)
    window.removeEventListener('offline', offline)
  }
}
