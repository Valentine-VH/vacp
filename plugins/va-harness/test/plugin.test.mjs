import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { createHash, randomUUID } from "node:crypto"
import plugin from "../index.mjs"
import { client, loginService, service } from "../client.mjs"

function context() {
  return {
    id: "vacp", version: "0.0.1", build: 1, signal: AbortSignal.timeout(10000),
    notice(message) { this.message = message },
    getSecret() { return this.saved }, setSecret(value) { this.saved = structuredClone(value) },
    clearSecret() { this.saved = undefined }, useModel(key) { this.defaultModel = key },
    readSecret() { throw Error("Unexpected password prompt") },
    fail(code, message) { throw Object.assign(Error(message), { code }) },
  }
}

test("Chat selects a same-origin connector after workspace discovery and accepts legacy servers", async t => {
  let modern = false
  const server = createServer((req, res) => {
    if (modern) res.setHeader("X-VACP-Agent-Connector", "1")
    res.end("[]")
  }).listen(0, "127.0.0.1")
  t.after(() => server.close())
  await once(server, "listening")
  const api = await client(context(), { server: "http://127.0.0.1:" + server.address().port })
  for (const enabled of [false, true, false]) {
    modern = enabled
    await api.spaces({ accountToken: "test" })
    assert.equal(api.chatPath, enabled ? "/api/v1/agent-connector/ws" : "/api/v1/dsh-connector/ws")
  }
})

test("only a new personal VAH relay and an explicit server acknowledgement enable approvals", async t => {
  const ctx = context()
  ctx.saved = { v: 1, server: "http://127.0.0.1:45670", user: { id: randomUUID(), email: "owner@example.test" },
    accountToken: "vacp_va_account_" + "a".repeat(43), expiresAt: new Date(Date.now() + 60000).toISOString() }
  const original = globalThis.WebSocket
  t.after(() => { globalThis.WebSocket = original })
  for (const [scope, requested, acknowledged, expected] of [
    ["default", true, true, true], ["default", undefined, true, false],
    ["default", true, undefined, false], ["default", true, "true", false], [randomUUID(), true, true, false],
  ]) {
    let hello, active
    globalThis.WebSocket = class extends EventTarget {
      static OPEN = 1
      readyState = 1
      constructor() {
        super()
        queueMicrotask(() => this.dispatchEvent(new Event("open")))
      }
      send(data) {
        hello = JSON.parse(data)
        const packet = { type: "welcome", v: 1, approvals: acknowledged }
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(packet) }))
      }
      close() {}
    }
    const stop = new AbortController()
    await plugin.chat(ctx).connect({ scope, instanceId: randomUUID(), signal: stop.signal, approvals: requested,
      ready(_send, enabled) { active = enabled; stop.abort() }, receive() {} })
    assert.equal(hello.approvals, scope === "default" && requested ? true : undefined)
    assert.equal(active, expected)
  }
})

test("chat bindings require the same account, origin, space and model even across logins", () => {
  const ctx = context()
  const server = "https://service.example.test", space = randomUUID(), user = randomUUID()
  const ref = "vacp://" + space + "/coding"
  const hash = (identity, model = ref) => createHash("sha256")
    .update(JSON.stringify([model, JSON.stringify(identity)])).digest("hex")
  const token = "vacp_va_account_" + "a".repeat(43)
  ctx.saved = { v: 1, server, user: { id: user, email: "owner@example.test" }, accountToken: token,
    expiresAt: new Date(Date.now()+60000).toISOString() }
  const first = plugin.chat(ctx)
  assert.ok(!JSON.stringify(first).includes(token))
  const binding = hash([server,user,space])
  assert.ok(first.owns(ref,binding,space))
  assert.ok(!first.owns(ref,hash([server,randomUUID(),space]),space))
  assert.ok(!first.owns(ref,hash(["https://another.example.test",user,space]),space))
  assert.ok(!first.owns(ref,hash([server,user,randomUUID()]),space))
  assert.ok(!first.owns(ref,binding,randomUUID()))
  assert.ok(!first.owns(ref+"/another",binding,space))
  ctx.saved = { ...ctx.saved, accountToken: "vacp_va_account_" + "b".repeat(43) }
  const next = plugin.chat(ctx)
  assert.equal(first.key, next.key)
  assert.notEqual(first.session, next.session)
  assert.ok(next.owns(ref,binding,space))
})

test("only trusted service origins accepted; no passwords in arguments", async () => {
  const ctx = context()
  for (const value of ["https://a:b@example.org", "https://example.org/api", "https://example.org?q=1", "file:///test"]) {
    assert.throws(() => service(ctx, value), { code: "VACP_SERVER" })
  }
  assert.equal(service(ctx, "https://vacp.example.org/").server, "https://vacp.example.org")
  assert.equal(service(ctx, "http://localhost:5176").server, "http://localhost:5176")
  await assert.rejects(plugin.command(["login", "--email", "fixture@example.org", "--server", "http://vacp.example.org"], ctx),
    { code: "VACP_PIN_REQUIRED" })
  await assert.rejects(plugin.command(["login", "--password", "not-real"], ctx), { code: "ARGUMENT" })
  assert.equal(ctx.getSecret(), undefined)
})

test("only the exact download origin inherits the preset pin, explicit input never falls back", async () => {
  const ctx = context()
  const pin = "a".repeat(64), other = "b".repeat(64)
  assert.equal((await plugin.command(["source"], ctx)).data.server, null)
  await assert.rejects(plugin.command(["login", "--web"], ctx), { code: "VACP_SERVER" })
  ctx.deployment = { origin: "http://a.example:5777", fingerprint: pin }
  assert.equal((await plugin.command(["source"], ctx)).data.server, ctx.deployment.origin)
  const expected = { server: ctx.deployment.origin, fingerprint: pin }
  assert.deepEqual(loginService(ctx), expected)
  assert.deepEqual(loginService(ctx, "http://A.EXAMPLE:5777/"), expected)
  assert.deepEqual(loginService(ctx, "https://a.example:5777"), { server: "https://a.example:5777", fingerprint: "" })
  for (const url of ["http://a.example:5778", "http://b.example:5777"]) {
    assert.throws(() => loginService(ctx, url), { code: "VACP_PIN_REQUIRED" })
    assert.deepEqual(loginService(ctx, url, other), { server: url, fingerprint: other })
  }
  for (const value of ["", "https://user:pass@b.example", "https://a.example:0", "http://b.example/api", "https://b.example?q=x"]) {
    assert.throws(() => loginService(ctx, value), { code: "VACP_SERVER" })
  }
  assert.throws(() => loginService(ctx, undefined, ""), { code: "VACP_PIN" })
  assert.throws(() => loginService(ctx, "http://b.example", "::::"), { code: "VACP_PIN" })
})

test("login at another origin keeps the active account scoped to that instance across upgrades", async t => {
  const ctx = context()
  const requests = []
  const serve = async name => {
    const server = createServer(async (req, res) => {
      const method = req.url.split("/").pop()
      requests.push([name, method, req.headers.authorization])
      const json = obj => res.setHeader("content-type", "application/json").end(JSON.stringify(obj))
      if (method === "login") return json({ accountToken: "vacp_va_account_" + name.repeat(43),
        expiresAt: new Date(Date.now()+60_000).toISOString(), user: { id: randomUUID(), email:"a@example.test" } })
      if (method === "workspaces") return json([])
      res.writeHead(204).end()
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    t.after(() => { server.closeAllConnections(); server.close() })
    return "http://127.0.0.1:" + server.address().port
  }
  const a = await serve("A"), b = await serve("B")
  ctx.deployment = { origin:a }
  ctx.readSecret = async () => "fake"
  const login = ["login","--email","a@example.test"]
  assert.equal((await plugin.command(login,ctx)).data.server,a)
  await assert.rejects(plugin.command([...login,"--server",b],ctx), { code:"VACP_ALREADY_LOGGED_IN" })
  await assert.rejects(plugin.command([...login,"--server","http://other.example"],ctx), { code:"VACP_ALREADY_LOGGED_IN" })
  assert.ok(requests.every(r => r[0]==="A"))
  ctx.deployment = { origin:b, fingerprint:"f".repeat(64) }
  await plugin.command(["models"],ctx)
  await plugin.command(["logout"],ctx)
  ctx.deployment = { origin:a, fingerprint:"e".repeat(64) }
  assert.equal((await plugin.command([...login,"--server",b],ctx)).data.server,b)
  assert.ok(ctx.message.includes(b))
  assert.equal(ctx.getSecret().fingerprint,"")
  assert.equal((await plugin.command(["source"],ctx)).data.server,a)
  await plugin.command(["logout"],ctx)
  assert.deepEqual(requests.map(r=>r[0]), ["A","A","A","A","B","B","B"])
  for (const [name,method,token] of requests) {
    assert.equal(token,method==="login" ? undefined : "Bearer vacp_va_account_"+name.repeat(43))
  }
})

test("private account grant, default selection, model access recheck and local logout", async t => {
  const ctx = context()
  const grant = "vacp_va_account_" + "a".repeat(43)
  const access = "vacp_plugin_" + "b".repeat(43)
  const space = randomUUID(), state = { list: ["team/alpha", "fast"], hits: 0 }
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  const received = []
  const server = createServer(async (req, res) => {
    const path = req.url.replace("/api/v1/agent-plugin-auth/account", "")
    received.push([path, req.headers.authorization])
    const json = value => res.setHeader("Content-Type", "application/json").end(JSON.stringify(value))
    if (path === "/login") return json({ accountToken: grant, expiresAt, user: { id: randomUUID(), email: "sample@example.test" } })
    if (path === "/workspaces") return json([{ id: space, name: "Team", models: state.list, defaultModel: "team/alpha",
      modelLimits: { "team/alpha": { reasoningEfforts: ["high", "bad", "off", "high"] } } }])
    if (path === "/workspaces/" + space + "/session") {
      state.hits++
      return json({ accessToken: access, expiresAt, workspaceId: space, plugin: "va-harness" })
    }
    if (path === "/v1/models") return json({ data: state.list.map(id => ({ id })) })
    res.writeHead(401).end("Do not log " + grant)
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(() => { server.closeAllConnections(); server.close() })
  ctx.readSecret = async () => "test-only-password"
  const origin = "http://127.0.0.1:" + server.address().port
  const login = await plugin.command(["login", "--server", origin, "--email", "sample@example.test"], ctx)
  assert.equal(login.data.selected, "vacp://" + space + "/team%2Falpha")
  assert.ok(!JSON.stringify(login).includes(grant))
  for (let i = 0; i < 2; i++) {
    const model = await plugin.resolveModel(ctx.defaultModel, ctx)
    assert.equal(model.apiKey, access)
    assert.equal(model.model, "team/alpha")
    assert.deepEqual(model.reasoningEfforts, ["off", "high"])
  }
  assert.equal(state.hits, 1)
  for (const [path, header] of received) {
    assert.equal(header, path === "/login" ? undefined : "Bearer " + (path === "/v1/models" ? access : grant))
  }
  state.list = ["fast"]
  await assert.rejects(plugin.resolveModel(ctx.defaultModel, ctx), { code: "VACP_MODEL_MISSING" })
  await plugin.command(["logout", "--local"], ctx)
  assert.equal(ctx.saved, undefined)
  assert.equal(ctx.defaultModel, undefined)
  assert.equal(received.some(([path]) => path === "/session"), false)
})
