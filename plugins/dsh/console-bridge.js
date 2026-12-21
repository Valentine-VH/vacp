import { createServer, request } from 'node:http'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'

// Only the host knows the upstream Web session. The isolated guest receives
// an unrelated HttpOnly cookie, bootstrapped by a single navigation header.
export async function openConsoleBridge(address,{session,origin,expiresAt},instanceId) {
  const upstream=new URL(address)
  const lifetime=Date.parse(expiresAt)-Date.now()
  if (upstream.origin!==address || upstream.protocol!=='http:' || upstream.hostname!=='127.0.0.1' ||
      !upstream.port || !/^[\w-]{43}$/.test(session) || new URL(origin).origin!==origin ||
      !/^https?:/.test(origin) || !(lifetime>0)) throw Error('Invalid console connection')
  const secret=()=>randomBytes(32).toString('base64url')
  let launch=secret()
  const cookie='vacp_view='+secret()
  const server=createServer((req,res)=>{
    const deny=(code=403)=>{res.writeHead(code,{'Cache-Control':'no-store'});res.end()}
    const path=req.url, method=req.method
    if (req.headers.host!==host || !path.startsWith('/') || path.startsWith('//') ||
        /[\\\r\n#]/.test(path) || !['GET','POST','PUT','PATCH','DELETE','HEAD'].includes(method)) return deny()
    const name=path.split('?')[0]
    const index=name==='/' && method==='GET'
    const first=index && launch && req.headers['x-vacp-launch']===launch
    if (!first && !req.headers.cookie?.split(/;\s*/).includes(cookie)) return deny()
    if (req.headers.origin && req.headers.origin!==local) return deny()
    const write=method!=='GET' && method!=='HEAD'
    if (write && req.headers.origin!==local) return deny()
    if (!first && ['cross-site','same-site'].includes(req.headers['sec-fetch-site'])) return deny()
    const asset=/^\/assets\/([\w.-]+)$/.exec(name)
    const api=name.startsWith('/api/v1/')
    if ((!api && !index && !asset) || (!api && write) || name==='/api/v1/auth/login') return deny(404)
    if (first) launch=null
    // Keep the tunnel open until the HTTP parser has consumed the last chunk.
    // The single-use agent still retires this connection after the response.
    const headers={connection:'keep-alive'}
    for (const key of ['accept','content-type','content-length','last-event-id','range']) {
      if (req.headers[key]!==undefined) headers[key]=req.headers[key]
    }
    if (api) {
      headers.cookie='vacp_session='+session
      if (write) headers.origin=origin
      // Only the authenticated device directory needs this profile's ID.
      if (instanceId && method==='GET' && /^\/api\/v1\/workspaces\/[\da-f-]+\/agent-plugin-sessions$/i.test(name)
          && new URL(path,local).searchParams.get('inventory')==='members') {
        headers['x-vacp-console-instance']=instanceId
      }
    }
    const target=api?path:'/api/v1/dsh-console/'+(index?'index.html':asset[1])
    const remote=request({hostname:'127.0.0.1',port:upstream.port,path:target,method,headers,agent:false},response=>{
      const status=response.statusCode
      if (status>=300 && status<400) {response.destroy();return deny(502)}
      for (const key of ['content-type','content-length','content-disposition','content-range','accept-ranges']) {
        if (response.headers[key]) res.setHeader(key,response.headers[key])
      }
      if (first && status===200) res.setHeader('Set-Cookie',cookie+'; HttpOnly; SameSite=Strict; Path=/')
      res.setHeader('Referrer-Policy','no-referrer')
      res.setHeader('X-Content-Type-Options','nosniff')
      res.setHeader('Cache-Control','private, no-store')
      res.setHeader('Content-Security-Policy',api?"sandbox; default-src 'none'":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; frame-src blob:; object-src 'none'; base-uri 'none'; form-action 'self'")
      res.writeHead(status)
      res.flushHeaders()
      response.on('error',()=>res.destroy()).pipe(res)
    })
    remote.on('error',()=>{if (!res.headersSent) deny(502);else res.destroy()})
    res.on('close',()=>remote.destroy())
    req.pipe(remote)
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const host='127.0.0.1:'+server.address().port
  const local='http://'+host
  const close=()=>{clearTimeout(timer);server.close();server.closeAllConnections()}
  const timer=setTimeout(close,Math.min(lifetime,8*3600000))
  timer.unref()
  server.unref()
  return {origin:local,launch,close}
}
