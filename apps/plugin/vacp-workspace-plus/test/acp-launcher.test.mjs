import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readAcpStatus } from '../acp-status.js'

const fakeAcp = `
const input = require('node:readline').createInterface({input: process.stdin});
let pending;
const answer = (id, result) => console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
input.on('line', line => {
  const {method,id,params} = JSON.parse(line);
  if (method === 'initialize') answer(id,{protocolVersion:1});
  if (method === 'session/new') answer(id,{sessionId:'session-1'});
  if (method === 'session/close') answer(id,{});
  if (method === 'session/prompt') {
    pending = id;
    console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params}));
  }
  if (method === 'session/cancel') answer(pending,{stopReason:'cancelled'});
});`

async function waitFor(home, predicate) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const status = await readAcpStatus(home)
    if (predicate(status)) return status
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail('ACP state did not reach expected value')
}

test('ACP launcher relays stdio and reports connection, live session, cancellation and exit', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'vacp-acp-status-'))
  const wrapper = fileURLToPath(new URL('../acp-launcher.js', import.meta.url))
  const child = spawn(process.execPath, [wrapper, '--', process.execPath, '-e', fakeAcp], {env: {...process.env, DSH_HOME: home}})
  const closed = once(child, 'close')
  try {
    const rows = createInterface({input: child.stdout})
    const send = async (id, method, params = {}) => {
      const response = once(rows, 'line')
      const packet = JSON.stringify({jsonrpc: '2.0', id, method, params})
      // Split a message across writes and include Unicode in the relayed content.
      child.stdin.write(packet.slice(0, 10))
      child.stdin.write(packet.slice(10) + '\n')
      return JSON.parse((await response)[0])
    }
    assert.equal((await send(1, 'initialize', {clientInfo: {name: 'Example', version: '1.0'}})).result.protocolVersion, 1)
    const connected = await waitFor(home, state => state.connections.length === 1)
    assert.deepEqual(connected.connections, [{clientName: 'Example', clientVersion: '1.0'}])
    assert.equal((await readAcpStatus(home, Date.now() + 15_000)).connections.length, 0)

    await send(2, 'session/new')
    await waitFor(home, state => state.sessions.get('session-1') === false)
    const prompt = {sessionId: 'session-1', prompt: [{type: 'text', text: '测试'}]}
    assert.deepEqual((await send(3, 'session/prompt', prompt)).params, prompt)
    await waitFor(home, state => state.sessions.get('session-1') === true)
    assert.equal((await send(undefined, 'session/cancel', {sessionId: 'session-1'})).result.stopReason, 'cancelled')
    await waitFor(home, state => state.sessions.get('session-1') === false)
    await send(4, 'session/close', {sessionId: 'session-1'})
    await waitFor(home, state => !state.sessions.has('session-1'))
    child.stdin.end()
    assert.equal((await closed)[0], 0)
    const disconnected = await readAcpStatus(home)
    assert.equal(disconnected.monitored, true)
    assert.deepEqual(disconnected.connections, [])
  } finally {
    child.kill()
    await closed.catch(() => {})
    await rm(home, {recursive: true, force: true})
  }
})
