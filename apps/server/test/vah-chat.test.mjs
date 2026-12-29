import "reflect-metadata"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomBytes, randomUUID, X509Certificate } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Module } from "@nestjs/common"
import { NestFactory } from "@nestjs/core"
import { FastifyAdapter } from "@nestjs/platform-fastify"
import pg from "pg"

const harness = process.env.VA_HARNESS_DIR
const dbUrl = process.env.VACP_TEST_DATABASE_URL
const plugin = fileURLToPath(new URL("../../../plugins/va-harness", import.meta.url))
const load = path => import(pathToFileURL(join(harness, path)).href)
async function until(read, message, timeout = 18000) {
  const end = Date.now() + timeout
  do {
    const value = await read()
    if (value) return value
    await delay(110)
  } while (Date.now() < end)
  assert.fail(message)
}

test("VAH opt-in chat: paired plugin, Pi, Web and mobile follow the same local session", {
  skip: !dbUrl || !harness, timeout: 180000,
}, async t => {
  const db = new pg.Client({ connectionString: dbUrl })
  await db.connect()
  const schema = "vah_chat_" + randomUUID().replaceAll("-", "")
  await db.query("CREATE SCHEMA " + schema)
  const url = new URL(dbUrl)
  url.searchParams.set("options", "-c search_path=" + schema)
  process.env.DATABASE_URL = url.href
  process.env.VACP_GATEWAY_ENCRYPTION_KEY = randomBytes(32).toString("hex")
  const { migrateIdentity, pool } = await import("../dist/database.js")
  const { IdentityController } = await import("../dist/identity.js")
  const { MobileAuthController } = await import("../dist/mobile-auth.js")
  const { rewriteMobileUrl } = await import("../dist/mobile-access.js")
  const { AgentPluginAccountController } = await import("../dist/agent-plugin-sessions.js")
  const { ModelGatewayAdminController, ModelGatewayController } = await import("../dist/model-gateway.js")
  const { DshConversationsController, installDshConnector } = await import("../dist/dsh-conversations.js")
  const { installEncryptedDshTransport, encryptedDshPath } = await import("../dist/dsh-encrypted-transport.js")
  const { PluginRegistry } = await load("dist/plugins/registry.js")
  const { WorkerClient } = await load("dist/transport/client.js")
  const { fixture } = await load("scripts/support/fixture.mjs")
  const { endpoint } = await load("scripts/support/endpoint.mjs")
  const f = fixture({ repositories: false })
  const upstream = await endpoint(req => {
    const text = JSON.stringify(req.messages.at(-1))
    if (text.includes("hold-this")) return { hold: true }
    return { parts: ["同步回复", text.includes("mobile-question") ? " · App" : " · VAH"] }
  })
  process.env.VACP_GATEWAY_ALLOWED_ORIGINS = new URL(upstream.env.VAH_BASE_URL).origin
  const module = class ChatTest {}
  Module({ controllers: [AgentPluginAccountController, ModelGatewayController, MobileAuthController, DshConversationsController] })(module)
  const app = await NestFactory.create(module, new FastifyAdapter({ rewriteUrl: rewriteMobileUrl }), { logger: false, abortOnError: false })
  const clients = new Set(), streams = new Set()
  let stop, stopTunnel
  t.after(async () => {
    for (const stream of streams) stream.abort()
    await Promise.allSettled([...clients].map(c => c.close()))
    stop?.()
    stopTunnel?.()
    await app.close()
    await upstream.close()
    f.clean()
    await pool.end()
    await db.query("DROP SCHEMA " + schema + " CASCADE")
    await db.end()
  })
  await migrateIdentity()
  const auth = new IdentityController()
  async function createUser(email) {
    const credentials = { email, password: "fixture-" + randomUUID() }
    await auth.register(credentials)
    let cookie
    await auth.login(credentials, { header: (_, value) => { cookie = value.split(";")[0] } })
    return { credentials, headers: { cookie } }
  }
  const owner = await createUser("owner@example.test"), peer = await createUser("peer@example.test")
  const space = (await auth.create(owner, { name: "VACP 演示空间" })).id
  await auth.assign(owner, space, { email: peer.credentials.email, role: "admin" })
  await new ModelGatewayAdminController().createBatch(owner, space, {
    baseUrl: upstream.env.VAH_BASE_URL, upstreamKey: "fixture-" + randomUUID(), defaultAlias: "coding",
    contextWindow: 16384, compactionHeadroomTokens: 1024, maxOutputTokens: 2048,
    models: [{ alias: "coding", upstreamModel: "upstream-demo" }],
  })
  await app.listen(0, "127.0.0.1")
  const origin = await app.getUrl()
  process.env.VACP_MOBILE_HTTPS_ORIGIN = origin.replace("http:", "https:")
  const server = app.getHttpServer()
  stop = installDshConnector(server, [encryptedDshPath])
  let fingerprint
  if (process.env.VACP_OPENSSL_BIN) {
    const cert = join(f.base, "fixture.pem"), key = join(f.base, "fixture.key")
    execFileSync(process.env.VACP_OPENSSL_BIN, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj",
      "/CN=localhost", "-days", "1", "-out", cert, "-keyout", key], { windowsHide: true, stdio: "pipe" })
    process.env.VACP_DSH_TLS_CERT = cert
    process.env.VACP_DSH_TLS_KEY = key
    process.env.VACP_DEPLOY_DIR = join(f.base, "pairing")
    delete process.env.VACP_DSH_TLS_FORWARD_PORT
    stopTunnel = installEncryptedDshTransport(server, Number(new URL(origin).port))
    fingerprint = new X509Certificate(readFileSync(cert)).fingerprint256.replaceAll(":", "").toLowerCase()
  }
  const make = (env = f.env) => {
    const client = new WorkerClient(env)
    clients.add(client)
    return client
  }
  const json = async (path, headers, body, code) => {
    const res = await fetch(origin + "/api/v1/" + path, { headers: { ...headers, "content-type": "application/json" },
      method: body ? "POST" : "GET", body: body && JSON.stringify(body), signal: AbortSignal.timeout(18000) })
    if (code) { assert.equal(res.status, code, path); return }
    assert.ok(res.ok, path + " HTTP " + res.status + (res.ok ? "" : " " + await res.text()))
    return res.json()
  }
  const mobile = { "x-forwarded-proto": "https" }
  const login = await json("mobile/auth/login", mobile, { ...owner.credentials, device: "VAH test Android" })
  mobile.authorization = "Bearer " + login.access
  const web = (path, body, code) => json("agent-conversations/" + path, owner.headers, body, code)
  const android = (path, body, code) => json("mobile/app/agent-conversations/" + path, mobile, body, code)
  const workspace = "workspaces/" + space + "/agent-conversations/"
  const registry = new PluginRegistry(f.home)
  registry.install(plugin)
  const client = make()
  client.onPrompt = p => client.answer(p, owner.credentials.password)
  await client.request("model.info", {})
  await client.request("account.login", { server: origin, email: owner.credentials.email, fingerprint })
  // A grant issued to one client must not be reusable as a different
  // connector. The instance is required even for personal VAH conversations.
  const handle = await registry.open("vacp", new AbortController().signal)
  let token
  try { token = handle.context.getSecret().accountToken } finally { await handle.close() }
  const instance = { instanceId: randomUUID(), hostName: "fixture", version: "0.0.1" }
  async function deniedHello(hello) {
    const socket = new WebSocket(origin.replace("http:", "ws:") + "/api/v1/agent-connector/ws")
    try {
      const code = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(Error("connector did not reject invalid client")), 4500)
        socket.onopen = () => socket.send(JSON.stringify({ type: "hello", v: 1, workspace: "default", ...hello }))
        socket.onclose = event => { clearTimeout(timeout); resolve(event.code) }
        socket.onmessage = () => { clearTimeout(timeout); reject(Error("unexpected access to chat connector")) }
      })
      assert.equal(code, 1008)
    } finally { socket.close() }
  }
  await deniedHello({ token, instance, plugin: "dsh", team: true })
  await deniedHello({ token, instance, plugin: "unknown" })
  await deniedHello({ token, plugin: "va-harness" })
  const dsh = await json("agent-plugin-auth/account/login", {}, { ...peer.credentials, plugin: "dsh",
    device: "Chat test", version: "0.0.1" })
  await deniedHello({ token: dsh.accountToken, plugin: "va-harness", instance })
  const { workspaceId, workspaceRevision } = await client.request("workspace.open", { cwd: f.roots.agent })
  const project = { workspaceId, workspaceRevision }
  const ordinary = await client.request("workspace.open", { workspace: "@chat" })
  const { sessionId } = await client.request("run.start", { ...project, text: "owner-question" })
  await client.request("run.start", { workspaceId: ordinary.workspaceId, workspaceRevision: 1, text: "private-question" })
  const other = make({ ...f.env, ...upstream.env })
  const direct = await other.request("run.start", { ...project, text: "direct-question",
    model: upstream.env.VAH_MODEL, endpoint: upstream.env.VAH_BASE_URL })
  assert.deepEqual(await web("devices"), [])
  const info = await client.request("sync.list", {})
  assert.deepEqual(info.rules, [])
  const rule = { ...project, mode: "write", scope: space, extra: false }
  const upgrades=[]
  const track=req=>upgrades.push(req.url)
  server.on("upgrade",track)
  const selection = await client.request("sync.save", { tag: info.tag, rules: [rule] })
  await assert.rejects(client.request("sync.save", { tag: info.tag, rules: [] }), { code: "SYNC_CHANGED" })
  const device = await until(async () => {
    const [device] = await web("devices")
    const status = await client.request("sync.status", {})
    if (status.error) t.diagnostic(status.error)
    return device
  }, "VAH device did not connect")
  assert.equal(device.plugin, "va-harness")
  server.off("upgrade",track)
  assert.ok(upgrades.includes("/api/v1/agent-connector/ws"))
  assert.equal(device.capabilities.maxLength, 16000)
  assert.equal(device.capabilities.queue, false)
  assert.equal(device.capabilities.attachments, false)
  assert.equal((await json("dsh-conversations/devices", owner.headers))[0].id, device.id)
  assert.equal(device.canContinue, true)
  assert.deepEqual(device.groups.map(g => g.id), [workspaceId])
  assert.equal((await android("devices"))[0].id, device.id)
  assert.deepEqual(await json(workspace + "devices", peer.headers), [])
  const catalogue = "devices/" + device.id + "/catalogue?group=" + workspaceId
  const first = await web(catalogue)
  assert.equal(first.createScope, space)
  assert.deepEqual(first.sessions.map(s => s.id), [sessionId])
  assert.equal(first.sessions[0].writable, true)
  assert.equal(first.sessions[0].files, false)
  assert.ok(!JSON.stringify(first).includes("private-question") && !JSON.stringify(first).includes(f.base))
  const path = workspace + device.id + "/" + sessionId + "/"
  await json(path+"messages",owner.headers,{id:randomUUID(),text:"a".repeat(16001)},400)
  // A legacy DSH connector and VAH can publish the same workspace/session IDs.
  // Only the selected login's catalogue and rights should reach either client.
  const legacy = new WebSocket(origin.replace("http:", "ws:") + "/api/v1/dsh-connector/ws")
  try {
    legacy.onopen = () => legacy.send(JSON.stringify({type:"hello",v:1,workspace:space,
      token:dsh.accountToken,instance:{...instance,instanceId:device.instanceId},files:true}))
    legacy.onmessage = event => {
      if (JSON.parse(event.data).type==="welcome") legacy.send(JSON.stringify({type:"catalog",
        groups:[{id:workspaceId,name:"DSH shared",memberAccess:"read"}],
        sessions:[{id:sessionId,title:"DSH session",updatedAt:1,groups:[workspaceId]}]}))
    }
    const shared=await until(async ()=>(await web("devices")).find(d=>d.plugin==="dsh"),"missing DSH agent")
    assert.equal(shared.instanceId,device.instanceId)
    assert.notEqual(shared.id,device.id)
    assert.equal(shared.capabilities.queue,true)
    assert.equal(shared.capabilities.maxLength,32000)
    assert.equal(shared.capabilities.attachments,true)
    assert.deepEqual((await android("devices")).map(d=>d.plugin).sort(),["dsh","va-harness"])
    const otherCatalogue=await android("devices/"+shared.id+"/catalogue?group="+workspaceId)
    assert.equal(otherCatalogue.sessions[0].title,"DSH session")
    assert.equal(otherCatalogue.sessions[0].writable,false)
    assert.equal((await web(catalogue)).sessions[0].writable,true)
    assert.deepEqual((await json(workspace+"devices",peer.headers)).map(d=>d.plugin),["dsh"])
  } finally { legacy.close() }
  await until(async ()=>(await web("devices")).length===1,"DSH did not disconnect")
  const history = await json(path + "history", owner.headers)
  assert.deepEqual(history.messages.map(m => m.text), ["owner-question", "同步回复 · VAH"])
  assert.deepEqual(await json("mobile/app/" + path + "history", mobile), history)
  await json(path + "history", peer.headers, undefined, 404)
  const insights = new (await import("../dist/conversation-insights.js")).ConversationInsightsController()
  const analyze = actor => insights.analyze(actor, space, { scope: space, device: device.id, group: workspaceId,
    mode: "skill", sessions: [{ id: sessionId }] })
  const { candidates: [draft], truncated } = await analyze(owner)
  assert.equal(truncated, false)
  assert.equal(draft.kind, "skill")
  assert.match(draft.content, /同步回复 · VAH/)
  assert.doesNotMatch(draft.content, /private-question|direct-question/)
  assert.deepEqual(draft.sources.map(s => [s.plugin, s.device, s.group, s.session]),
    [["va-harness", device.id, workspaceId, sessionId]])
  // Workspace administration alone grants no access to another member's VAH.
  await assert.rejects(analyze(peer), error => [403, 404].includes(error.status))
  async function follow(path, headers) {
    const stream = new AbortController()
    streams.add(stream)
    const frames = []
    const res = await fetch(origin + "/api/v1/" + path + "stream", { headers, signal: stream.signal })
    assert.ok(res.ok)
    void (async () => {
      let pending = ""
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        const lines = (pending + chunk).split("\n")
        pending = lines.pop()
        for (const line of lines) if (line.startsWith("data:")) frames.push(JSON.parse(line.slice(5)))
      }
    })().catch(() => {})
    await until(() => frames.find(f => f.type === "snapshot"), "missing SSE snapshot")
    return frames
  }
  const frames = await follow(path, owner.headers)
  const appFrames = await follow("mobile/app/" + path, mobile)
  // Two local windows share a single VACP connection but must both refresh.
  const secondary = make()
  const changes = []
  secondary.onChange = event => changes.push(event)
  await secondary.request("model.info", {})
  const input = { id: randomUUID(), text: "mobile-question" }
  assert.equal((await json("mobile/app/" + path + "messages", mobile, input)).status, "accepted")
  assert.equal((await json(path + "messages", owner.headers, input)).status, "accepted")
  for (const [name,events] of [["Web",frames],["App",appFrames]]) {
    await until(() => {
      const state=events.find(f => f.type==="state" && f.result)
      if (state) assert.equal(state.result,"completed",name+" received "+state.result)
      return state
    }, name+" did not receive completion").catch(error=>{
      t.diagnostic(name+" frames: "+events.map(f=>f.type).join(", ")+", upstream requests: "+upstream.requests.length)
      throw error
    })
  }
  assert.ok(frames.some(f => f.type === "draft" && f.text))
  assert.ok(appFrames.some(f => f.type === "draft" && f.text))
  await until(() => changes.find(e => e.workspaceId === workspaceId && e.sessionId === sessionId), "secondary VAH missed App reply")
  assert.equal((await web("devices")).length, 1)
  const restored = await client.request("session.open", { ...project, sessionId })
  assert.deepEqual(restored.messages.slice(-2).map(m => m.text), ["mobile-question", "同步回复 · App"])
  assert.equal(upstream.requests.length, 4, "idempotent delivery")
  const older = await json("mobile/app/" + path + "history?before=3&rounds=1", mobile)
  assert.deepEqual(older.messages.map(m => m.text), ["owner-question", "同步回复 · VAH"])
  const newChat = { id: randomUUID(), group: workspaceId }
  const create = workspace + device.id + "/sessions"
  const blank = await json(create, owner.headers, newChat)
  assert.equal(blank.blank, true)
  assert.equal((await json(create, owner.headers, newChat)).id, blank.id)
  assert.deepEqual((await client.request("session.open", { ...project, sessionId: blank.id })).messages, [])
  const newPath = workspace + device.id + "/" + blank.id + "/"
  assert.equal((await json(newPath + "messages", owner.headers, { id: randomUUID(), text: "web-question" })).status, "accepted")
  await until(async () => (await json(newPath + "history", owner.headers)).messages.length === 2, "missing new conversation")
  const start = frames.length
  const local = client.request("run.start", { ...project, sessionId, text: "hold-this" })
  await until(() => frames.slice(start).some(f => f.type === "draft" && f.text.includes("生成中")), "missing VAH live draft")
  const preview = await other.request("session.open", { ...project, sessionId })
  assert.equal(preview.info.lastStatus, "running")
  assert.deepEqual(preview.messages, restored.messages, "a second client sees the last committed leaf during generation")
  assert.equal((await json("mobile/app/" + path + "cancel", mobile, {})).status, "accepted")
  await local
  const changed = await client.request("sync.save", { tag: selection.tag, rules: [{ ...rule, extra: true, mode: "read" }] })
  await until(async () => (await android(catalogue)).sessions?.some(s => s.id === direct.sessionId && !s.writable), "extra local session missing")
  assert.equal((await android("devices"))[0].canContinue, false)
  assert.equal((await web("devices"))[0].canContinue, false)
  await json(path + "messages", owner.headers, { id: randomUUID(), text: "denied" }, 403)
  await json("mobile/app/" + path + "cancel", mobile, {}, 403)
  await client.close()
  await until(async () => (await secondary.request("sync.status", {})).online.includes(space) &&
    (await web(catalogue)).sessions?.length === 3, "relay owner failover")
  await secondary.request("sync.save", { tag: changed.tag, rules: [] })
  await until(async () => !(await android("devices")).length, "disable did not withdraw device")
  await json(path + "history", owner.headers, undefined, 404)
  const latest = await secondary.request("sync.list", {})
  await secondary.request("sync.save", { tag: latest.tag, rules: [{ ...rule, scope: "default" }] })
  await until(async () => (await web("devices"))[0]?.scopes[0].id === "default", "personal scope missing")
  await secondary.request("account.logout", {})
  await until(async () => !(await web("devices")).length, "logout did not disconnect")
})
