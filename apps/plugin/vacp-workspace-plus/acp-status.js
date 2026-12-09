import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'

export const heartbeatMs = 3_000
const staleMs = 12_000
export const maxSessions = 256
export const statusDirectory = home => path.join(home, 'plugin-data', 'va-workspace-plus', 'acp-status')
export const validSessionId = id => typeof id === 'string' && /^[\w-][\w.-]{0,199}$/.test(id) && !id.endsWith('.')

export async function readAcpStatus(home, now = Date.now()) {
  const result = { monitored: false, connections: [], sessions: new Map() }
  const directory = statusDirectory(home)
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => null)
  if (!entries) return result
  result.monitored = true
  const records = entries.filter(entry => entry.isFile() && /^\d+-[\da-f-]{36}\.json$/.test(entry.name))
  const reports = await Promise.all(records.slice(-64).map(async entry => {
    try {
      const report = JSON.parse(await readFile(path.join(directory, entry.name), 'utf8'))
      return report.version === 1 && Number.isFinite(report.at) && Math.abs(now - report.at) <= staleMs ? report : null
    } catch { return null }
  }))
  for (const report of reports) {
    if (!report?.connected || !Array.isArray(report.sessions)) continue
    const text = value => typeof value === 'string' ? value.slice(0, 100) : null
    result.connections.push({ clientName: text(report.clientName), clientVersion: text(report.clientVersion) })
    for (const session of report.sessions.slice(0, maxSessions)) {
      if (!validSessionId(session?.id)) continue
      result.sessions.set(session.id, Boolean(result.sessions.get(session.id) || session.running === true))
    }
  }
  return result
}
