import "reflect-metadata"
import assert from "node:assert/strict"
import test from "node:test"
import { spawn, execFileSync } from "node:child_process"
import { once } from "node:events"
import { randomUUID, randomBytes, X509Certificate, createHash } from "node:crypto"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Module } from "@nestjs/common"
import { NestFactory } from "@nestjs/core"
import { FastifyAdapter } from "@nestjs/platform-fastify"
import pg from "pg"

const harness = process.env.VA_HARNESS_DIR
const plugin = fileURLToPath(new URL("../../../plugins/va-harness", import.meta.url))
const dbUrl = process.env.VACP_TEST_DATABASE_URL
const bearer = token => ({ headers: { authorization: "Bearer " + token } })

test("Vector Agent Harness account + model-only session, browser proof, gateway and revocation",
  { skip: !dbUrl, timeout: 240000 }, async t => {
    const db = new pg.Client({ connectionString: dbUrl })
    await db.connect()
    const schema = "va_harness_" + randomUUID().replaceAll("-", "")
    await db.query("CREATE SCHEMA " + schema)
    const url = new URL(dbUrl)
    url.searchParams.set("options", "-c search_path=" + schema)
    process.env.DATABASE_URL = url.href
    process.env.VACP_GATEWAY_ENCRYPTION_KEY = randomBytes(32).toString("hex")
    const { migrateIdentity, pool } = await import("../dist/database.js")
    t.after(async () => {
      await pool.end()
      await db.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE")
      await db.end()
    })
    await migrateIdentity()
    await migrateIdentity()
    const { IdentityController } = await import("../dist/identity.js")
    const { ClientLoginCodesController } = await import("../dist/client-login-codes.js")
    const { AgentPluginAccountController, AgentPluginSessionsController, requirePluginSession, accountHash } =
      await import("../dist/agent-plugin-sessions.js")
    const { ModelGatewayAdminController, ModelGatewayController, AgentPluginModelsController } =
      await import("../dist/model-gateway.js")
    const identity = new IdentityController()
    const auth = new AgentPluginAccountController()
    const codes = new ClientLoginCodesController()
    const devices = new AgentPluginSessionsController()
    const gateway = new ModelGatewayAdminController()
    const credentials = { email: "tester@example.test", password: "fixture-" + randomUUID() }
    await identity.register(credentials)
    let cookie
    const user = await identity.login(credentials, { header: (_, value) => { cookie = value.split(";")[0] } })
    const browser = { headers: { cookie } }
    const { id: space } = await identity.create(browser, { name: "模型空间" })
    const verifier = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(verifier).digest("hex")
    const proof = await codes.issue(browser, { client: "va-harness", challenge, userId: user.id })
    const info = { device: "Vector Agent Harness", version: "0.0.1 B1", plugin: "va-harness", verifier, code: proof.code }
    await assert.rejects(auth.login({ ...info, plugin: "dsh" }), { status: 401 })
    const grant = await auth.login({ ...info, console: true })
    assert.ok(!grant.consoleGrant)
    await assert.rejects(auth.login(info), { status: 401 })
    const peer = bearer(grant.accountToken)
    assert.throws(() => accountHash(peer), { status: 401 })
    await assert.rejects(auth.resources(peer, space), { status: 401 })
    await assert.rejects(new AgentPluginModelsController().upstreams(peer, space), { status: 401 })
    const directory = await auth.workspaces(peer)
    assert.deepEqual(directory.map(w => w.id), [space])
    assert.equal(directory[0].teamRooms, undefined)
    const session = await auth.connect(peer, space)
    assert.equal(session.plugin, "va-harness")
    await assert.rejects(requirePluginSession(bearer(session.accessToken)), { status: 401 })
    await auth.logout(peer)
    await assert.rejects(auth.workspaces(peer), { status: 401 })
    assert.equal((await pool.query("SELECT id FROM vacp_plugin_sessions")).rowCount, 0)

    if (!harness) return
    await t.test("installed plugin, real login, two CLI processes and consistent model identity", async () => {
      const { fixture, markers } = await import(pathToFileURL(join(harness, "scripts/support/fixture.mjs")).href)
      const { compareMarkers, endpoint } = await import(pathToFileURL(join(harness, "scripts/support/endpoint.mjs")).href)
      const f = fixture({ repositories: false })
      const local = process.env.VA_HARNESS_TEST_LLAMA_PORT
      if (local) assert.ok(/^[0-9]{1,5}$/.test(local) && +local < 65536)
      const upstream = local ? null : await endpoint(compareMarkers)
      const address = local ? "http://127.0.0.1:" + local + "/v1" : upstream.env.VAH_BASE_URL
      process.env.VACP_GATEWAY_ALLOWED_ORIGINS = new URL(address).origin
      const upstreamKey = local ? process.env.VA_HARNESS_TEST_LLAMA_KEY : "upstream-" + randomUUID()
      const route = { baseUrl: address, upstreamKey, defaultAlias: "coding", contextWindow: 16384,
        compactionHeadroomTokens: 1024, maxOutputTokens: 2048,
        models: [{ alias: "coding", upstreamModel: local ? "qwen3-0.6b" : "upstream-demo" }] }
      const appModule = class VaTest {}
      Module({ controllers: [AgentPluginAccountController, ModelGatewayController] })(appModule)
      const app = await NestFactory.create(appModule, new FastifyAdapter(), { logger: false, abortOnError: false })
      let stopTunnel
      try {
        await gateway.createBatch(browser, space, route)
        await app.listen(0, "127.0.0.1")
        const origin = await app.getUrl()
        const run = async (args, { code = 0, input, authorize = false } = {}) => {
          const child = spawn(process.env.VA_HARNESS_NODE ?? process.execPath,
            [join(harness, "dist/cli.js"), ...args, "--json"], {
              cwd: harness, windowsHide: true, timeout: 60000,
              env: { ...Object.fromEntries(Object.entries(f.env).filter(([key]) => !/^(VACP_|VA_HARNESS_|DATABASE_URL)/.test(key))),
                VAH_MODEL: "ambient-model", VAH_BASE_URL: "http://127.0.0.1:1/v1", VAH_API_KEY: "unused-placeholder" },
              stdio: ["pipe", "pipe", "pipe"],
            })
          const done = once(child, "close")
          let out = "", err = ""
          child.stdout.setEncoding("utf8").on("data", s => { out += s })
          const proof = Promise.withResolvers()
          child.stderr.setEncoding("utf8").on("data", s => {
            err += s
            const match = /va-harness:([a-f0-9]{64})/.exec(err)
            if (match) proof.resolve(match[1])
          })
          if (authorize) {
            const challenge = await Promise.race([proof.promise, done.then(() => { throw Error("no challenge") })])
            const reply = await codes.issue(browser, { client: "va-harness", challenge, userId: user.id })
            input = reply.code
          }
          child.stdin.end(input ? input + "\n" : "")
          const [status] = await done
          for (const secret of [input, upstreamKey, "vacp_va_account_", "vacp_plugin_"].filter(Boolean)) {
            assert.ok(!(out + err).includes(secret), "secret in CLI output")
          }
          const results = out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
          assert.equal(status, code, args[0] + " failed " + (results[0]?.code ?? results.at(-1)?.data?.reason ?? status))
          return results
        }

        const login = ["vacp", "login", "--server", origin, "--email", credentials.email, "--password-stdin"]
        const input = credentials.password
        await run(["plugin", "install", plugin])
        assert.equal((await run(["vacp", "source"]))[0].server, null)
        await run(f.create.filter(x => x !== "--json"))
        const [account] = await run(login, { input })
        assert.equal(account.server, origin)
        const ref = "vacp://" + space + "/coding"
        assert.equal(account.selected, ref)
        const [items] = await run(["models"])
        assert.equal(items[0].ref, ref)
        assert.equal(items[0].contextWindow, 16384)
        const ask = ["run", "--workspace", "example"]
        const first = await run([...ask,
          "Read src/parser.ts in BOTH roots. First use read with rootId agent. Then use read with rootId cli. There are two distinct markers. Once both tools have returned, report both exact marker values with their rootIds. /no_think"])
        const id = first[0].sessionId
        assert.equal(first[0].data.modelRef, ref)
        assert.ok(first.at(-1).data.toolCalls >= 2)
        assert.ok(first.at(-1).data.usage?.output)
        assert.equal(first.at(-1).data.status, "completed")
        const { id: second } = await identity.create(browser, { name: "另一个空间" })
        await gateway.createBatch(browser, second, route)
        const [ambiguous] = await run(["vacp", "use", "coding"], { code: 1 })
        assert.equal(ambiguous.code, "VACP_AMBIGUOUS")
        const [changed] = await run(["vacp", "use", "coding", "--space", second])
        assert.equal(changed.selected, "vacp://" + second + "/coding")
        const resume = [...ask, "--session", id, "From the previous conversation, what were the two exact marker values? Do NOT call tools again. /no_think"]
        const next = await run(resume)
        assert.equal(next[0].sessionId, id)
        assert.equal(next[0].data.modelRef, ref)
        assert.equal(next.at(-1).data.toolCalls, 0)
        for (const marker of Object.values(markers)) assert.ok(next.findLast(e => e.type === "message.committed").data.text.includes(marker))
        if (upstream) {
          assert.equal(upstream.requests[0].model, "upstream-demo")
          assert.equal(upstream.requests[0].max_tokens, 2048)
          assert.equal(upstream.requests.length, 3)
        }
        const { rows } = await pool.query("SELECT * FROM vacp_plugin_sessions WHERE plugin='va-harness'")
        assert.equal(rows.length, 1, "must reuse the space token")
        const usage = await pool.query("SELECT * FROM vacp_gateway_usage_hourly WHERE use_case='Vector Agent Harness'")
        assert.ok(usage.rowCount >= 1)
        assert.equal(usage.rows[0].workspace_id, space)
        assert.equal(usage.rows[0].user_id, user.id)
        assert.equal(usage.rows[0].model, "coding")
        assert.ok(+usage.rows[0].requests >= 3)
        await devices.revoke(browser, space, rows[0].account_id)
        assert.equal((await run(resume, { code: 1 }))[0].code, "VACP_MODEL_MISSING")
        await run(["vacp", "logout"])
        assert.equal((await run(["vacp", "status"]))[0].loggedIn, false)
        assert.equal((await pool.query("SELECT id FROM vacp_plugin_accounts")).rowCount, 0)
        assert.equal((await run(resume, { code: 1 }))[0].code, "VACP_LOGIN_REQUIRED")

        const web = ["vacp", "login", "--web", "--code-stdin"]
        if (process.env.VACP_OPENSSL_BIN) {
          const cert = join(f.base, "fixture-cert.pem"), key = join(f.base, "fixture-key.pem")
          execFileSync(process.env.VACP_OPENSSL_BIN, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj",
            "/CN=localhost", "-days", "1", "-out", cert, "-keyout", key], { windowsHide: true, stdio: "pipe" })
          process.env.VACP_DSH_TLS_CERT = cert
          process.env.VACP_DSH_TLS_KEY = key
          process.env.VACP_DEPLOY_DIR = join(f.base, "pairing")
          delete process.env.VACP_DSH_TLS_FORWARD_PORT
          const { installEncryptedDshTransport } = await import("../dist/dsh-encrypted-transport.js")
          stopTunnel = installEncryptedDshTransport(app.getHttpServer(), Number(new URL(origin).port))
          const pin = new X509Certificate(readFileSync(cert)).fingerprint256.replaceAll(":", "").toLowerCase()
          const { publishVahPlugin } = await import("../dist/pairing-release.js")
          const stage = join(f.base, "vah-release")
          const release = await publishVahPlugin(stage, origin, pin)
          execFileSync("tar", ["-xzf", join(stage, release.filename), "-C", stage], { windowsHide: true })
          await run(["plugin", "install", join(stage, "package")])
          assert.equal((await run(["vacp", "source"]))[0].server, origin)
          const [rejected] = await run([...login, "--fingerprint", "0".repeat(64)], { input, code: 1 })
          assert.equal(rejected.code, "VACP_PIN")
        } else web.push("--server", origin)
        assert.equal((await run(web, { authorize: true }))[0].server, origin)
        const [pluginEntry] = (await run(["plugin", "list"]))[0]
        const deviceVersion = await pool.query("SELECT plugin_version FROM vacp_plugin_accounts WHERE plugin='va-harness'")
        assert.equal(deviceVersion.rows[0].plugin_version, `${pluginEntry.version} B${pluginEntry.build}`)
        const restored = await run(resume)
        assert.equal(restored[0].sessionId, id)
        assert.equal(restored.at(-1).data.toolCalls, 0)
        assert.equal((await run(["vacp", "status"]))[0].loggedIn, true)
        for (const file of readdirSync(f.home, { recursive: true }).filter(file => file.endsWith(".jsonl"))) {
          const data = readFileSync(join(f.home, file), "utf8")
          assert.ok(!data.includes(input) && !data.includes(upstreamKey))
          assert.doesNotMatch(data, /vacp_va_account_|vacp_plugin_/)
        }
        await run(["vacp", "logout"])
        await run(["plugin", "remove", "vacp"])
        t.diagnostic((local ? "Qwen3-0.6B" : "Scripted SSE") + " upstream, VACP login, two roots, resume, " +
          (stopTunnel ? "installed download default and paired TLS, " : "") + "browser authorization, usage and revocation OK")
      } finally {
        stopTunnel?.()
        await app.close()
        await upstream?.close()
        f.clean()
      }
    })
  })
