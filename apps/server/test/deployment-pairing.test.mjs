import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter } from '@nestjs/platform-fastify'
import { parsePairing } from '../../mobile-android/src/connections.ts'
import { restoreSavedGrant, transportConfig } from '../../../plugins/dsh/encrypted-transport.js'

const script = fileURLToPath(new URL('../../../scripts/deploy-pairing.mjs', import.meta.url))
const filename = 'vacp-plugin-dsh-0.0.1.tgz'
const tlsVars = ['VACP_DSH_TLS_CERT', 'VACP_DSH_TLS_KEY', 'VACP_MOBILE_TLS_CERT', 'VACP_MOBILE_TLS_KEY', 'VACP_DSH_TLS_FORWARD_PORT']
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function fixture(t, origin) {
  const root = mkdtempSync(join(tmpdir(), 'vacp-pairing-'))
  t.after(() => rmSync(root, {recursive:true, force:true}))
  const env = {...process.env, VACP_PUBLIC_ORIGIN:origin, VACP_DEPLOY_DIR:join(root,'state'),
    VACP_AGENT_PLUGIN_DIR:join(root,'releases'), VACP_PAIRING_NAME:'配对测试'}
  for (const key of tlsVars) delete env[key]
  function deploy(overrides={}) {
    return spawnSync(process.execPath,[script], {env:{...env,...overrides}, encoding:'utf8'})
  }
  return {root, env, deploy, archive:join(env.VACP_AGENT_PLUGIN_DIR,filename), pairing:join(env.VACP_DEPLOY_DIR,'android-pairing.json')}
}

function success(result) { assert.equal(result.status, 0, result.stderr || result.error?.message) }

function supplyDeploymentCertificate(f) {
  const cwd=join(f.env.VACP_DEPLOY_DIR,'tls')
  mkdirSync(cwd,{recursive:true})
  execFileSync(process.env.VACP_OPENSSL_BIN || 'openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
    '-nodes','-days','2','-subj','/CN=Pairing Test','-keyout','key.pem','-out','cert.pem'],{cwd,stdio:'pipe'})
}

test('generic packages require manual pins and only restore the historical pin for an existing grant', () => {
  const previous = {address:'http://stars.valhalla.space:5777',fingerprint:''}
  assert.throws(() => transportConfig(previous.address), /fingerprint/)
  assert.throws(() => transportConfig('https://other.example'), /fingerprint/)
  assert.match(restoreSavedGrant(previous).fingerprint, /^[a-f0-9]{64}$/)
  const explicit = {...previous, fingerprint:'1'.repeat(64)}
  assert.equal(restoreSavedGrant(explicit).fingerprint, explicit.fingerprint)
  assert.equal(restoreSavedGrant({address:'https://other.example',fingerprint:''}).fingerprint, '')
})

test('provisioning reuses keys, validates supplied pairs and preserves the last working release on a configuration error', t => {
  const a = fixture(t, 'http://alpha.example.test:5777')
  const b = fixture(t, 'https://beta.example.test')
  const unconfigured=a.deploy({VACP_PUBLIC_ORIGIN:''})
  success(unconfigured)
  assert.match(unconfigured.stdout,/等待配置公开下载地址/)
  success(a.deploy())
  assert.equal(existsSync(a.archive),false)
  assert.equal(existsSync(join(a.env.VACP_DEPLOY_DIR,'tls')),false)
  supplyDeploymentCertificate(a)
  supplyDeploymentCertificate(b)
  success(a.deploy())
  const original = digest(readFileSync(a.archive))
  const first = parsePairing(readFileSync(a.pairing,'utf8'))
  const tlsPath = (fixture, file) => join(fixture.env.VACP_DEPLOY_DIR,'tls',file+'.pem')
  const originalKey = digest(readFileSync(tlsPath(a,'key')))
  success(a.deploy())
  assert.equal(originalKey, digest(readFileSync(tlsPath(a,'key'))))
  assert.equal(original, digest(readFileSync(a.archive)))
  success(b.deploy())
  assert.equal(parsePairing(readFileSync(b.pairing,'utf8')).fingerprint, '')
  const separate = {VACP_MOBILE_TLS_CERT:tlsPath(b,'cert'),VACP_MOBILE_TLS_KEY:tlsPath(b,'key')}
  success(a.deploy(separate))
  assert.notEqual(parsePairing(readFileSync(a.pairing,'utf8')).fingerprint, first.fingerprint)
  assert.equal(original, digest(readFileSync(a.archive)))
  // Changing the deployment's TLS identity and public origin must rebuild the package.
  const replacement = {VACP_DSH_TLS_CERT:tlsPath(b,'cert'),VACP_DSH_TLS_KEY:tlsPath(b,'key'),VACP_PUBLIC_ORIGIN:'http://other.example.test'}
  success(a.deploy(replacement))
  const updated = digest(readFileSync(a.archive))
  assert.notEqual(updated, original)
  assert.equal(parsePairing(readFileSync(a.pairing,'utf8')).origin, replacement.VACP_PUBLIC_ORIGIN)
  for (const overrides of [
    {VACP_DSH_TLS_CERT:tlsPath(b,'cert')},
    {...replacement,VACP_DSH_TLS_KEY:tlsPath(a,'key')},
  ]) {
    const pending=a.deploy(overrides)
    success(pending)
    assert.match(pending.stdout,/等待有效的 DSH 配对证书/)
    assert.equal(digest(readFileSync(a.archive)), updated)
  }
  assert.notEqual(a.deploy({VACP_PUBLIC_ORIGIN:'https://demo.example/path'}).status,0)
  assert.notEqual(a.deploy({VACP_PUBLIC_ORIGIN:'http://user@demo.example'}).status,0)
})

test('downloaded DSH and VAH packages, Web certificate and live TLS tunnel agree on the publishing origin and pin', async t => {
  const adapter = new FastifyAdapter()
  let protectedRequests = 0
  let submissions = 0
  adapter.getInstance().post('/probe-login',async (_req,reply) => {
    submissions++
    return reply.code(401).send({message:'fixture rejection'})
  })
  adapter.getInstance().get('/health/live',() => { protectedRequests++; return {status:'ok'} })
  const loginHits=[]
  adapter.getInstance().post('/api/v1/agent-plugin-auth/account/login',async (req,reply)=>{
    loginHits.push(req.body.plugin)
    return reply.code(401).send({message:'fixture rejection'})
  })
  let apiPort
  const ingress = createServer((req,res) => {
    const upstream = request({host:'127.0.0.1',port:apiPort,path:req.url,method:req.method,headers:req.headers}, response => {
      res.writeHead(response.statusCode,response.headers)
      response.pipe(res)
    })
    upstream.on('error',() => res.destroy())
    req.pipe(upstream)
  })
  ingress.listen(0,'127.0.0.1')
  await once(ingress,'listening')
  const origin = 'http://127.0.0.1:' + ingress.address().port
  const f = fixture(t,origin)
  const cleanups = [() => { ingress.closeAllConnections(); ingress.close() }]
  t.after(async () => { for (const stop of cleanups.reverse()) await stop() })
  supplyDeploymentCertificate(f)
  success(f.deploy())
  const keys = [...tlsVars,'VACP_DEPLOY_DIR','VACP_AGENT_PLUGIN_DIR','VACP_PUBLIC_ORIGIN']
  for (const key of keys) {
    const previous = process.env[key]
    if (f.env[key] === undefined) delete process.env[key]
    else process.env[key] = f.env[key]
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  }
  const {DshCertificateController,VahReleaseController,AgentPluginsController} = await import('../dist/agent-plugins.js')
  const {installEncryptedDshTransport} = await import('../dist/dsh-encrypted-transport.js')
  const {pool} = await import('../dist/database.js')
  const vahToken = 'vacp_va_account_' + 'v'.repeat(43)
  let revoked = false
  t.mock.method(pool,'query',async (sql, params) => {
    if (sql.includes('FROM vacp_plugin_accounts a')) {
      assert.match(sql,/a\.plugin='va-harness'/)
      assert.match(sql,/a\.expires_at>now\(\)/)
      assert.match(sql,/a\.closed_at IS NULL/)
      assert.match(sql,/m\.role<>'viewer'/)
      assert.match(sql,/NOT EXISTS .*vacp_plugin_workspace_revocations/)
      return {rowCount: !revoked && params[0] === digest(vahToken) ? 1 : 0}
    }
    if (sql.includes('FROM vacp_sessions')) return {rows:[{id:'member'}]}
    if (sql.includes('FROM vacp_workspaces w LEFT JOIN vacp_members')) return {rows:[{role:'member'}]}
    if (sql.startsWith('DELETE FROM vacp_plugin_install_links')) return {rows:[]}
    if (sql.includes('INSERT INTO vacp_plugin_install_links')) return {rows:[{expiresAt:new Date(Date.now()+600000)}]}
    if (sql.includes('SELECT 1 FROM vacp_plugin_install_links')) return {rowCount:1}
    throw new Error('Unexpected test query')
  })
  class TestModule {}
  Module({controllers:[DshCertificateController,VahReleaseController,AgentPluginsController]})(TestModule)
  const api = await NestFactory.create(TestModule,adapter,{logger:false})
  await api.listen(0,'127.0.0.1')
  apiPort = adapter.getInstance().server.address().port
  cleanups.push(() => api.close(), installEncryptedDshTransport(ingress,apiPort))
  const certResponse = await fetch(origin+'/api/v1/pairing/dsh/certificate.pem')
  assert.equal(certResponse.status,200)
  assert.match(certResponse.headers.get('content-disposition'),/attachment.*\.pem/)
  const pem = await certResponse.text()
  assert.doesNotMatch(pem, /PRIVATE KEY/)
  const fingerprint = digest(new X509Certificate(pem).raw)
  const base = origin+'/api/v1/workspaces/55555555-5555-4555-8555-555555555555/agent-plugins'
  const headers = {cookie:'vacp_session='+'x'.repeat(43), 'x-forwarded-host':'some-alias.invalid'}
  const entries = await (await fetch(base,{headers})).json()
  const [catalog] = entries
  assert.equal(catalog.certificate.fingerprint,fingerprint)
  assert.equal(catalog.releases[0].presetOrigin,origin)
  assert.ok(catalog.releases[0].build>0)
  const vah=entries.find(item=>item.id==='va-harness')
  assert.equal(vah.origin,origin)
  assert.equal(vah.certificate.fingerprint,fingerprint)
  const [release]=vah.releases
  assert.equal(release.version,'0.0.1')
  assert.ok(Number.isSafeInteger(release.build) && release.build>0)
  assert.equal(release.presetOrigin,origin)
  const desktop=base+'/apps/va-harness'
  const desktopFile='vah-desktop-0.0.1-b2-win32-x64.zip'
  const desktopUrl=desktop+'/'+desktopFile
  const contents=Buffer.concat([Buffer.from('PK\x03\x04desktop release'),Buffer.alloc(3*1024*1024,42)])
  const desktopManifest={filename:desktopFile,version:'0.0.1',build:2,bytes:contents.length,sha256:digest(contents),pluginSha256:release.sha256}
  const updater = origin + '/api/v1/pairing/va-harness/desktop'
  const desktopGrant = {headers:{authorization:'Bearer ' + vahToken}}
  assert.equal((await fetch(updater,{headers})).status,401)
  assert.equal((await fetch(updater,{headers:{authorization:'Bearer vacp_plugin_'+'v'.repeat(43)}})).status,401)
  assert.deepEqual(await (await fetch(updater,desktopGrant)).json(),{release:null})
  assert.equal((await fetch(desktop)).status,401)
  assert.equal((await fetch(desktopUrl)).status,401)
  assert.deepEqual(await (await fetch(desktop,{headers})).json(),{release:null,plugin:release})
  writeFileSync(join(f.env.VACP_AGENT_PLUGIN_DIR,desktopFile),contents)
  writeFileSync(join(f.env.VACP_AGENT_PLUGIN_DIR,'vah-desktop.json'),JSON.stringify(desktopManifest))
  assert.deepEqual(await (await fetch(desktop,{headers})).json(),{release:desktopManifest,plugin:release})
  assert.deepEqual(await (await fetch(updater,desktopGrant)).json(),{release:desktopManifest})
  const vaultDownload = await fetch(updater+'/'+desktopFile,desktopGrant)
  assert.equal(vaultDownload.status,200)
  assert.match(vaultDownload.headers.get('cache-control'),/private, no-store/)
  assert.equal(digest(Buffer.from(await vaultDownload.arrayBuffer())),desktopManifest.sha256)
  if (process.env.VA_HARNESS_DIR) {
    const {updateRequest} = await import(pathToFileURL(join(process.env.VA_HARNESS_DIR,'dist/desktop/update-transport.js')).href)
    const signal = AbortSignal.timeout(30_000)
    const lookup = await updateRequest(origin,fingerprint,vahToken,signal)
    assert.deepEqual(await lookup.json(),{release:desktopManifest})
    const download = await updateRequest(origin,fingerprint,vahToken,signal,desktopFile)
    assert.equal(digest(Buffer.from(await download.arrayBuffer())),desktopManifest.sha256)
    await assert.rejects(updateRequest(origin,'0'.repeat(64),vahToken,signal),{code:'UPDATE_PIN'})
  }
  revoked = true
  assert.equal((await fetch(updater,desktopGrant)).status,401)
  assert.equal((await fetch(updater+'/'+desktopFile,desktopGrant)).status,401)
  revoked = false
  const desktopResponse=await fetch(desktopUrl,{headers})
  assert.equal(desktopResponse.status,200)
  assert.equal(desktopResponse.headers.get('content-type'),'application/zip')
  assert.equal(desktopResponse.headers.get('content-disposition'),'attachment; filename="'+desktopFile+'"')
  assert.match(desktopResponse.headers.get('cache-control'),/no-store/)
  assert.equal(digest(Buffer.from(await desktopResponse.arrayBuffer())),desktopManifest.sha256)
  assert.equal((await fetch(desktopUrl.replace('b2','b1'),{headers})).status,404)
  writeFileSync(join(f.env.VACP_AGENT_PLUGIN_DIR,desktopFile),Buffer.alloc(contents.length))
  assert.equal((await fetch(updater+'/'+desktopFile,desktopGrant)).status,404)
  assert.equal((await fetch(desktopUrl,{headers})).status,404)
  writeFileSync(join(f.env.VACP_AGENT_PLUGIN_DIR,desktopFile),contents)
  const published=origin+'/api/v1/pairing/va-harness/releases/'+release.version
  assert.deepEqual(await (await fetch(published)).json(),{release:{
    version:release.version,build:release.build,sha256:release.sha256,
  }})
  const endpoint=base+'/va-harness/versions/'+release.version
  assert.equal((await fetch(endpoint+'/download')).status,401)
  const link=await (await fetch(endpoint+'/install-link',{method:'POST',headers})).json()
  assert.equal(link.origin,origin)
  const signed=await fetch(new URL(link.path,link.origin))
  assert.equal(signed.status,200)
  const archive=Buffer.from(await signed.arrayBuffer())
  assert.equal(digest(archive),release.sha256)
  assert.equal(digest(Buffer.from(await (await fetch(base+'/va-harness/download',{headers})).arrayBuffer())),release.sha256)
  const staging=join(f.root,'vah')
  mkdirSync(staging)
  const bundle=join(staging,release.filename)
  writeFileSync(bundle,archive)
  execFileSync('tar',['-xzf',bundle,'-C',staging])
  const installed=join(staging,'package')
  const manifest=JSON.parse(readFileSync(join(installed,'vah-plugin.json'),'utf8'))
  assert.deepEqual(readdirSync(installed).sort(),['LICENSE','chat.mjs','client.mjs','index.mjs','package.json','transport.mjs','vah-plugin.json'])
  assert.deepEqual(manifest.deployment,{origin,fingerprint})
  assert.equal(manifest.version,release.version)
  assert.equal(manifest.build,release.build)
  assert.equal(JSON.parse(readFileSync(join(installed,'package.json'),'utf8')).vacpBuild,release.build)
  const vahModule=await import(pathToFileURL(join(installed,'index.mjs')).href)
  assert.equal(typeof vahModule.default.chat,'function')
  const ctx={deployment:manifest.deployment,version:manifest.version,build:manifest.build,signal:AbortSignal.timeout(10000),
    notice(){},getSecret(){},onClose(fn){cleanups.push(fn)},readSecret:async()=>'synthetic',
    fail(code,message){throw Object.assign(Error(message),{code})}}
  const login=['login','--email','reader@example.test']
  assert.equal((await vahModule.default.command(['source'],ctx)).data.server,origin)
  await assert.rejects(vahModule.default.command(login,ctx),{code:'VACP_AUTH_FAILED'})
  assert.deepEqual(loginHits,['va-harness'])
  await assert.rejects(vahModule.default.command([...login,'--server','http://other.example.test'],ctx),{code:'VACP_PIN_REQUIRED'})
  await assert.rejects(vahModule.default.command([...login,'--fingerprint','0'.repeat(64)],ctx),{code:'VACP_PIN'})
  assert.deepEqual(loginHits,['va-harness'])
  // A stale package without an active receipt must not be served via a previously issued link.
  writeFileSync(join(f.env.VACP_AGENT_PLUGIN_DIR,release.filename+'.'+release.sha256+'.pairing.json'),JSON.stringify({
    origin:'https://other.example.test',fingerprint,sha256:release.sha256,build:release.build,
  }))
  assert.equal((await fetch(new URL(link.path,link.origin))).status,404)
  assert.deepEqual(await (await fetch(published)).json(),{release:null})
  assert.equal((await fetch(desktopUrl,{headers})).status,404)
  assert.deepEqual(await (await fetch(desktop,{headers})).json(),{release:null,plugin:null})
  assert.equal((await fetch(endpoint+'/download',{headers})).status,404)
  assert.equal((await (await fetch(base,{headers})).json()).find(p=>p.id==='va-harness').available,false)
  const preview=await fetch(origin+'/api/v1/pairing/dsh/releases/0.0.1')
  assert.equal(preview.status,200)
  assert.deepEqual(await preview.json(),{release:{version:'0.0.1',build:catalog.releases[0].build}})
  const grant = await (await fetch(base+'/dsh/versions/0.0.1/install-link',{method:'POST',headers})).json()
  assert.equal(grant.origin,origin)
  const download = await fetch(new URL(grant.path,grant.origin))
  assert.equal(download.status,200)
  const downloaded = Buffer.from(await download.arrayBuffer())
  assert.equal(digest(downloaded),catalog.releases[0].sha256)
  const path = join(f.root,'download.tgz')
  writeFileSync(path,downloaded)
  execFileSync('tar',['-xzf',path,'-C',f.root])
  assert.equal(JSON.parse(readFileSync(join(f.root,'package','package.json'),'utf8')).vacpBuild,catalog.releases[0].build)
  const pkg = await import(pathToFileURL(join(f.root,'package','encrypted-transport.js')).href)
  assert.equal(pkg.presetVacpAddress,origin)
  assert.deepEqual(pkg.transportConfig(origin+'/'),{address:origin,fingerprint,routeMode:'auto'})
  assert.equal(parsePairing(readFileSync(f.pairing,'utf8')).fingerprint,fingerprint)
  for (const other of [origin.replace('127.0.0.1','localhost'),origin.replace('http:','https:'), 'http://127.0.0.1:1']) {
    assert.throws(() => pkg.transportConfig(other), /fingerprint/)
    assert.equal(pkg.transportConfig(other,fingerprint).fingerprint,fingerprint)
  }
  const tunnel = await pkg.startEncryptedTransport(pkg.transportConfig(origin))
  cleanups.push(() => tunnel.close())
  assert.equal((await fetch(tunnel.address+'/health/live')).status,200)
  const wrong = await pkg.startEncryptedTransport(pkg.transportConfig(origin, '0'.repeat(64)))
  cleanups.push(() => wrong.close())
  const mismatch=await fetch(wrong.address+'/health/live',{signal:AbortSignal.timeout(5000)})
  assert.equal(mismatch.status,502)
  assert.match((await mismatch.json()).message,/指纹不匹配/)
  assert.equal(protectedRequests,1)

  const proxy=createServer()
  let allowProxy=false,connects=0
  proxy.on('connect',(_request,socket,head)=>{
    connects++
    if (!allowProxy) return socket.destroy()
    const upstream=connect(ingress.address().port,'127.0.0.1',()=>{
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      upstream.write(head)
      socket.pipe(upstream).pipe(socket)
    })
    upstream.on('error',()=>socket.destroy())
    socket.on('error',()=>upstream.destroy())
    socket.on('close',()=>upstream.destroy())
  })
  proxy.listen(0,'127.0.0.1')
  await once(proxy,'listening')
  cleanups.push(()=>proxy.close())
  const savedProxy=process.env.http_proxy
  process.env.http_proxy='http://127.0.0.1:'+proxy.address().port
  t.after(()=>{if(savedProxy===undefined)delete process.env.http_proxy;else process.env.http_proxy=savedProxy})
  const open=async(pin,mode)=>{
    const bridge=await pkg.startEncryptedTransport(pkg.transportConfig(origin,pin,mode))
    cleanups.push(()=>bridge.close())
    return bridge.address
  }
  const submit=address=>fetch(address+'/probe-login',{method:'POST',headers:{connection:'close'}})
  const onlyProxy=await open(fingerprint,'proxy')
  assert.equal((await submit(onlyProxy)).status,502)
  assert.ok(connects>0)
  assert.equal(submissions,0)
  allowProxy=true
  assert.equal((await submit(onlyProxy)).status,401)
  assert.equal(submissions,1)
  const viaProxyMismatch=await submit(await open('0'.repeat(64),'proxy'))
  assert.match((await viaProxyMismatch.json()).message,/指纹不匹配/)
  assert.equal(submissions,1)

  // Simulate a host dispatcher that resets its WebSocket upgrades. Direct traffic uses the packaged runtime.
  let hostAttempts=0
  const NativeSocket=globalThis.WebSocket
  t.mock.method(globalThis,'WebSocket',class extends NativeSocket {
    constructor() { super('ws://127.0.0.1:'+proxy.address().port); hostAttempts++ }
  })
  proxy.on('upgrade',(_req,socket)=>socket.destroy())
  const auto=await open(fingerprint,'auto')
  assert.equal((await submit(auto)).status,401)
  assert.equal((await submit(auto)).status,401)
  assert.equal(hostAttempts,1)
  assert.equal(submissions,3)
  const viaDirectMismatch=await submit(await open('0'.repeat(64),'auto'))
  assert.match((await viaDirectMismatch.json()).message,/指纹不匹配/)
  assert.equal(submissions,3)
  // Updating PEM files on disk does not change the identity advertised by the running listener.
  writeFileSync(join(f.env.VACP_DEPLOY_DIR,'tls','cert.pem'),'replaced on disk')
  assert.equal(await (await fetch(origin+'/api/v1/pairing/dsh/certificate.pem')).text(),pem)
})
