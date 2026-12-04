/**
 * Workspace+ host half.
 *
 * Everything this plugin owns lives under one directory:
 *   <DSH home>/plugin-data/va-workspace-plus/
 *     state.json                     hidden session ids + trash batches
 *     trash/<batch>/manifest.json    what a batch moved
 *     trash/<batch>/sessions/...     moved session logs
 *     trash/<batch>/projcache/...    moved projection cache rows
 *
 * The client applies hidden ids to both the ACP board and DSH sidebar.
 * Original session data and Workspace membership are preserved when hiding.
 *
 * Routes:
 *   GET  /api/vector-workspace-plus/state
 *   GET  /api/vector-workspace-plus/hide       persisted sidebar visibility
 *   POST /api/vector-workspace-plus/hide       { sessionIds, hidden }
 *   POST /api/vector-workspace-plus/trash      { sessionIds }
 *   POST /api/vector-workspace-plus/restore    { batch }
 *   POST /api/vector-workspace-plus/clean-blank
 */

import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const name = 'va-workspace-plus'

const BASE = '/api/vector-workspace-plus'
const PROJECTION_KEYS = ['title', 'tokenUsage', 'sessionStats', 'modelSelection']
const MAX_ROWS = 200
const MAX_BODY = 65536
const safeSessionId = id => typeof id==='string' && /^[\w-][\w.-]{0,199}$/.test(id) && !id.endsWith('.')

const dshHome = () => process.env.DSH_HOME || path.join(homedir(), '.dsh')
const dataDir = () => path.join(dshHome(), 'plugin-data', 'va-workspace-plus')
const stateFile = () => path.join(dataDir(), 'state.json')
const sessionsRoot = () => path.join(dshHome(), 'sessions')
const projcacheRoot = () => path.join(dshHome(), 'storages', 'session_projcache', 'sessions')

function send(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw new Error('请求体过大。')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text === '' ? {} : JSON.parse(text)
}

/** Plugin-owned state: hidden ids and trash batches. Missing file is empty state. */
async function loadState() {
  try {
    const raw = await fs.readFile(stateFile(), 'utf8')
    const parsed = JSON.parse(raw)
    return {
      version: 1,
      hidden: Array.isArray(parsed.hidden) ? parsed.hidden.filter(id => typeof id === 'string') : [],
      sidebar: Array.isArray(parsed.sidebar) ? parsed.sidebar.filter(row => safeSessionId(row?.sessionId) && typeof row.title === 'string') : [],
      trash: Array.isArray(parsed.trash) ? parsed.trash : [],
      settings: {
        pluginMenuSort: parsed.settings?.pluginMenuSort === true,
        menuOrder: Array.isArray(parsed.settings?.menuOrder) ? parsed.settings.menuOrder.filter(value => typeof value === 'string') : null,
      },
    }
  } catch {
    return { version: 1, hidden: [], sidebar: [], trash: [], settings: { pluginMenuSort: false, menuOrder: null } }
  }
}

async function saveState(state) {
  await fs.mkdir(dataDir(), { recursive: true })
  const temporary = `${stateFile()}.${process.pid}.tmp`
  await fs.writeFile(temporary, JSON.stringify(state, null, 2), 'utf8')
  await fs.rename(temporary, stateFile())
}

/** Locate a session's directory by id without depending on project-name rules. */
async function findSessionDir(sessionId) {
  let projects = []
  try {
    projects = await fs.readdir(sessionsRoot(), { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of projects) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(sessionsRoot(), entry.name, sessionId)
    try {
      const stat = await fs.stat(candidate)
      if (stat.isDirectory()) return { project: entry.name, dir: candidate }
    } catch {}
  }
  return null
}

function sessionProjectOf(dir) {
  return path.basename(path.dirname(dir))
}

/** Read one projection key without letting a missing unit break the row. */
function valueOf(projections, session, key) {
  try {
    const snapshot = projections?.snapshot?.(session, [key])
    const values = snapshot?.values
    return values && Object.hasOwn(values, key) ? values[key] : undefined
  } catch {
    return undefined
  }
}

function modelLabel(selection) {
  const used = selection?.lastUsed ?? selection?.next
  if (used?.provider === undefined || used?.model === undefined) return null
  return `${used.provider}/${used.model}`
}

function acpState(ctx) {
  const acp = ctx.get('acp')
  if (acp === undefined) return { available: false, connections: [], sessionIds: [] }
  try {
    const connections = (acp.connections?.() ?? []).map(entry => ({
      clientName: entry.clientName ?? null,
      clientVersion: entry.clientVersion ?? null,
      protocolVersion: entry.protocolVersion ?? null,
      connectedAt: entry.connectedAt ?? null,
    }))
    return { available: true, connections, sessionIds: acp.sessionIds?.() ?? [] }
  } catch (error) {
    return { available: false, connections: [], sessionIds: [], error: String(error) }
  }
}

export function apply(ctx) {
  /** Sessions this host currently serves; never offered for deletion. */
  function activityOf(sessionId) {
    const session = ctx.get('sessions')?.get?.(sessionId)
    const agent = ctx.get('agents')?.get?.(sessionId)
    return { live: session !== undefined, running: agent?.status === 'running' }
  }

  async function snapshot() {
    const query = ctx.get('sessionQuery')
    const sessions = ctx.get('sessions')
    const agents = ctx.get('agents')
    const projections = ctx.get('sessionProjections')
    const cache = ctx.get('sessionProjectionCache')
    const state = await loadState()
    const hidden = new Set(state.hidden)
    const pinned = new Set(state.sidebar.map(row => row.sessionId))

    const cached = (header, key) => {
      try {
        const values = cache?.cachedSnapshot?.(header, [key])?.values
        return values && Object.hasOwn(values, key) ? values[key] : undefined
      } catch {
        return undefined
      }
    }

    const records = query === undefined ? [] : await query.listSessions()
    const rows = []
    // Keep older hidden sessions reachable through "显示已隐藏" for restoration.
    for (const [index, record] of records.entries()) {
      const header = record.header
      if (index >= MAX_ROWS && !hidden.has(header.id) && !pinned.has(header.id)) continue
      const session = sessions?.get?.(header.id)
      const agent = agents?.get?.(header.id)
      const live = session !== undefined && agent !== undefined
      const metadata = live ? query?.getListMetadata?.(session) : cached(header, 'sessionListMetadata')
      rows.push({
        sessionId: header.id,
        title: live ? valueOf(projections, session, 'title') ?? null : cached(header, 'title') ?? null,
        cwd: header.cwd ?? null,
        agentPreset: header.agentPreset ?? null,
        live,
        running: agent?.status === 'running',
        blank: metadata?.blank ?? false,
        hidden: hidden.has(header.id),
        model: live
          ? modelLabel(valueOf(projections, session, 'modelSelection'))
          : modelLabel(cached(header, 'modelSelection')),
        tokens: live ? valueOf(projections, session, 'tokenUsage') ?? null : cached(header, 'tokenUsage') ?? null,
        stats: live ? valueOf(projections, session, 'sessionStats') ?? null : cached(header, 'sessionStats') ?? null,
        createdAt: header.createdAt ?? null,
      })
    }
    return {
      at: Date.now(),
      acp: acpState(ctx),
      hidden: state.hidden,
      sidebar: state.sidebar,
      trash: state.trash,
      settings: state.settings,
      sessions: rows,
    }
  }

  /** Move one session's log and cache row into a trash batch. */
  async function trashOne(sessionId, batchDir) {
    if (!safeSessionId(sessionId)) throw new Error('会话识别号无效。')
    const found = await findSessionDir(sessionId)
    const moved = { sessionId, project: null, files: [] }
    if (found !== null) {
      const project = sessionProjectOf(found.dir)
      const destination = path.join(batchDir, 'sessions', project, sessionId)
      await fs.mkdir(path.dirname(destination), { recursive: true })
      await fs.rename(found.dir, destination)
      moved.project = project
      moved.files.push(path.relative(batchDir, destination))
    }
    const cachedRow = path.join(projcacheRoot(), `${sessionId}.json`)
    try {
      const destination = path.join(batchDir, 'projcache', `${sessionId}.json`)
      await fs.mkdir(path.dirname(destination), { recursive: true })
      await fs.rename(cachedRow, destination)
      moved.files.push(path.relative(batchDir, destination))
    } catch {}
    return moved
  }

  let pendingWrite=Promise.resolve()
  const route = (routePath, handler) => ctx.inject(['webServer'], scope => scope.effect(() =>
    scope.webServer.register({ kind: 'exact', path: routePath, auth: 'required', handler(req,res,peer) {
      const principal = peer===undefined ? scope.get('connection')?.admit?.(req)?.peer?.principal : peer?.principal
      if (principal?.kind!=='owner') return send(res,403,{message:'请在 DSH 所有者会话中管理工作区。'})
      if (req.method==='POST' && req.headers['x-workspace-plus-action']!=='1') return send(res,403,{message:'请求来源无效。'})
      if (req.method!=='POST') return handler(req,res)
      // Settings and session actions share one read/modify/write state file.
      const result=pendingWrite.then(()=>handler(req,res))
      pendingWrite=result.catch(()=>{})
      return result
    } }), `VAWorkspace+ ${routePath}`))

  route(`${BASE}/state`, async (req, res) => {
    if (req.method !== 'GET') return send(res, 405, { message: '只支持 GET。' })
    try {
      return send(res, 200, await snapshot())
    } catch (error) {
      return send(res, 500, { message: String(error?.message ?? error) })
    }
  })

  route(`${BASE}/hide`, async (req, res) => {
    if (req.method === 'GET') {
      const { hidden, sidebar } = await loadState()
      return send(res, 200, { hidden, sidebar })
    }
    if (req.method !== 'POST') return send(res, 405, { message: '只支持 GET 或 POST。' })
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      return send(res, 400, { message: String(error?.message ?? error) })
    }
    const ids = Array.isArray(body.sessionIds) ? body.sessionIds.filter(id => typeof id === 'string') : []
    if (ids.length === 0) return send(res, 400, { message: 'sessionIds 不能为空。' })
    const state = await loadState()
    const next = new Set(state.hidden)
    const before = next.size
    for (const id of ids) {
      if (body.hidden === false) next.delete(id)
      else next.add(id)
    }
    state.hidden = [...next]
    const changed = Math.abs(next.size - before)
    if (changed) await saveState(state)
    return send(res, 200, { hidden: state.hidden, sidebar: state.sidebar, changed })
  })

  route(`${BASE}/sidebar`, async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { message: '只支持 POST。' })
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      return send(res, 400, { message: String(error.message) })
    }
    if (!Array.isArray(body?.sessionIds) || !body.sessionIds.length ||
        !body.sessionIds.every(safeSessionId) || typeof body.pinned !== 'boolean') {
      return send(res, 400, { message: '请选择要管理的会话。' })
    }
    const ids = new Set(body.sessionIds)
    const state = await loadState()
    const pinned = new Map(state.sidebar.map(row => [row.sessionId, row]))
    const hidden = new Set(state.hidden)
    let changed = 0
    if (body.pinned) {
      const { sessions } = await snapshot()
      const rows = new Map(sessions.map(row => [row.sessionId, row]))
      for (const id of ids) {
        if (!rows.has(id)) return send(res, 409, { message: '会话列表已变化，请刷新后重试。' })
        if (!pinned.has(id) || hidden.has(id)) changed++
        pinned.set(id, { sessionId: id, title: rows.get(id).title || id })
        hidden.delete(id)
      }
    } else {
      for (const id of ids) if (pinned.delete(id)) changed++
    }
    state.sidebar = [...pinned.values()]
    state.hidden = [...hidden]
    await saveState(state)
    return send(res, 200, { sidebar: state.sidebar, hidden: state.hidden, changed })
  })

  route(`${BASE}/settings`, async (req, res) => {
    if (req.method === 'GET') {
      const current = (await loadState()).settings
      return send(res, 200, { settings: current })
    }
    if (req.method !== 'POST') return send(res, 405, { message: '只支持 GET 或 POST。' })
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      return send(res, 400, { message: String(error?.message ?? error) })
    }
    const state = await loadState()
    if (body.pluginMenuSort !== undefined) state.settings.pluginMenuSort = body.pluginMenuSort === true
    if (body.menuOrder !== undefined) {
      state.settings.menuOrder = Array.isArray(body.menuOrder)
        ? body.menuOrder.filter(value => typeof value === 'string' && value.length > 0 && value.length < 120)
        : null
    }
    await saveState(state)
    return send(res, 200, { settings: state.settings })
  })

  route(`${BASE}/trash`, async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { message: '只支持 POST。' })
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      return send(res, 400, { message: String(error?.message ?? error) })
    }
    const ids = Array.isArray(body.sessionIds) ? body.sessionIds.filter(id => typeof id === 'string') : []
    if (ids.length === 0) return send(res, 400, { message: 'sessionIds 不能为空。' })

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const batchId = stamp
    const batchDir = path.join(dataDir(), 'trash', batchId)
    await fs.mkdir(batchDir, { recursive: true })

    const moved = []
    const skipped = []
    for (const sessionId of ids) {
      const activity = activityOf(sessionId)
      // A running or attached session is still writing; never move it.
      if (activity.running || activity.live) {
        skipped.push({ sessionId, reason: activity.running ? '运行中' : '当前 host 已附加' })
        continue
      }
      const entry = await trashOne(sessionId, batchDir)
      if (entry.files.length === 0) {
        skipped.push({ sessionId, reason: '找不到会话文件' })
        continue
      }
      moved.push(entry)
    }

    const state = await loadState()
    if (moved.length === 0) {
      await fs.rm(batchDir, { recursive: true, force: true })
      return send(res, 200, { batch: null, moved: [], skipped })
    }
    const manifest = { batch: batchId, at: Date.now(), sessions: moved }
    await fs.writeFile(path.join(batchDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
    state.trash = [
      { batch: batchId, at: manifest.at, count: moved.length, sessions: moved.map(item => item.sessionId) },
      ...state.trash,
    ]
    // A trashed session can no longer be hidden.
    state.sidebar = state.sidebar.filter(row => !moved.some(item => item.sessionId === row.sessionId))
    state.hidden = state.hidden.filter(id => !moved.some(item => item.sessionId === id))
    await saveState(state)
    return send(res, 200, { batch: batchId, moved: moved.map(item => item.sessionId), skipped, hidden: state.hidden, sidebar: state.sidebar })
  })

  route(`${BASE}/restore`, async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { message: '只支持 POST。' })
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      return send(res, 400, { message: String(error?.message ?? error) })
    }
    const batchId = typeof body.batch === 'string' ? body.batch : ''
    if (batchId === '' || batchId.includes('..') || batchId.includes('/') || batchId.includes('\\')) {
      return send(res, 400, { message: '批次无效。' })
    }
    const state = await loadState()
    if (!state.trash.some(entry => entry.batch === batchId)) {
      return send(res, 404, { message: '找不到该批次。' })
    }
    const batchDir = path.join(dataDir(), 'trash', batchId)
    let manifest
    try {
      manifest = JSON.parse(await fs.readFile(path.join(batchDir, 'manifest.json'), 'utf8'))
    } catch {
      return send(res, 404, { message: '批次清单缺失。' })
    }
    const restored = []
    const skipped = []
    for (const entry of manifest.sessions ?? []) {
      try {
        if (!safeSessionId(entry.sessionId) || (entry.project!==null &&
          (!entry.project || entry.project==='.' || entry.project==='..' || /[\\/:]/.test(entry.project)))) throw new Error('归档路径无效。')
        if (entry.project !== null) {
          const from = path.join(batchDir, 'sessions', entry.project, entry.sessionId)
          const to = path.join(sessionsRoot(), entry.project, entry.sessionId)
          await fs.mkdir(path.dirname(to), { recursive: true })
          await fs.rename(from, to)
        }
        const cacheFrom = path.join(batchDir, 'projcache', `${entry.sessionId}.json`)
        const cacheTo = path.join(projcacheRoot(), `${entry.sessionId}.json`)
        await fs.mkdir(path.dirname(cacheTo), { recursive: true })
        await fs.rename(cacheFrom, cacheTo).catch(() => {})
        restored.push(entry.sessionId)
      } catch (error) {
        skipped.push({ sessionId: entry.sessionId, reason: String(error?.message ?? error) })
      }
    }
    state.trash = state.trash.filter(entry => entry.batch !== batchId)
    await saveState(state)
    await fs.rm(batchDir, { recursive: true, force: true }).catch(() => {})
    return send(res, 200, { restored, skipped })
  })

  route(`${BASE}/clean-blank`, async (req, res) => {
    if (req.method !== 'POST') return send(res, 405, { message: '只支持 POST。' })
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      return send(res, 400, { message: String(error?.message ?? error) })
    }
    // The caller names the candidates; this host re-checks blankness and idleness
    // so a stale page can never move a session that has since started.
    const requested = Array.isArray(body.sessionIds) ? body.sessionIds.filter(id => typeof id === 'string') : []
    if (requested.length === 0) return send(res, 200, { batch: null, moved: [], skipped: [], candidates: 0 })
    const rows = (await snapshot()).sessions
    const byId = new Map(rows.map(row => [row.sessionId, row]))
    const ids = requested.filter(sessionId => {
      const row = byId.get(sessionId)
      return row !== undefined && row.blank && !row.running && !row.live
    })
    if (ids.length === 0) return send(res, 200, { batch: null, moved: [], skipped: [], candidates: 0 })
    // Reuse the trash route's moving logic inline: blank sessions are idle by the filter above.
    const batchId = new Date().toISOString().replace(/[:.]/g, '-')
    const batchDir = path.join(dataDir(), 'trash', batchId)
    await fs.mkdir(batchDir, { recursive: true })
    const moved = []
    for (const sessionId of ids) {
      const entry = await trashOne(sessionId, batchDir)
      if (entry.files.length > 0) moved.push(entry)
    }
    if (moved.length === 0) {
      await fs.rm(batchDir, { recursive: true, force: true })
      return send(res, 200, { batch: null, moved: [], skipped: [], candidates: ids.length })
    }
    const manifest = { batch: batchId, at: Date.now(), sessions: moved }
    await fs.writeFile(path.join(batchDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
    const state = await loadState()
    state.trash = [
      { batch: batchId, at: manifest.at, count: moved.length, sessions: moved.map(item => item.sessionId) },
      ...state.trash,
    ]
    state.sidebar = state.sidebar.filter(row => !moved.some(item => item.sessionId === row.sessionId))
    state.hidden = state.hidden.filter(id => !moved.some(item => item.sessionId === id))
    await saveState(state)
    return send(res, 200, { batch: batchId, moved: moved.map(item => item.sessionId), skipped: [], candidates: ids.length, hidden: state.hidden, sidebar: state.sidebar })
  })
}
