import { createHash, verify, X509Certificate } from 'node:crypto'
import { createServer } from 'node:net'
import { Duplex } from 'node:stream'
import { connect } from 'node:tls'
import { setTimeout as delay } from 'node:timers/promises'
import { Agent, ProxyAgent, WebSocket as RoutedWebSocket } from 'undici'
import manifest from './package.json' with { type: 'json' }

export const presetVacpAddress = manifest.vacpDeployment?.origin ?? ''

export function restoreSavedGrant(account) {
  // Early 0.0.1 releases omitted their effective pin when saving this particular grant.
  if (!account.fingerprint && account.address === 'http://stars.valhalla.space:5777') {
    return {...account, fingerprint:'9facfa8031164a848c7a6080d032242d8929d9ab2f32250198071edf1ff4af2f'}
  }
  return account
}

export function transportConfig(address, fingerprint='', routeMode='auto') {
  const url=new URL(address)
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(address) || url.port==='0') throw new Error('Invalid VACP address')
  const suppliedPin = fingerprint.trim() || (url.origin === presetVacpAddress ? manifest.vacpDeployment.fingerprint : '')
  const pin = suppliedPin.replace(/[:\s]/g, '').toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(pin)) throw new Error('A verified SHA-256 certificate fingerprint is required')
  if (!['auto','proxy'].includes(routeMode)) throw new Error('Invalid VACP route mode')
  return {address:url.origin,fingerprint:pin,routeMode}
}

function configuredProxy(address) {
  const env = process.env
  const http = env.http_proxy || env.HTTP_PROXY
  const all = env.all_proxy || env.ALL_PROXY
  const proxy = address.startsWith('https:') ? env.https_proxy || env.HTTPS_PROXY || all || http : http || all
  if (!proxy || !/^https?:\/\//i.test(proxy)) throw new Error('仅代理模式需要配置可用的 HTTP 或 HTTPS 代理。')
  return new ProxyAgent({uri:proxy,allowH2:false})
}

export async function discoverRotatedPin(address, fingerprint, routeMode='auto') {
  const url = new URL('/api/v1/pairing/dsh/rotation/'+fingerprint,address)
  let dispatcher
  try {
    if (routeMode==='proxy') dispatcher=configuredProxy(address)
    const get=()=>fetch(url,{dispatcher,redirect:'error',signal:AbortSignal.timeout(3500)})
    let response
    try { response=await get() }
    catch(error) {
      if (routeMode==='proxy') throw error
      dispatcher=new Agent({allowH2:false})
      response=await get()
    }
    return await verifyRotation(response,address,fingerprint)
  } finally { await dispatcher?.destroy() }
}

async function verifyRotation(response,address,fingerprint) {
  if (!response.ok || !response.body) return
  const reader=response.body.getReader()
  const chunks=[]
  let size=0
  try {
    for (;;) {
      const {done,value}=await reader.read()
      if (done) break
      size+=value.byteLength
      if (size>64*1024) return
      chunks.push(value)
    }
  } finally { await reader.cancel().catch(()=>{}) }
  const {chain}=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (!Array.isArray(chain) || !chain.length || chain.length>8) return
  let pin=fingerprint
  const now=Date.now()
  const pins=new Set([pin])
  for (const item of chain) {
    if (item?.origin!==address || item.from!==pin || typeof item.to!=='string' || !/^[a-f0-9]{64}$/.test(item.to) ||
      pins.has(item.to) || !Number.isSafeInteger(item.expires) || item.expires<=now ||
      typeof item.certificate!=='string' || typeof item.signature!=='string') return
    const issuer = new X509Certificate(item.certificate)
    if (createHash('sha256').update(issuer.raw).digest('hex')!==pin || now<Date.parse(issuer.validFrom) ||
      item.expires>Date.parse(issuer.validTo)) return
    const message=JSON.stringify(['vacp-dsh-pin-rotation-v1',address,pin,item.to,item.expires])
    if (!verify('sha256',Buffer.from(message),issuer.publicKey,Buffer.from(item.signature,'base64'))) return
    pin=item.to
    pins.add(pin)
  }
  return pin
}

function tlsCarrier(ws) {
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
  transport.maxPendingBytes=1024*1024
  ws.binaryType='arraybuffer'
  ws.addEventListener('message',event=>{
    if (!(event.data instanceof ArrayBuffer) || event.data.byteLength>1024*1024 ||
        transport.readableLength+event.data.byteLength>transport.maxPendingBytes) {
      transport.destroy(new Error('Invalid TLS carrier message'))
    } else transport.push(Buffer.from(event.data))
  })
  ws.addEventListener('close',()=>transport.destroy())
  ws.addEventListener('error',()=>transport.destroy(new Error('Unable to connect to VACP secure endpoint')))
  return transport
}

const handshakeMessages = {
  pin:'VACP 服务端证书指纹不匹配，请核对该服务的配对配置。',
  validity:'VACP 服务端证书尚未生效或已过期，请检查证书和系统时间。',
  proxy:'仅代理连接失败，请检查 DSH 的代理配置及其 WebSocket 支持。',
  network:'无法建立 VACP 加密连接，请检查服务地址和网络。',
}

function handshakeError(reason) {
  return Object.assign(new Error(handshakeMessages[reason]),{reason})
}

function openPinnedChannel(ws,fingerprint,signal,timeout) {
  const carrier=tlsCarrier(ws)
  return new Promise((resolve,reject)=>{
    let secure
    const fail=(error)=>{
      cleanup()
      carrier.destroy()
      secure?.destroy()
      reject(error)
    }
    const disconnected=()=>fail(handshakeError('network'))
    const timer=setTimeout(disconnected,timeout)
    function cleanup() {
      clearTimeout(timer)
      signal.removeEventListener('abort',disconnected)
      carrier.off('close',disconnected)
      secure?.off('close',disconnected)
    }
    // A stream may report an error while a failed attempt is being torn down.
    carrier.on('error',()=>carrier.destroy())
    carrier.once('close',disconnected)
    signal.addEventListener('abort',disconnected,{once:true})
    if (signal.aborted) return disconnected()
    ws.addEventListener('open',()=>{
      if (carrier.destroyed) return
      secure=connect({socket:carrier,minVersion:'TLSv1.3',rejectUnauthorized:false})
      secure.on('error',()=>secure.destroy())
      secure.once('close',disconnected)
      secure.once('secureConnect',()=>{
        const peer=secure.getPeerCertificate().raw
        if (!peer || createHash('sha256').update(peer).digest('hex')!==fingerprint) return fail(handshakeError('pin'))
        const cert=new X509Certificate(peer)
        if (Date.now()<Date.parse(cert.validFrom) || Date.now()>Date.parse(cert.validTo)) return fail(handshakeError('validity'))
        // WebSocket has no receive-side flow control. Only a verified peer may
        // buffer a full console bundle while the local HTTP reader catches up.
        carrier.maxPendingBytes=2*1024*1024
        cleanup()
        carrier.once('close',()=>secure.destroy())
        secure.once('close',()=>carrier.destroy())
        resolve(secure)
      })
    },{once:true})
  })
}

export async function startEncryptedTransport({address,fingerprint,routeMode='auto'}) {
  if (!['auto','proxy'].includes(routeMode)) throw new Error('Invalid VACP route mode')
  const outer=new URL('/api/v1/dsh-connector/secure',address)
  outer.protocol=outer.protocol==='https:'?'wss:':'ws:'
  const sockets=new Set()
  let preferred='host',direct,proxy
  async function connectRoute(signal) {
    const routes=routeMode==='proxy' ? ['proxy'] : preferred==='host' ? ['host','direct'] : ['direct','host']
    for (const route of routes) {
      signal.throwIfAborted()
      try {
        let ws
        if (route==='host') ws=new WebSocket(outer)
        else {
          const dispatcher=route==='direct'
            ? (direct??=new Agent({allowH2:false})) : (proxy??=configuredProxy(address))
          ws=new RoutedWebSocket(outer,{dispatcher})
        }
        const secure=await openPinnedChannel(ws,fingerprint,signal,route==='host' && routes.length>1 ? 4500 : 6500)
        preferred=route
        return secure
      } catch(error) {
        if (error.reason==='pin' || error.reason==='validity') throw error
        if (route===routes.at(-1)) throw handshakeError(routeMode==='proxy'?'proxy':'network')
      }
    }
  }
  const listener=createServer({pauseOnConnect:true},async local=>{
    if (sockets.size>=32) { local.destroy(); return }
    sockets.add(local)
    const controller=new AbortController()
    let secure
    local.once('close',()=>{
      sockets.delete(local)
      controller.abort()
      secure?.destroy()
    })
    local.on('error',()=>local.destroy())
    try {
      secure=await connectRoute(controller.signal)
      if (local.destroyed) { secure.destroy(); return }
      secure.once('close',()=>local.destroy())
      // Select and authenticate the route before forwarding even the first request byte.
      local.pipe(secure).pipe(local)
    } catch(error) {
      if (local.destroyed) return
      const reason=Object.hasOwn(handshakeMessages,error.reason)?error.reason:'network'
      const body=JSON.stringify({code:'vacp_handshake',message:handshakeMessages[reason]})
      local.resume()
      local.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body)
    }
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
    void direct?.destroy()
    void proxy?.destroy()
  }}
}
