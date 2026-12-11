import type { WorkbenchTransport } from './transport'

// Match the Android workbench's background session timeout.
export const mobileBackgroundGraceMs = 10 * 60_000

type WatchOptions = {
  backgroundGraceMs?: number
  requestPath?: () => string
  onForeground?: () => void
}

export function watch(transport: Pick<WorkbenchTransport, 'subscribe'>, path: string, data: (text: string) => void,
  lost: (attempt: number) => void, { backgroundGraceMs = 0, requestPath, onForeground }: WatchOptions = {}) {
  let epoch = 0
  let failures = 0
  let close: (() => void) | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let networkTimer: ReturnType<typeof setTimeout> | undefined
  let backgroundTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: number | undefined

  function disconnect() {
    ++epoch
    clearTimeout(retryTimer)
    close?.()
    close = undefined
  }

  function connect() {
    disconnect()
    if ((deadline !== undefined && Date.now() >= deadline) || navigator.onLine === false) return
    const current = epoch
    close = transport.subscribe(requestPath?.() ?? path, text => {
      if (current !== epoch) return
      failures = 0
      data(text)
    }, () => {
      if (current !== epoch) return
      clearTimeout(retryTimer)
      lost(++failures)
      retryTimer = setTimeout(connect, Math.min(1000 * 2 ** (failures - 1), 30_000))
    })
  }

  function resume() {
    failures = 0
    lost(0)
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
      if (expired || !close || failures) resume()
      else onForeground?.()
    }
  }

  const restart = () => {
    clearTimeout(networkTimer)
    networkTimer = setTimeout(resume, 750)
  }
  visibilityChanged()
  connect()
  document.addEventListener('visibilitychange', visibilityChanged)
  window.addEventListener('vacp-reconnected', restart)
  window.addEventListener('online', restart)
  window.addEventListener('offline', restart)
  return () => {
    clearTimeout(backgroundTimer)
    clearTimeout(networkTimer)
    disconnect()
    document.removeEventListener('visibilitychange', visibilityChanged)
    window.removeEventListener('vacp-reconnected', restart)
    window.removeEventListener('online', restart)
    window.removeEventListener('offline', restart)
  }
}
