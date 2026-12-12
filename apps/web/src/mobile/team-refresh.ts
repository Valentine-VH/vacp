import type { Api, WorkbenchTransport } from './transport'
import { watch } from './watch'
import { createTeamRoomFeed, type TeamMessage } from './team-room-feed'
import { createTeamHistory } from './team-history'

export function teamFeed(transport: WorkbenchTransport, api: Api, origin:string, user:string, backgroundGraceMs = 0) {
  let storage:Storage|undefined
  try { storage=window.localStorage } catch { /* In-memory synchronization still works. */ }
  return createTeamRoomFeed(path => api<TeamMessage[]>(path),
    (path, changed, lost) => watch(transport, path, changed, lost, {backgroundGraceMs, onForeground: changed}),
    () => navigator.onLine !== false && !document.hidden,path=>createTeamHistory(api,origin,user,path,storage))
}

// The caller returns the time until its next read, including any remaining cache TTL.
export function refreshWhenVisible(load: (active: () => boolean) => Promise<number>) {
  let stopped = false
  let loading = false
  let timer: ReturnType<typeof setTimeout>
  const active = () => !stopped
  async function refresh() {
    clearTimeout(timer)
    if (stopped || loading || document.hidden || navigator.onLine === false) return
    loading = true
    try {
      const delay = await load(active)
      if (!stopped) timer = setTimeout(refresh, delay)
    } finally { loading = false }
  }
  document.addEventListener('visibilitychange', refresh)
  window.addEventListener('online', refresh)
  window.addEventListener('vacp-reconnected', refresh)
  void refresh()
  return () => {
    stopped = true
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', refresh)
    window.removeEventListener('online', refresh)
    window.removeEventListener('vacp-reconnected', refresh)
  }
}
