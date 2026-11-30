import type { IncomingMessage, Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { createServer, type TLSSocket } from 'node:tls'
import { createWebSocketStream, WebSocketServer } from 'ws'
import { onPairingChange, servingIdentity } from './system-certificates.js'
import type { TunnelIdentity } from './deployment-pairing.js'

export function installEncryptedWebSocket(
  server: Server,
  options: { path: string; client:'dsh'|'mobile'; maxClients: number; lifetimeMs?: number },
  handleSecureConnection: (socket: TLSSocket) => void,
) {
  const outer = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false })
  const tls = createServer({
    minVersion: 'TLSv1.3',
    handshakeTimeout: 8000,
  })
  tls.on('tlsClientError', () => {})
  let current:TunnelIdentity|undefined
  function refresh() {
    const next=servingIdentity(options.client)
    if (next?.leaf.fingerprint256!==current?.leaf.fingerprint256) {
      if (next) {
        tls.setSecureContext({cert:next.cert,key:next.key,minVersion:'TLSv1.3'})
        tls.setTicketKeys(randomBytes(48))
      }
      for (const ws of outer.clients) ws.terminate()
      current=next
    }
    return !!current
  }
  tls.on('secureConnection',socket => {
    if (refresh()) handleSecureConnection(socket)
    else socket.destroy()
  })
  const unsubscribe=onPairingChange(refresh)
  const timer=setInterval(()=>{if (outer.clients.size) refresh()},5000)
  timer.unref()

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (req.url !== options.path) return
    if (req.headers.origin) { socket.destroy(); return }
    if (!refresh() || outer.clients.size >= options.maxClients) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    outer.handleUpgrade(req, socket, head, ws => {
      const transport = createWebSocketStream(ws)
      transport.on('error', () => ws.terminate())
      if (options.lifetimeMs) {
        const deadline = setTimeout(() => ws.terminate(), options.lifetimeMs)
        ws.once('close', () => clearTimeout(deadline))
      }
      tls.emit('connection', transport)
    })
  }

  server.on('upgrade', upgrade)
  return () => {
    unsubscribe()
    clearInterval(timer)
    server.off('upgrade', upgrade)
    for (const ws of outer.clients) ws.terminate()
    outer.close()
  }
}
