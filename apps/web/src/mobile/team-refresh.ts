import type { Api, WorkbenchTransport } from './transport'
import { watch } from './watch'
import { createTeamRoomFeed, type TeamMessage } from './team-room-feed'

export function teamFeed(transport: WorkbenchTransport, api: Api, background: boolean, backgroundGraceMs = 0) {
  return createTeamRoomFeed(path => api<TeamMessage[]>(path),
    (path, changed, lost) => watch(transport, path, changed, lost, {backgroundGraceMs, onForeground: background ? undefined : changed}),
    () => navigator.onLine !== false && (background || !document.hidden))
}

// The caller returns the time until its next read, including any remaining cache TTL.
export function refreshWhenVisible(load: (active: () => boolean) => Promise<number>, background = false) {
  let stopped = false
  let loading = false
  let timer: ReturnType<typeof setTimeout>
  const active = () => !stopped
  async function refresh() {
    clearTimeout(timer)
    if (stopped || loading || (!background && document.hidden) || navigator.onLine === false) return
    loading = true
    try {
      const delay = await load(active)
      if (!stopped) timer = setTimeout(refresh, delay)
    } finally { loading = false }
  }
  if (!background) document.addEventListener('visibilitychange', refresh)
  window.addEventListener('online', refresh)
  window.addEventListener('vacp-reconnected', refresh)
  void refresh()
  return () => {
    stopped = true
    clearTimeout(timer)
    if (!background) document.removeEventListener('visibilitychange', refresh)
    window.removeEventListener('online', refresh)
    window.removeEventListener('vacp-reconnected', refresh)
  }
}
