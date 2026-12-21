import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {createServer} from 'node:http'
import test from 'node:test'
import {openConsoleBridge} from '../console-bridge.js'

test('isolated console bootstraps once, streams authenticated requests and rejects foreign origins',async t=>{
  const seen=[]
  const server=createServer((req,res)=>{
    seen.push({url:req.url,headers:req.headers})
    res.setHeader('Set-Cookie','never=pass')
    res.end('ok')
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>server.close())
  const session=randomBytes(32).toString('base64url')
  const auth={origin:'https://fixture.test',session,expiresAt:new Date(Date.now()+60000)}
  await assert.rejects(openConsoleBridge('http://example.test',auth))
  const instance=randomUUID()
  const bridge=await openConsoleBridge('http://127.0.0.1:'+server.address().port,auth,instance)
  t.after(bridge.close)
  const get=(path,headers={},method='GET')=>fetch(bridge.origin+path,{method,headers})
  assert.equal((await get('/')).status,403)
  const launch={'X-VACP-Launch':bridge.launch}
  const index=await get('/?view=dsh-console',launch)
  const cookie=index.headers.get('set-cookie').split(';')[0]
  assert.match(cookie,/^vacp_view=[\w-]{43}$/)
  assert.ok(!cookie.includes(session))
  assert.equal((await get('/',launch)).status,403)
  assert.equal((await get('/assets/index.js',{cookie})).status,200)
  assert.equal((await get('/api/v1/auth/me',{cookie,origin:'https://other.test'})).status,403)
  assert.equal((await get('/api/v1/workspaces',{cookie},'POST')).status,403)
  const result=await get('/api/v1/workspaces',{cookie,origin:bridge.origin,authorization:'untrusted'},'POST')
  assert.equal(await result.text(),'ok')
  assert.equal(result.headers.get('set-cookie'),null)
  assert.deepEqual(seen.map(x=>x.url),['/api/v1/dsh-console/index.html','/api/v1/dsh-console/index.js','/api/v1/workspaces'])
  assert.equal(seen[0].headers.cookie,undefined)
  assert.equal(seen[0].headers['x-vacp-launch'],undefined)
  assert.equal(seen[1].headers.cookie,undefined)
  assert.equal(seen[1].headers.connection,'keep-alive')
  assert.equal(seen[2].headers.cookie,'vacp_session='+session)
  assert.equal(seen[2].headers.origin,auth.origin)
  assert.equal(seen[2].headers.authorization,undefined)
  const directory='/api/v1/workspaces/'+randomUUID()+'/agent-plugin-sessions'
  const headers={cookie,'x-vacp-console-instance':randomUUID()}
  await get(directory,headers)
  assert.equal(seen.at(-1).headers['x-vacp-console-instance'],undefined)
  await get(directory+'?inventory=members',headers)
  assert.equal(seen.at(-1).headers['x-vacp-console-instance'],instance)
})
