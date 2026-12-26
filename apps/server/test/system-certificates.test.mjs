import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { connect } from 'node:tls'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { createWebSocketStream, WebSocket } from 'ws'
import { startEncryptedTransport } from '../../../plugins/dsh/encrypted-transport.js'
import { openConsoleBridge } from '../../../plugins/dsh/console-bridge.js'

const digest=data=>createHash('sha256').update(data).digest('hex')
const apiEntry=fileURLToPath(new URL('../dist/main.js',import.meta.url))
const openssl=process.env.VACP_OPENSSL_BIN || 'openssl'

test('isolated API validates certificate rotation, Android releases and Team message retries', {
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
  const mcp=createHttpServer(async (req,res)=>{
    if (req.headers.authorization!=='Bearer fixture-secret') {res.writeHead(401).end();return}
    if (req.method==='DELETE') {res.writeHead(204).end();return}
    let body=''
    for await (const chunk of req) body+=chunk
    const message=JSON.parse(body)
    if (message.method==='notifications/initialized') {res.writeHead(202).end();return}
    if (message.method!=='initialize' && req.headers['mcp-session-id']!=='test-mcp-session') {res.writeHead(400).end();return}
    const result=message.method==='initialize'
      ? {protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'Fixture',version:'1'}}
      : message.method==='tools/list' ? {tools:[{name:'echo',inputSchema:{type:'object'}}]}
        : {content:[{type:'text',text:message.params.arguments.text}]}
    const payload=JSON.stringify({jsonrpc:'2.0',id:message.id,result})
    if (message.method==='tools/call') {
      res.writeHead(200,{'Content-Type':'text/event-stream'}).end('data: '+payload+'\n\n')
    } else res.writeHead(200,{'Content-Type':'application/json','Mcp-Session-Id':'test-mcp-session'}).end(payload)
  })
  mcp.listen(0,'127.0.0.1');await once(mcp,'listening')
  const mcpOrigin='http://127.0.0.1:'+mcp.address().port
  t.after(()=>new Promise(resolve=>mcp.close(resolve)))
  const state=join(root,'state'), base=origin+'/api/v1/'
  const env={...process.env,NODE_ENV:'test',DATABASE_URL:dbUrl.href,VACP_PUBLIC_ORIGIN:origin,WEB_ORIGIN:origin,
    VACP_DEPLOY_DIR:state,VACP_AGENT_PLUGIN_DIR:join(root,'releases'),VACP_SCAN_EXCHANGE:join(root,'scan'),
    VACP_SERVER_PORT:String(port),VACP_DSH_TLS_CERT:join(root,'cert.pem'),VACP_DSH_TLS_KEY:join(root,'key.pem')}
  for (const key of ['VACP_MOBILE_TLS_CERT','VACP_MOBILE_TLS_KEY','VACP_DSH_TLS_FORWARD_PORT','VACP_BOOTSTRAP_TOKEN_SHA256']) delete env[key]
  env.VACP_MOBILE_HTTPS_ORIGIN = origin.replace('http:','https:')
  env.VACP_MCP_ALLOWED_ORIGINS=mcpOrigin
  env.VACP_MCP_ENCRYPTION_KEY=randomBytes(32).toString('hex')
  env.VACP_TEAM_FILE_CACHE_MIB='1'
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
  const passwords=new Map()
  async function account(email) {
    const creds={email,password:randomBytes(16).toString('hex')}
    passwords.set(email,creds.password)
    assert.equal((await call('auth/register','POST',undefined,creds)).status,201)
    const login=await call('auth/login','POST',undefined,creds)
    assert.equal(login.status,200)
    return login.headers.get('set-cookie').split(';')[0]
  }
  await boot()
  const owner=await account('admin@example.test'), member=await account('member@example.test')
  for(const email of ['admin@example.test','member@example.test']){
    const auth=await fetch(base+'mobile/auth/login',{method:'POST',headers:{'x-forwarded-proto':'https','content-type':'application/json'},body:JSON.stringify({email,password:passwords.get(email),device:'Android fixture'})})
    assert.equal(auth.status,200)
    const {access}=await auth.json()
    assert.equal((await fetch(base+'mobile/app/auth/me',{headers:{'x-forwarded-proto':'https',authorization:'Bearer '+access}})).status,200)
  }
  const connectedApps=async(cookie)=>(await (await call('app-connections','GET',cookie)).json()).map(item=>item.email).sort()
  assert.equal((await call('app-connections')).status,401)
  assert.deepEqual(await connectedApps(member),['member@example.test'])
  assert.deepEqual(await connectedApps(owner),['admin@example.test','member@example.test'])
  await db.query(`UPDATE ${schema}.vacp_mobile_sessions SET connected_at=now()-interval '66 seconds'`)
  assert.deepEqual(await connectedApps(owner),[])
  const updateSettings='system/settings/android-updates'
  const updatePath='mobile/updates/android'
  const mobileUpdate=(suffix='')=>fetch(base+updatePath+suffix,{headers:{'x-forwarded-proto':'https'}})
  const apk='vacp-android-0.0.1.apk'
  const bytes=Buffer.from('isolated APK fixture')
  const update={version:'0.0.1',versionCode:2,sha256:digest(bytes),notes:'更新说明'}
  await mkdir(env.VACP_AGENT_PLUGIN_DIR,{recursive:true})
  await writeFile(join(env.VACP_AGENT_PLUGIN_DIR,apk),bytes)
  await writeFile(join(env.VACP_AGENT_PLUGIN_DIR,'android-update.json'),JSON.stringify(update))
  assert.deepEqual(await (await call(updateSettings,'GET',owner)).json(),{enabled:false})
  assert.equal((await call(updateSettings,'PUT',member,{enabled:true})).status,403)
  assert.equal((await call(updateSettings,'PUT',owner,{enabled:'true'})).status,400)
  assert.deepEqual(await (await mobileUpdate()).json(),{enabled:false,release:null})
  assert.equal((await mobileUpdate('/'+apk)).status,404)
  assert.equal((await call(updateSettings,'PUT',owner,{enabled:true})).status,200)
  assert.equal((await fetch(base+updatePath)).status,404)
  assert.deepEqual(await (await mobileUpdate()).json(),{enabled:true,release:{...update,filename:apk}})
  assert.deepEqual(Buffer.from(await (await mobileUpdate('/'+apk)).arrayBuffer()),bytes)
  assert.equal((await mobileUpdate('/vacp-android-0.0.2.apk')).status,404)
  assert.equal((await call(updateSettings,'PUT',owner,{enabled:false})).status,200)
  assert.deepEqual(await (await mobileUpdate()).json(),{enabled:false,release:null})
  const statusPath='system/certificates'
  const read=async()=>(await call(statusPath,'GET',owner)).json()
  const preview=async revision=>{
    const r=await call(statusPath+'/preview','POST',owner,{source:'generate',origin,revision})
    assert.equal(r.status,201,await r.clone().text())
    const out=await r.json()
    assert.doesNotMatch(JSON.stringify(out),/PRIVATE KEY/)
    return out
  }
  const enable=(draft,actor=owner,inheritTrust=false)=>call(statusPath+'/active','PUT',actor,{id:draft.id,inheritTrust})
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
  const workspace='workspaces/'+room.id
  const node=await (await call(workspace+'/mock-nodes','POST',owner,{name:'Retry fixture'})).json()
  const createdTeam=await call(workspace+'/agent-teams/rooms','POST',owner,{kind:'direct',userIds:[],agentIds:[node.id]})
  assert.equal(createdTeam.status,201,await createdTeam.clone().text())
  const team=await createdTeam.json()
  const messages=workspace+'/agent-teams/rooms/'+team.id+'/messages'
  const payload={content:'One execution after retry',clientMessageId:randomUUID()}
  const retried=await Promise.all([call(messages,'POST',owner,payload),call(messages,'POST',owner,payload)])
  assert.deepEqual(retried.map(result=>result.status),[201,201])
  const delivered=await Promise.all(retried.map(result=>result.json()))
  assert.deepEqual(delivered[0],delivered[1])
  assert.ok(delivered[0].taskId)
  assert.equal((await (await call(messages,'GET',owner)).json()).length,1)
  assert.equal((await call(messages,'POST',owner,{...payload,content:'Different content'})).status,409)
  await db.query(`UPDATE ${schema}.vacp_mock_nodes SET dsh_team_files=true WHERE id=$1`,[node.id])
  await db.query(`UPDATE ${schema}.vacp_file_relay_settings SET enabled=true`)
  const attachment={content:'Cache test',clientMessageId:randomUUID(),files:[{name:'note.txt',data:Buffer.from('hello').toString('base64')}]}
  const posted=await call(messages,'POST',owner,attachment)
  assert.equal(posted.status,201,await posted.clone().text())
  const {id:messageId}=await posted.json()
  assert.equal((await call(messages,'POST',owner,attachment)).status,201)
  const {rows:[file]}=await db.query(`SELECT id,cached_bytes FROM ${schema}.vacp_team_files WHERE message_id=$1`,[messageId])
  assert.equal(file.cached_bytes,5)
  const path=workspace+'/agent-teams/rooms/'+team.id+'/files/'+file.id
  assert.equal(await (await call(path,'GET',owner)).text(),'hello')
  await db.query(`UPDATE ${schema}.vacp_team_file_cache SET payload=convert_to(repeat('a',1048576),'UTF8') WHERE file_id=$1`,[file.id])
  const cachePath='system/settings/file-cache'
  assert.equal((await call(cachePath,'GET',member)).status,403)
  const cacheSpace=await (await call('workspaces','POST',owner,{name:'Other cache'})).json()
  assert.equal((await call(cachePath+'/'+cacheSpace.id,'PUT',owner,{quotaMiB:8,ttlHours:6})).status,200)
  const usage=await (await call(cachePath,'GET',owner)).json()
  assert.equal(usage.find(r=>r.id===room.id).usedBytes,1048576)
  const otherUsage=usage.find(r=>r.id===cacheSpace.id)
  assert.deepEqual([otherUsage.quotaMiB,otherUsage.ttlHours,otherUsage.usedBytes],[8,6,0])
  const next={...attachment,clientMessageId:randomUUID()}
  assert.equal((await call(messages,'POST',owner,next)).status,503)
  await db.query(`UPDATE ${schema}.vacp_team_file_cache SET expires_at=now() WHERE file_id=$1`,[file.id])
  assert.equal((await call(path,'GET',owner)).status,410)
  assert.equal((await call(messages,'POST',owner,next)).status,201)
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM ${schema}.vacp_team_file_cache`)).rows[0].n,1)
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
  assert.equal((await call('system/users/'+other+'/role','PUT',owner,{role:'user'})).status,200)
  assert.equal((await pem()).status,404,'preview must not enable the candidate')
  const commits=await Promise.all(candidates.map(d=>enable(d)))
  assert.deepEqual(commits.map(r=>r.status).sort(),[200,409])
  const first=candidates[commits.findIndex(r=>r.status===200)]
  assert.equal((await enable(first)).status,200,'activation is idempotent')
  const active=await read()
  assert.equal(active.state,'valid')
  assert.equal(active.certificate.fingerprint,first.certificate.fingerprint)
  async function verifyVahDownload(fingerprint) {
    const catalog=await (await call(market,'GET',owner)).json()
    const vah=catalog.find(plugin=>plugin.id==='va-harness')
    assert.equal(vah.available,true)
    assert.equal(vah.releases[0].presetOrigin,origin)
    assert.equal(vah.certificate.fingerprint,fingerprint)
    const response=await call(market+'/va-harness/download','GET',owner)
    assert.equal(response.status,200)
    const bytes=Buffer.from(await response.arrayBuffer())
    assert.equal(digest(bytes),vah.releases[0].sha256)
    const path=join(root,'download-vah.tgz')
    await writeFile(path,bytes)
    const manifest=JSON.parse(execFileSync('tar',['-xOf',path,'package/vah-plugin.json'],{encoding:'utf8'}))
    assert.deepEqual(manifest.deployment,{origin,fingerprint})
    return vah.releases[0].sha256
  }
  const firstVah=await verifyVahDownload(active.certificate.fingerprint)
  async function verifyPin(pin) {
    const tunnel=await startEncryptedTransport({address:origin,fingerprint:pin})
    try { assert.equal((await fetch(tunnel.address+'/health/ready',{signal:AbortSignal.timeout(4000)})).status,200) }
    finally { tunnel.close() }
  }
  await verifyPin(active.certificate.fingerprint)
  const consoleTunnel=await startEncryptedTransport({address:origin,fingerprint:active.certificate.fingerprint})
  try {
    const {createVacpClient}=await import('../../../plugins/dsh/account-client.js')
    const client=createVacpClient(consoleTunnel.address)
    const email='admin@example.test'
    const auth=await client.login({email,password:passwords.get(email),device:'DSH Desktop',version:'0.0.1',console:true})
    const bridge=await openConsoleBridge(consoleTunnel.address,await client.consoleSession(auth.accountToken,auth.consoleGrant))
    try {
      const index=await fetch(bridge.origin+'/?view=dsh-console&sso=1',{headers:{'X-VACP-Launch':bridge.launch}})
      assert.equal(index.status,200)
      const script=(await index.text()).match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
      assert.ok(script)
      const headers={cookie:index.headers.get('set-cookie').split(';')[0]}
      const original=await fetch(base+'dsh-console/'+script.split('/').at(-1))
      assert.equal(original.status,200)
      const expected=digest(Buffer.from(await original.arrayBuffer()))
      // Each bridge request closes its upstream HTTP connection after the response.
      // Check the last TLS records too, including concurrent WebView asset loads.
      await Promise.all(Array.from({length:4},async ()=>{
        const asset=await fetch(bridge.origin+script,{headers})
        assert.equal(asset.status,200)
        assert.equal(digest(Buffer.from(await asset.arrayBuffer())),expected)
      }))
      const me=()=>fetch(bridge.origin+'/api/v1/auth/me',{headers})
      assert.equal((await (await me()).json()).email,email)
      await client.logout(auth.accountToken)
      assert.equal((await me()).status,401)
    } finally {bridge.close()}
  } finally {consoleTunnel.close()}
  const replacement=await preview(active.revision)
  const blocked=join(state,'drafts',replacement.id,'vacp-plugin-dsh-0.0.1.tgz')
  await mkdir(blocked)
  assert.equal((await enable(replacement)).status,503)
  assert.equal((await read()).revision,active.revision)
  await verifyPin(active.certificate.fingerprint)
  await rm(blocked,{recursive:true})
  assert.equal((await enable(replacement,owner,true)).status,200)
  const pin=replacement.certificate.fingerprint
  assert.notEqual(pin,active.certificate.fingerprint)
  const skillId=randomUUID(), releaseId=randomUUID(), content='Test approved Skill'
  await db.query(`INSERT INTO ${schema}.vacp_skills(id,workspace_id,name,description,content) VALUES ($1,$2,'Fixture','test skill',$3)`, [skillId,room.id,content])
  await db.query(`INSERT INTO ${schema}.vacp_skill_releases(id,skill_id,version,name,description,content,review_status,digest)
    VALUES ($1,$2,'1.0.0','Fixture','test skill',$3,'approved',$4)`,[releaseId,skillId,content,digest(content)])
  await db.query(`INSERT INTO ${schema}.vacp_skill_installs(workspace_id,release_id) VALUES ($1,$2)`,[room.id,releaseId])
  const addedMcp=await call(workspace+'/mcp','POST',owner,{name:'Fixture MCP',endpoint:mcpOrigin+'/mcp',auth:'bearer',secret:'fixture-secret',enabled:true})
  assert.equal(addedMcp.status,201,await addedMcp.clone().text())
  const {id:mcpId}=await addedMcp.json()
  const profiles=workspace+'/agent-plugin-profiles/dsh'
  const saveDefaults=(cookie,skillIds,mcpIds)=>call(profiles,'PUT',cookie,{skillIds,mcpIds})
  assert.equal((await saveDefaults(member,[releaseId],[mcpId])).status,404)
  assert.equal((await saveDefaults(owner,[releaseId],[mcpId])).status,200)
  const cli=fileURLToPath(new URL('../../../plugins/dsh/resources-cli.js',import.meta.url))
  const cliEnv={...env,VACP_URL:origin,VACP_FINGERPRINT:pin,VACP_DSH_EMAIL:'admin@example.test'}
  delete cliEnv.VACP_DSH_WORKSPACE_TOKEN
  const windows=process.platform==='win32'
  const headless=join(root,'fake-headless.mjs')
  await writeFile(headless,`if (process.argv.slice(2).join(' ')!=='--profile headless') process.exit(1);
    for await (const chunk of process.stdin) process.stdout.write(chunk)`)
  await writeFile(join(root,windows?'dsh.cmd':'dsh'),
    windows ? '@echo off\r\n"%VACP_DSH_TEST_NODE%" "%VACP_DSH_TEST_CHILD%" %*\r\n'
      : '#!/bin/sh\nexec "$VACP_DSH_TEST_NODE" "$VACP_DSH_TEST_CHILD" "$@"\n',{mode:0o700})
  Object.assign(cliEnv,{PATH:root+delimiter+env.PATH,VACP_DSH_TEST_NODE:process.execPath,VACP_DSH_TEST_CHILD:headless})
  async function runCli(...args) {
    const command=spawn(process.execPath,[cli,...(args[0]==='--dsh-workspace'?args:[room.id,...args])],{env:cliEnv,windowsHide:true,stdio:'pipe'})
    const stdout=[],stderr=[]
    command.stdout.on('data',chunk=>stdout.push(chunk))
    command.stderr.on('data',chunk=>stderr.push(chunk))
    command.stdin.end(passwords.get('admin@example.test')+'\n')
    const [status]=await once(command,'close')
    return {status,stdout:Buffer.concat(stdout).toString(),stderr:Buffer.concat(stderr).toString()}
  }
  const listing=await runCli('resources')
  assert.equal(listing.status,0,listing.stderr)
  assert.deepEqual(JSON.parse(listing.stdout).skills.map(skill=>skill.id),[releaseId])
  assert.equal((await runCli('skill',releaseId)).stdout.trim(),content)
  const headlessRun=await runCli('skill-run',releaseId,'Fixture task')
  assert.equal(headlessRun.status,0,headlessRun.stderr)
  assert.match(headlessRun.stdout,/Fixture task/)
  assert.match(headlessRun.stdout,/Test approved Skill/)
  const mcpTools=await runCli('mcp-list',mcpId)
  assert.equal(mcpTools.status,0,mcpTools.stderr)
  assert.equal(JSON.parse(mcpTools.stdout).tools[0].name,'echo')
  const echoed=await runCli('mcp-call',mcpId,'echo','{"text":"CLI exercised the authenticated MCP"}')
  assert.equal(echoed.status,0,echoed.stderr)
  assert.equal(JSON.parse(echoed.stdout).content[0].text,'CLI exercised the authenticated MCP')
  assert.equal((await saveDefaults(owner,[],[])).status,200)
  assert.equal((await runCli('skill',releaseId)).status,1)
  const search=await runCli('skill','search',releaseId,'--size','1')
  assert.equal(search.status,0,search.stderr)
  const found=JSON.parse(search.stdout)
  assert.deepEqual(found.items.map(row=>[row.id,row.selected]),[[releaseId,false]])
  assert.equal(found.total,1)
  const empty=await runCli('mcp','list','--page','2','--size','1')
  assert.equal(empty.status,0,empty.stderr)
  assert.deepEqual(JSON.parse(empty.stdout).items,[])
  const explicit=await runCli('skill','use',releaseId)
  assert.equal(explicit.status,0,explicit.stderr)
  assert.equal(explicit.stdout.trim(),content)
  const toolUse=await runCli('mcp','use',mcpId,'echo','{"text":"one-time"}')
  assert.equal(toolUse.status,0,toolUse.stderr)
  assert.equal(JSON.parse(toolUse.stdout).content[0].text,'one-time')
  cliEnv.VACP_DSH_PROFILE_DIR=root
  const {writeBinding}=await import('../../../plugins/dsh/resource-bindings.js')
  await writeBinding(root,{serverAddress:origin,email:cliEnv.VACP_DSH_EMAIL},'g',
    {workspace:room.id,skillIds:[releaseId],mcpIds:[]})
  const inSession=async(session,...args)=>{
    const result=await runCli('--dsh-workspace','g','--session',session,...args)
    assert.equal(result.status,0,result.stderr)
    return result.stdout.trim()
  }
  await inSession('a','skill','disable',releaseId)
  await inSession('a','mcp','enable',mcpId)
  const statuses=JSON.parse(await inSession('a','status'))
  assert.equal(statuses.find(row=>row.id===releaseId).selection,'本会话已停用')
  assert.equal(statuses.find(row=>row.id===mcpId).selection,'本会话启用')
  assert.deepEqual(JSON.parse(await inSession('a','resources')).skills,[])
  assert.equal(await inSession('a','skill','use',releaseId),content)
  const inherited=JSON.parse(await inSession('b','status'))
  assert.deepEqual(inherited.map(row=>[row.id,row.selection]),[[releaseId,'工作区默认']])
  const {discoverRotatedPin}=await import('../../../plugins/dsh/encrypted-transport.js')
  assert.equal(await discoverRotatedPin(origin,active.certificate.fingerprint),pin)
  assert.equal(await discoverRotatedPin(origin,'0'.repeat(64)),undefined)
  const rotationPath=join(state,'generations',replacement.id,'dsh-rotation.json')
  const originalProof=await readFile(rotationPath,'utf8')
  await writeFile(rotationPath,JSON.stringify({...JSON.parse(originalProof),to:'1'.repeat(64)}))
  assert.equal(await discoverRotatedPin(origin,active.certificate.fingerprint),undefined,'a modified destination pin fails signature verification')
  await writeFile(rotationPath,originalProof)
  await assert.rejects(verifyPin(active.certificate.fingerprint))
  await verifyPin(pin)
  assert.equal(digest(new X509Certificate(await (await pem()).text()).raw),pin)
  const mobile=await (await call(market+'/apps/android','GET',owner)).json()
  assert.equal(mobile.pairing.fingerprint,pin)
  assert.equal(mobile.release.filename,apk,'the workspace download remains available with automatic updates disabled')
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
  const rotatedVah=await verifyVahDownload(pin)
  assert.notEqual(rotatedVah,firstVah)
  await stop();await boot()
  assert.equal((await read()).revision,replacement.id)
  assert.equal(await verifyVahDownload(pin),rotatedVah)
  assert.equal(await discoverRotatedPin(origin,active.certificate.fingerprint),pin)
  await verifyPin(pin)
  assert.equal((await readFile(env.VACP_DSH_TLS_CERT,'utf8')).includes('CERTIFICATE'),true)
  assert.equal(digest(new X509Certificate(await readFile(env.VACP_DSH_TLS_CERT)).raw),expired.certificate.fingerprint)
  const disk=join(state,'generations',replacement.id,'cert.pem')
  await rm(disk)
  assert.equal((await read()).storageIssue,'missing')
  assert.equal(digest(new X509Certificate(await (await pem()).text()).raw),pin,'the active handshake and published PEM still agree')
})
