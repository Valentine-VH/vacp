import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { connect } from 'node:tls'
import { createWebSocketStream, WebSocket } from 'ws'
import { installEncryptedDshTransport } from '../dist/dsh-encrypted-transport.js'

test('DSH secure tunnel closes cleanly after HTTP responses', { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'vacp-encrypted-close-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  execFileSync(process.env.VACP_OPENSSL_BIN || 'openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', 'key.pem', '-out', 'cert.pem',
  ], { cwd: dir, stdio: 'pipe' })
  const cert = join(dir, 'cert.pem')
  const key = join(dir, 'key.pem')
  const server = createServer((req, res) => res.end('complete'))
  server.keepAliveTimeout = 150
  server.keepAliveTimeoutBuffer = 0
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  const origin = '127.0.0.1:' + port
  const env = {
    VACP_PUBLIC_ORIGIN: 'http://' + origin, VACP_DEPLOY_DIR: dir,
    VACP_DSH_TLS_CERT: cert, VACP_DSH_TLS_KEY: key, VACP_DSH_TLS_FORWARD_PORT: String(port),
    VACP_MOBILE_TLS_CERT: cert, VACP_MOBILE_TLS_KEY: key,
  }
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name]
    process.env[name] = value
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous })
  }
  const stop = installEncryptedDshTransport(server, port)
  t.after(() => { stop(); server.closeAllConnections(); server.close() })

  for (const mode of ['close', 'keep-alive']) await t.test(mode, { timeout: 5000 }, async t => {
    const errors = []
    const record = layer => error => errors.push(layer + ': ' + (error.code ?? error.name))
    const ws = new WebSocket('ws://' + origin + '/api/v1/dsh-connector/secure')
    t.after(() => ws.terminate())
    ws.once('upgrade', res => res.socket.on('error', record('TCP')))
    await once(ws, 'open')
    const closed = once(ws, 'close')
    const stream = createWebSocketStream(ws)
    stream.on('error', record('WS stream'))
    const socket = connect({ socket: stream, servername: 'localhost', ca: readFileSync(cert), minVersion: 'TLSv1.3' })
    socket.on('error', record('TLS'))
    const response = []
    socket.on('data', chunk => response.push(chunk))
    await once(socket, 'secureConnect')
    socket.write('GET /health/live HTTP/1.1\r\nHost: localhost\r\nConnection: ' + mode + '\r\n\r\n')
    const [code] = await closed
    const http = Buffer.concat(response).toString()
    assert.match(http, /^HTTP\/1\.1 200 OK\r\n[\s\S]*\r\n\r\ncomplete$/)
    assert.ok(http.includes('Connection: ' + mode + '\r\n'))
    // ws reports 1005 for an empty Close frame and 1006 if no frame arrived.
    assert.ok(code === 1000 || code === 1005, 'expected a WS close frame, got ' + code + ' ' + errors.join(', '))
    assert.deepEqual(errors, [])
  })
})
