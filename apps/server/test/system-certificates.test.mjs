import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { connect } from 'node:tls'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createWebSocketStream, WebSocket } from 'ws'
import { startEncryptedTransport } from '../../../plugins/dsh/encrypted-transport.js'

const digest=data=>createHash('sha256').update(data).digest('hex')
const apiEntry=fileURLToPath(new URL('../dist/main.js',import.meta.url))
const openssl=process.env.VACP_OPENSSL_BIN || 'openssl'

test('administrator bootstraps, previews and rotates the live pairing certificate', {
  skip:!process.env.VACP_TEST_DATABASE_URL, timeout:90000,
}, async t=>{
  const db=new pg.Client({connectionString:process.env.VACP_TEST_DATABASE_URL})
  await db.connect()
  const schema='vacp_cert_test_'+randomBytes(8).toString('hex')
  const dbUrl=new URL(process.env.VACP_TEST_DATABASE_URL)
  dbUrl.searchParams.set('options','-csearch_path='+schema)
  await db.query('CREATE SCHEMA '+schema)
  const root=await mkdtemp(join(tmpdir(),'vacp-cert-system-'))
  const probe=createServer()
  probe.listen(0,'127.0.0.1');await once(probe,'listening')
  const port=probe.address().port
  await new Promise(resolve=>probe.close(resolve))
  const origin='http://127.0.0.1:'+port
  const state=join(root,'state'), base=origin+'/api/v1/'
  const env={...process.env,NODE_ENV:'test',DATABASE_URL:dbUrl.href,VACP_PUBLIC_ORIGIN:origin,WEB_ORIGIN:origin,
    VACP_DEPLOY_DIR:state,VACP_AGENT_PLUGIN_DIR:join(root,'releases'),VACP_SCAN_EXCHANGE:join(root,'scan'),
    VACP_SERVER_PORT:String(port),VACP_DSH_TLS_CERT:join(root,'cert.pem'),VACP_DSH_TLS_KEY:join(root,'key.pem')}
  for (const key of ['VACP_MOBILE_TLS_CERT','VACP_MOBILE_TLS_KEY','VACP_DSH_TLS_FORWARD_PORT','VACP_BOOTSTRAP_TOKEN_SHA256']) delete env[key]
  let child
  async function stop() {
    if (child && child.exitCode===null && child.signalCode===null) {
      const ended=once(child,'exit')
      child.kill();await ended
    }
  }
  t.after(async()=>{
    await stop()
    await db.query('DROP SCHEMA '+schema+' CASCADE')
    await db.end()
    await rm(root,{recursive:true,force:true})
  })
  async function boot() {
    child=spawn(process.execPath,[apiEntry],{env,windowsHide:true,stdio:'ignore'})
    for (let i=0;i<100;i++) {
      assert.equal(child.exitCode,null,'The API must boot with unusable TLS material')
      if (await fetch(origin+'/health/ready').then(r=>r.ok,()=>false)) return
      await delay(75)
    }
    assert.fail('Isolated API did not become ready')
  }
  const call=(route,method='GET',cookie,body)=>fetch(base+route,{method,
    headers:{origin,'content-type':'application/json',...(cookie?{cookie}:{})},
    body:body===undefined ? undefined : JSON.stringify(body)})
  async function account(email) {
    const creds={email,password:randomBytes(16).toString('hex')}
    assert.equal((await call('auth/register','POST',undefined,creds)).status,201)
    const login=await call('auth/login','POST',undefined,creds)
    assert.equal(login.status,200)
    return login.headers.get('set-cookie').split(';')[0]
  }
  await boot()
  const owner=await account('admin@example.test'), member=await account('member@example.test')
  const statusPath='system/certificates'
  const read=async()=>(await call(statusPath,'GET',owner)).json()
  const preview=async revision=>{
    const r=await call(statusPath+'/preview','POST',owner,{source:'generate',origin,revision})
    assert.equal(r.status,201,await r.clone().text())
    const out=await r.json()
    assert.doesNotMatch(JSON.stringify(out),/PRIVATE KEY/)
    return out
  }
  const enable=(draft,actor=owner)=>call(statusPath+'/active','PUT',actor,{id:draft.id})
  assert.equal((await read()).state,'missing')
  assert.equal((await call(statusPath)).status,401)
  for (const [path,method] of [[statusPath,'GET'],[statusPath+'/preview','POST'],[statusPath+'/active','PUT']]) {
    assert.equal((await call(path,method,member,method==='GET'?undefined:{})).status,403)
  }
  const pem=()=>fetch(base+'pairing/dsh/certificate.pem')
  assert.equal((await pem()).status,404)
  await stop()
  await writeFile(env.VACP_DSH_TLS_CERT,'broken certificate')
  await writeFile(env.VACP_DSH_TLS_KEY,'broken key')
  await boot()
  assert.equal((await read()).state,'invalid')
  await stop()
  execFileSync(openssl,['req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes','-subj','/CN=expired',
    '-keyout','key.pem','-out','request.csr'],{cwd:root,stdio:'pipe'})
  execFileSync(openssl,['x509','-req','-in','request.csr','-signkey','key.pem','-days','0','-out','cert.pem'],{cwd:root,stdio:'pipe'})
  await boot()
  const expired=await read()
  assert.equal(expired.state,'expired')
  const room=await (await call('workspaces','POST',owner,{name:'certificate test'})).json()
  const market='workspaces/'+room.id+'/agent-plugins'
  assert.equal((await call(market+'/dsh/versions/0.0.1/install-link','POST',owner,{})).status,503)
  const expiredDraft=await preview(expired.revision)
  const meta=join(state,'drafts',expiredDraft.id,'draft.json')
  const expiredMeta=JSON.parse(await readFile(meta,'utf8'))
  await writeFile(meta,JSON.stringify({...expiredMeta,expiresAt:Date.now()-1}))
  assert.equal((await enable(expiredDraft)).status,409)
  const candidates=await Promise.all([preview(expired.revision),preview(expired.revision)])
  const other=(await (await call('auth/me','GET',member)).json()).id
  assert.equal((await call('system/users/'+other+'/role','PUT',owner,{role:'super_admin'})).status,200)
  assert.equal((await enable(candidates[0],member)).status,404,'a preview belongs to the administrator who created it')
  assert.equal((await pem()).status,404,'preview must not enable the candidate')
  const commits=await Promise.all(candidates.map(d=>enable(d)))
  assert.deepEqual(commits.map(r=>r.status).sort(),[200,409])
  const first=candidates[commits.findIndex(r=>r.status===200)]
  assert.equal((await enable(first)).status,200,'activation is idempotent')
  const active=await read()
  assert.equal(active.state,'valid')
  assert.equal(active.certificate.fingerprint,first.certificate.fingerprint)
  async function verifyPin(pin) {
    const tunnel=await startEncryptedTransport({address:origin,fingerprint:pin})
    try { assert.equal((await fetch(tunnel.address+'/health/ready',{signal:AbortSignal.timeout(4000)})).status,200) }
    finally { tunnel.close() }
  }
  await verifyPin(active.certificate.fingerprint)
  const replacement=await preview(active.revision)
  const blocked=join(state,'drafts',replacement.id,'vacp-plugin-dsh-0.0.1.tgz')
  await mkdir(blocked)
  assert.equal((await enable(replacement)).status,503)
  assert.equal((await read()).revision,active.revision)
  await verifyPin(active.certificate.fingerprint)
  await rm(blocked,{recursive:true})
  assert.equal((await enable(replacement)).status,200)
  const pin=replacement.certificate.fingerprint
  assert.notEqual(pin,active.certificate.fingerprint)
  await assert.rejects(verifyPin(active.certificate.fingerprint))
  await verifyPin(pin)
  assert.equal(digest(new X509Certificate(await (await pem()).text()).raw),pin)
  const mobile=await (await call(market+'/apps/android','GET',owner)).json()
  assert.equal(mobile.pairing.fingerprint,pin)
  const ws=new WebSocket(origin.replace('http:','ws:')+'/api/v1/mobile/secure')
  await once(ws,'open')
  const socket=connect({socket:createWebSocketStream(ws),minVersion:'TLSv1.3',rejectUnauthorized:false})
  await once(socket,'secureConnect')
  assert.equal(digest(socket.getPeerCertificate().raw),pin)
  socket.destroy();ws.terminate()
  const grant=await (await call(market+'/dsh/versions/0.0.1/install-link','POST',owner,{})).json()
  const tgz=join(root,'download.tgz')
  await writeFile(tgz,Buffer.from(await (await fetch(new URL(grant.path,grant.origin))).arrayBuffer()))
  const manifest=JSON.parse(execFileSync('tar',['-xOf',tgz,'package/package.json'],{encoding:'utf8'}))
  assert.deepEqual(manifest.vacpDeployment,{origin,fingerprint:pin})
  await stop();await boot()
  assert.equal((await read()).revision,replacement.id)
  await verifyPin(pin)
  assert.equal((await readFile(env.VACP_DSH_TLS_CERT,'utf8')).includes('CERTIFICATE'),true)
  assert.equal(digest(new X509Certificate(await readFile(env.VACP_DSH_TLS_CERT)).raw),expired.certificate.fingerprint)
  const disk=join(state,'generations',replacement.id,'cert.pem')
  await rm(disk)
  assert.equal((await read()).storageIssue,'missing')
  assert.equal(digest(new X509Certificate(await (await pem()).text()).raw),pin,'the active handshake and published PEM still agree')
})
