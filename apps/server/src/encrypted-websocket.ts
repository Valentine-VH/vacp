import type { IncomingMessage, Server } from 'node:http'
import { randomBytes } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { createServer, type TLSSocket } from 'node:tls'
import { createWebSocketStream, WebSocketServer } from 'ws'
import { onPairingChange, servingIdentity } from './system-certificates.js'
import type { TunnelIdentity } from './deployment-pairing.js'

// TLS is a byte stream, but ws sends each stream write as one whole message.
// Bound messages independently of TLS record boundaries and HTTP response size.
const tunnelMessageBytes = 64 * 1024
function limitTunnelWrites(transport: Duplex) {
  const write = transport._write.bind(transport)
  transport._write = (chunk: Buffer, encoding, done) => {
    let offset = 0
    function next(error?: Error | null) {
      if (error || transport.destroyed) return done(error ?? new Error('Tunnel transport closed'))
      const start = offset
      offset += tunnelMessageBytes
      write(chunk.subarray(start, offset), encoding, offset < chunk.length ? next : done)
    }
    next()
  }
}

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
      limitTunnelWrites(transport)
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
