import { createHash, X509Certificate } from 'node:crypto'
import { createServer } from 'node:net'
import { Duplex } from 'node:stream'
import { connect } from 'node:tls'
import { setTimeout as delay } from 'node:timers/promises'
import manifest from './package.json' with { type: 'json' }

export const presetVacpAddress = manifest.vacpDeployment?.origin ?? ''

export function restoreSavedGrant(account) {
  // Early 0.0.1 releases omitted their effective pin when saving this particular grant.
  if (!account.fingerprint && account.address === 'http://stars.valhalla.space:5777') {
    return {...account, fingerprint:'9facfa8031164a848c7a6080d032242d8929d9ab2f32250198071edf1ff4af2f'}
  }
  return account
}

export function transportConfig(address, fingerprint='') {
  const url=new URL(address)
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(address) || url.port==='0') throw new Error('Invalid VACP address')
  const suppliedPin = fingerprint.trim() || (url.origin === presetVacpAddress ? manifest.vacpDeployment.fingerprint : '')
  const pin = suppliedPin.replace(/[:\s]/g, '').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(pin)) throw new Error('A verified SHA-256 certificate fingerprint is required')
  return {address:url.origin,fingerprint:pin}
}

function tlsCarrier(url) {
  const ws=new WebSocket(url)
  const transport=new Duplex({
    read() {},
    write(chunk,_,done) {
      void (async()=>{
        for (let offset=0;offset<chunk.length;offset+=16*1024) {
          while (ws.readyState===WebSocket.OPEN && ws.bufferedAmount>256*1024) await delay(10)
          if (ws.readyState!==WebSocket.OPEN) throw new Error('VACP WebSocket closed')
          ws.send(chunk.subarray(offset,offset+16*1024))
        }
      })().then(()=>done(),done)
    },
    destroy(error,done) {
      ws.close()
      done(error)
    },
  })
  ws.binaryType='arraybuffer'
  ws.addEventListener('message',event=>{
    if (!(event.data instanceof ArrayBuffer) || transport.readableLength+event.data.byteLength>1024*1024) {
      transport.destroy(new Error('Invalid TLS carrier message'))
    } else transport.push(Buffer.from(event.data))
  })
  ws.addEventListener('close',()=>transport.destroy())
  ws.addEventListener('error',()=>transport.destroy(new Error('Unable to connect to VACP secure endpoint')))
  return {ws,transport}
}

export async function startEncryptedTransport({address,fingerprint}) {
  const outer=new URL('/api/v1/dsh-connector/secure',address)
  outer.protocol=outer.protocol==='https:'?'wss:':'ws:'
  const sockets=new Set()
  const listener=createServer({pauseOnConnect:true},local=>{
    if (sockets.size>=32) { local.destroy(); return }
    sockets.add(local)
    const {ws,transport}=tlsCarrier(outer)
    const deadline=setTimeout(()=>local.destroy(),9000)
    local.once('close',()=>{
      clearTimeout(deadline)
      sockets.delete(local)
      transport.destroy()
    })
    local.on('error',()=>transport.destroy())
    transport.on('error',()=>local.destroy())
    transport.once('close',()=>local.destroy())
    ws.addEventListener('open',()=>{
      if (local.destroyed) return
      // A self-signed certificate is allowed only after checking the pinned fingerprint.
      // No HTTP/WebSocket payload enters TLS before that check.
      const secure=connect({socket:transport,minVersion:'TLSv1.3',rejectUnauthorized:false})
      secure.on('error',()=>local.destroy())
      secure.once('close',()=>local.destroy())
      secure.once('secureConnect',()=>{
        const peer=secure.getPeerCertificate().raw
        if (!peer || createHash('sha256').update(peer).digest('hex')!==fingerprint) {
          secure.destroy()
          return
        }
        const cert=new X509Certificate(peer)
        if (Date.now()<Date.parse(cert.validFrom) || Date.now()>Date.parse(cert.validTo)) {
          secure.destroy()
          return
        }
        clearTimeout(deadline)
        local.pipe(secure).pipe(local)
      })
    },{once:true})
  })
  await new Promise((resolve,reject)=>{
    listener.once('error',reject)
    listener.listen(0,'127.0.0.1',()=>{
      listener.off('error',reject)
      resolve()
    })
  })
  listener.unref()
  return {address:'http://127.0.0.1:'+listener.address().port,close(){
    for (const socket of sockets) socket.destroy()
    listener.close()
  }}
}
