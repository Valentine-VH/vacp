// Relay ACP stdio verbatim. Only connection metadata and session activity are written to disk.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { heartbeatMs, maxSessions, statusDirectory, validSessionId } from './acp-status.js'

const [separator, command, ...args] = process.argv.slice(2)
if (separator !== '--' || !command) {
  console.error('Usage: node acp-launcher.js -- <DSH executable> [ACP arguments]')
  process.exit(2)
}

const directory = statusDirectory(process.env.DSH_HOME || path.join(homedir(), '.dsh'))
const filename = path.join(directory, `${process.pid}-${randomUUID()}.json`)
const pending = new Map()
const sessions = new Set()
const running = new Map()
let connected = false
let clientName = null
let clientVersion = null
let closed = false
let dirty = false
let writing
let warned = false
const directoryReady = mkdir(directory, { recursive: true, mode: 0o700 }).then(() => true, () => false)

async function replaceStatus() {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(`${filename}.tmp`, filename)
      return
    } catch (error) {
      // Windows can hold the destination briefly while the board reads it.
      if (attempt === 4 || !['EACCES', 'EPERM', 'EBUSY'].includes(error?.code)) throw error
      await delay(20 * (attempt + 1))
    }
  }
}

function publish() {
  dirty = true
  if (closed || writing) return
  writing = (async () => {
    while (dirty && !closed) {
      dirty = false
      try {
        if (!await directoryReady) throw new Error('ACP status directory unavailable')
        await writeFile(`${filename}.tmp`, JSON.stringify({ version: 1, at: Date.now(), connected, clientName, clientVersion,
          sessions: [...sessions].map(id => ({ id, running: (running.get(id) ?? 0) > 0 })),
        }), { mode: 0o600 })
        await replaceStatus()
      } catch {
        if (!warned) console.error('VA-Workspace+: cannot write local ACP status')
        warned = true
      }
    }
  })().finally(() => { writing = undefined })
}

function remember(id) {
  if (!validSessionId(id) || sessions.has(id)) return
  if (sessions.size >= maxSessions) {
    const idle = [...sessions].find(sessionId => !running.has(sessionId))
    if (idle === undefined) return
    sessions.delete(idle)
  }
  sessions.add(id)
}

function observeRequests(message) {
  if (!['initialize', 'session/new', 'session/load', 'session/resume', 'session/close', 'session/prompt'].includes(message?.method) ||
      (typeof message.id !== 'string' && typeof message.id !== 'number') || pending.has(message.id) || pending.size >= maxSessions) return
  const method = message.method
  const id = message.params?.sessionId
  const info = message.params?.clientInfo
  const text = value => typeof value === 'string' ? value.slice(0, 100) : null
  pending.set(message.id, { method, id, clientName: text(info?.name), clientVersion: text(info?.version) })
  if (method === 'session/prompt' && validSessionId(id)) {
    remember(id)
    running.set(id, (running.get(id) ?? 0) + 1)
    publish()
  }
}

function observeResponses(message) {
  if (!message || 'method' in message || (!Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error'))) return
  const request = pending.get(message.id)
  if (!request) return
  pending.delete(message.id)
  const { method, id } = request
  if (method === 'session/prompt') {
    const count = running.get(id) ?? 0
    if (count > 1) running.set(id, count - 1)
    else running.delete(id)
  } else if (!message.error) {
    if (method === 'initialize') {
      connected = true
      clientName = request.clientName
      clientVersion = request.clientVersion
    } else if (method === 'session/close') sessions.delete(id)
    else remember(message.result?.sessionId ?? id)
  }
  publish()
}

function observeLines(stream, observe) {
  const limit = 16 * 1024 * 1024
  let chunks = []
  let length = 0
  stream.on('data', chunk => {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      length += end - start
      if (length <= limit) chunks.push(chunk.subarray(start, end))
      else chunks = []
      if (newline < 0) break
      if (length <= limit) {
        try { observe(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch {}
      }
      chunks = []
      length = 0
      start = end + 1
    }
  })
}

const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], shell: false, windowsHide: true })
process.stdin.on('error', () => child.stdin.destroy())
child.stdin.on('error', () => process.stdin.pause())
process.stdout.on('error', () => child.kill())
observeLines(process.stdin, observeRequests)
observeLines(child.stdout, observeResponses)
process.stdin.pipe(child.stdin)
child.stdout.pipe(process.stdout, { end: false })
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
const interval = setInterval(publish, heartbeatMs).unref()
child.on('spawn', publish)
child.on('error', error => console.error(`VA-Workspace+: cannot start ACP (${error.code ?? 'unknown error'})`))
child.on('close', async (code, signal) => {
  closed = true
  clearInterval(interval)
  process.stdin.pause()
  process.stdin.unref?.()
  await writing
  await Promise.allSettled([rm(filename, { force: true }), rm(`${filename}.tmp`, { force: true })])
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)
})
