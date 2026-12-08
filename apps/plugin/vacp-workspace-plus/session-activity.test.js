import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createSessionOwnershipProbe, readStoredSession } from './session-activity.js'

test('uses the raw turn state and projects usage through a read-only handle', async () => {
  let closed = 0
  const header = { id: 'acp-session' }
  const events = [{ type: 'turn/start' }, { type: 'step/end' }]
  const persistence = {
    async open(id, access) {
      assert.equal(id, header.id)
      assert.equal(access, 'read')
      return { header, inheritedEventCount: 0, read: async () => ({ events }), close: async () => { closed++ } }
    },
  }
  const projections = {
    restore(_, log, offset, meta) {
      assert.equal(log, events)
      assert.equal(offset, 0)
      assert.equal(meta, header)
      return { snapshot: { values: { modelSelection: { next: { provider: 'test', model: 'glm-5.3' } } } } }
    },
  }
  const active = await readStoredSession(persistence, projections, header.id)
  assert.equal(active.running, true)
  assert.equal(active.values.modelSelection.next.model, 'glm-5.3')
  events.push({ type: 'turn/end' })
  assert.equal((await readStoredSession(persistence, projections, header.id)).running, false)
  assert.equal(closed, 2)
})

test('closes a failed read and exposes status when only projection failed', async () => {
  let closed = false
  const handle = {
    read: async () => { throw new Error('torn log') },
    close: async () => { closed = true },
  }
  const persistence = { open: async () => handle }
  await assert.rejects(readStoredSession(persistence, null, 'acp-session'), /torn log/)
  assert.equal(closed, true)
  handle.read = async () => ({ events: [{ type: 'turn/start' }] })
  const projections = { restore() { throw new Error('projection unavailable') } }
  assert.deepEqual(await readStoredSession(persistence, projections, 'acp-session'), { running: true, values: undefined })
})

test('detects ownership held by another Windows process and release on exit', { skip: process.platform !== 'win32' }, async t => {
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const probe = createSessionOwnershipProbe(home)
  const dir = await mkdtemp(path.join(tmpdir(), 'vacp-ownership-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const location = { kind: 'jsonl', path: path.join(dir, 'session.v4.jsonl.zstd') }
  await writeFile(location.path, '')
  if (await probe(location) === undefined) return t.skip('DSH native bindings unavailable')
  assert.equal(await probe(location), false)
  const child = spawn(process.execPath, ['-e', `
    const { createHash } = require('node:crypto');
    const path = require('node:path');
    const { createRequire } = require('node:module');
    const koffi = createRequire(path.join(process.argv[1], 'profiles', 'package.json'))('koffi');
    const kernel = koffi.load('kernel32.dll');
    const create = kernel.func('__stdcall', 'CreateSemaphoreW', 'intptr', ['void*', 'int', 'int', 'str16']);
    const hash = createHash('sha256').update(path.resolve(process.argv[2]).toLowerCase()).digest('hex');
    if (!create(null, 0, 1, 'Local\\\\dsh-session-lock-' + hash)) process.exit(1);
    process.stdout.write('ready');
    process.stdin.resume();
  `, home, path.join(dir, 'session.lock')], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exited = once(child, 'exit')
  try {
    const ready = once(child.stdout, 'data').then(([data]) => data.toString())
    assert.equal(await Promise.race([ready, exited.then(() => 'exited')]), 'ready')
    assert.equal(await probe(location), true)
    assert.equal(await probe(location), true)
  } finally {
    child.stdin.end()
    await exited
  }
  assert.equal(await probe(location), false)
})
