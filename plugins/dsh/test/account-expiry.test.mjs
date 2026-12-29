import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'
import test from 'node:test'
import { createVacpClient } from '../account-client.js'
import { mountRuntime } from '../host.js'
import { dshSdk } from './dsh-sdk.mjs'

const options = { skip: !process.env.DSH_LLMPiAI_DIR, timeout: 10_000 }
const first = { name:'First', address:'https://first.example.test', email:'one@example.test', token:'test-one' }
const other = { name:'Other', address:'https://other.example.test', email:'two@example.test', token:'test-two' }
const reply = status => new Response(null, { status })

test('only an account-level 401 invalidates a saved login', async t => {
  t.mock.method(globalThis, 'fetch', async () => reply(401))
  const client = createVacpClient(first.address)
  const rejected = error => error.status === 401 && error.accountRejected === true
  const scoped = error => error.status === 401 && !error.accountRejected
  await assert.rejects(client.reportInstance(first.token, {}), rejected)
  await assert.rejects(client.listWorkspaces(first.token), rejected)
  await assert.rejects(client.consoleSession(first.token, 'test-console'), scoped)
  await assert.rejects(client.connectWorkspace(first.token, 'test-workspace'), scoped)
})

async function runtime(t, upstream = {}) {
  const { installAnchor, pluginPackages } = dshSdk()
  const dir = await mkdtemp(join(tmpdir(), 'vacp-account-expiry-'))
  const routes = new Map(), cleanups = [], reports = [], deletes = []
  const records = new Map([['vacp-account/default', {
    kind:'grant', payload:{ ...first, savedServices:[{ ...other }] },
  }]])
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
    await rm(dir, { recursive:true, force:true })
    assert.deepEqual(deletes, [], 'expiry must never send a logout request')
  })
  t.mock.timers.enable({ apis:['setInterval'] })
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { origin, pathname } = new URL(url)
    const account = [first, other].find(a => a.address === origin && init.headers.get('Authorization') === 'Bearer ' + a.token)
    if (init.method === 'DELETE') deletes.push(pathname)
    if (!account) throw new Error('unexpected test account')
    if (init.method === 'PUT' && pathname === '/api/v1/agent-plugin-auth/account/instance') {
      reports.push(account.name)
      return upstream.report?.(account) ?? reply(204)
    }
    if (init.method === 'GET' && pathname === '/api/v1/agent-plugin-auth/account/workspaces') {
      return upstream.workspaces?.(account) ?? Response.json([])
    }
    throw new Error('unexpected test request')
  })
  await mountRuntime({
    profileContext:{ dir, installAnchor }, pluginPackages,
    credentials:{
      readRecord:async key => structuredClone(records.get(key)),
      modifyRecord:async (key, mutate) => records.set(key, structuredClone(await mutate(records.get(key)))),
      deleteRecord:async key => records.delete(key),
    },
    get() {}, inject() {},
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    webServer:{ register(route) { routes.set(route.path, route.handler) } },
    logger:{ warn() {} },
  })

  async function request(suffix, body) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
    req.method = body ? 'POST' : 'GET'
    req.headers = { 'x-vacp-account-action':'1', 'content-type':'application/json' }
    let status, data
    await routes.get('/api/vacp-plugin/account' + suffix)(req, {
      writeHead(code) { status = code }, end(value) { data = JSON.parse(value) },
    }, { principal:{ kind:'owner' } })
    assert.equal(status, 200)
    return data
  }
  // The service list is serialized with maintenance but does not revalidate
  // the login. A foreground account GET would mask missed background expiry.
  async function services() { return (await request('/services')).services }
  async function settle() {
    await services()
    await nextTurn()
    return services()
  }
  async function tick() {
    t.mock.timers.tick(30_000)
    return settle()
  }
  await settle()
  return { reports, settle, tick, account:() => request(''), switchTo:address => request('/services', { address }) }
}

async function assertExpired(app) {
  const count = app.reports.length
  await app.tick()
  const services = await app.tick()
  assert.equal(app.reports.length, count, 'a rejected login must stop heartbeats without opening the account page')
  const saved = services.find(s => s.address === first.address)
  assert.equal(saved?.authenticated, false)
  assert.equal(saved.alias, first.name)
  assert.equal(services.find(s => s.address === other.address)?.authenticated, true)
  const view = await app.account()
  assert.equal(view.account, null)
  assert.equal(view.presetAddressForLogin, first.address)
  assert.match(view.message, /重新登录/)
  await app.switchTo(other.address)
  assert.equal((await app.account()).account.address, other.address)
}

test('an instance heartbeat 401 expires the active login while preserving the other service', options, async t => {
  const upstream = {}
  const app = await runtime(t, upstream)
  const before = app.reports.length
  upstream.report = account => reply(account === first ? 401 : 204)
  await app.tick()
  assert.equal(app.reports.length, before + 1)
  await assertExpired(app)
})

test('a startup workspace 401 stops the login even when instance reporting succeeds', options, async t => {
  let rejected = false
  const app = await runtime(t, {
    workspaces(account) {
      if (account === other) return Response.json([])
      rejected = true
      return reply(401)
    },
  })
  assert.ok(rejected)
  await assertExpired(app)
})

test('a late heartbeat 401 cannot expire the service selected while the request was in flight', options, async t => {
  const upstream = {}
  const app = await runtime(t, upstream)
  const late = Promise.withResolvers()
  const before = app.reports.length
  upstream.report = account => account === first ? late.promise : reply(204)
  await app.tick()
  assert.equal(app.reports.length, before + 1)
  await app.switchTo(other.address)
  late.resolve(reply(401))
  await app.settle()
  await app.tick()
  assert.equal(app.reports.at(-1), other.name)
  assert.equal((await app.account()).account.address, other.address)
})

test('403, server and network failures leave the login available for the next heartbeat', options, async t => {
  const upstream = {}
  const app = await runtime(t, upstream)
  const before = app.reports.length
  upstream.report = () => reply(403)
  await app.tick()
  upstream.report = () => reply(503)
  await app.tick()
  upstream.report = () => { throw new TypeError('simulated network failure') }
  await app.tick()
  upstream.report = () => reply(204)
  await app.tick()
  assert.deepEqual(app.reports.slice(before), Array(4).fill(first.name))
  assert.equal((await app.account()).account.address, first.address)
})
