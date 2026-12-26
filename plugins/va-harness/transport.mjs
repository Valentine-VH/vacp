// VACP's published TLS-in-WebSocket transport, implemented with Node built-ins.
// The inner certificate is issued by the VACP deployment. Trust only the
// explicitly paired certificate and never send HTTP bytes before verification.
import { createServer } from "node:net"
import { Duplex } from "node:stream"
import { connect } from "node:tls"
import { once } from "node:events"
import { setTimeout as wait } from "node:timers/promises"

function carrier(socket) {
  const stream = new Duplex({
    read() {},
    write(chunk, _, done) {
      void (async () => {
        for (let at = 0; at < chunk.length; at += 16384) {
          while (socket.readyState === WebSocket.OPEN && socket.bufferedAmount > 262144) await wait(10)
          if (socket.readyState !== WebSocket.OPEN) throw Error("Transport closed")
          socket.send(chunk.subarray(at, at + 16384))
        }
      })().then(() => done(), done)
    },
    destroy(error, done) { socket.close(); done(error) },
  })
  stream.on("error", () => stream.destroy())
  socket.binaryType = "arraybuffer"
  socket.addEventListener("message", event => {
    if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > 65536 ||
        stream.readableLength + event.data.byteLength > 2097152) return stream.destroy()
    stream.push(Buffer.from(event.data))
  })
  socket.addEventListener("close", () => stream.destroy())
  socket.addEventListener("error", () => stream.destroy())
  return stream
}

export async function openTransport(context, server, fingerprint) {
  const remote = new URL("/api/v1/dsh-connector/secure", server)
  remote.protocol = remote.protocol === "https:" ? "wss:" : "ws:"
  const active = new Set()
  const listener = createServer({ pauseOnConnect: true }, local => {
    if (active.size >= 16) return local.destroy()
    active.add(local)
    const ws = new WebSocket(remote)
    const wire = carrier(ws)
    let tls, ready = false, ended = false
    const timer = setTimeout(() => fail("network"), 9000)
    function fail(reason) {
      if (ended) return
      ended = true
      clearTimeout(timer)
      tls?.destroy()
      wire.destroy()
      if (ready || local.destroyed) return local.destroy()
      local.resume()
      local.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nX-VACP-Transport: " +
        reason + "\r\nContent-Length: 0\r\n\r\n")
    }
    local.once("close", () => { active.delete(local); fail("network") })
    local.on("error", () => local.destroy())
    wire.once("close", () => fail("network"))
    ws.addEventListener("open", () => {
      if (ended || local.destroyed) return
      // VACP pairs the private TLS leaf by fingerprint instead of a public CA.
      tls = connect({ socket: wire, minVersion: "TLSv1.3", rejectUnauthorized: false })
      tls.on("error", () => fail("network"))
      tls.once("close", () => fail("network"))
      tls.once("secureConnect", () => {
        const leaf = tls.getPeerX509Certificate()
        if (!leaf || leaf.fingerprint256.replaceAll(":", "").toLowerCase() !== fingerprint ||
            !(Date.parse(leaf.validFrom) <= Date.now() && Date.now() < Date.parse(leaf.validTo))) return fail("pin")
        if (ended || local.destroyed) return
        clearTimeout(timer)
        ready = true
        local.pipe(tls).pipe(local)
      })
    }, { once: true })
  })
  listener.listen(0, "127.0.0.1")
  await once(listener, "listening")
  listener.unref()
  context.onClose(() => {
    for (const local of active) local.destroy()
    listener.close()
  })
  return "http://127.0.0.1:" + listener.address().port
}
