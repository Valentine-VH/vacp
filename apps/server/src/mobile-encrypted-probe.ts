import { createServer, type Server } from 'node:http'
import { installEncryptedWebSocket } from './encrypted-websocket.js'
import { mobileRoute } from './mobile-access.js'

export const encryptedMobilePath = '/api/v1/mobile/secure'

export function installEncryptedMobileProbe(server: Server, checkReady: () => Promise<boolean>) {
  const inner = createServer({ maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 45000 })
  inner.keepAliveTimeout = 5000
  inner.on('upgrade', (_request, socket) => socket.destroy())
  inner.on('connect', (_request, socket) => socket.destroy())
  inner.on('request', async (request, reply) => {
    if (mobileRoute(request.method ?? '', request.url ?? '')) {
      server.emit('request', request, reply)
      return
    }
    let status = 404
    let body = '{"status":"not_found"}'
    if (request.method === 'GET' && request.url === '/health/ready') {
      const ready = await checkReady()
      status = ready ? 200 : 503
      body = ready ? '{"status":"ok"}' : '{"status":"unavailable"}'
    }
    reply.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      Connection: 'close',
    }).end(body)
  })
  return installEncryptedWebSocket(server, {
    path: encryptedMobilePath, client:'mobile', maxClients: 128,
  }, secure => inner.emit('connection', secure))
}
