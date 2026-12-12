import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkbenchSession } from '../../../packages/mobile-workbench/src/session.ts'

const denied = Object.assign(Error('unauthorized'), {status:401})
const credentials = {email:' test@example.test ', password:' pass '}
const user = {id:'fixture'}

function fixture(transport = {}) {
  let view
  const cleared = []
  const session = createWorkbenchSession({
    platform:'web', api:async () => { throw denied }, login:async () => user, ...transport,
  }, next => { view = next }, id => cleared.push(id))
  return {...session, cleared, get view() { return view }}
}

test('initial check, reconnect and retry share a read without hiding the form', async () => {
  const reads = []
  const s = fixture({api(path) {
    assert.equal(path, 'auth/me')
    reads.push(Promise.withResolvers())
    return reads.at(-1).promise
  }})
  const first = s.restore()
  void s.restore()
  assert.equal(reads.length, 1)
  reads[0].reject(Error('offline'))
  await first
  const form = s.view
  assert.equal(form.error, 'offline')
  const pending = s.restore()
  form.retry()
  assert.equal(reads.length, 2)
  assert.equal(s.view, form)
  form.edit()
  reads[1].resolve({id:'old'})
  await pending
  await s.restore()
  assert.equal(s.view.mode, 'password')
  assert.equal(s.view.error, undefined)
  assert.equal(reads.length, 2)
})

test('a reconnect restores an untouched form, but never signs back in after logout', async () => {
  let reads = 0
  const s = fixture({api:async () => {
    if (++reads === 1) throw denied
    return user
  }, logout:async () => {}})
  await s.restore()
  assert.equal(s.view.error, undefined)
  await s.restore()
  assert.equal(s.view.user, user)
  await s.view.logout()
  await s.restore()
  assert.equal(s.view.mode, 'password')
  assert.equal(reads, 2)
})

test('manual login wins over late auth/me and ignores duplicate submits and mode changes', async () => {
  const check = Promise.withResolvers(), login = Promise.withResolvers()
  let reads = 0, writes = 0
  const s = fixture({
    api:() => ++reads === 1 ? Promise.reject(denied) : check.promise,
    login(email, password) {
      writes++
      assert.deepEqual([email,password], ['test@example.test',' pass '])
      return login.promise
    },
  })
  await s.restore()
  const pending = s.restore()
  const form = s.view
  const submit = form.submit(credentials)
  void form.submit(credentials)
  s.view.switchMode('code')
  assert.equal(s.view.busy, 'login')
  login.resolve(user)
  await submit
  check.resolve({id:'old'})
  await pending
  await s.restore()
  assert.equal(s.view.user, user)
  assert.deepEqual([reads,writes], [2,1])
})

test('switching to code owns the form, reuses the challenge and redeems only once', async () => {
  const check = Promise.withResolvers(), redeem = Promise.withResolvers()
  let reads = 0, requests = 0, writes = 0
  const s = fixture({platform:'android',
    api:() => ++reads === 1 ? Promise.reject(denied) : check.promise,
    authorization:{
      request:async () => 'proof-' + ++requests,
      redeem(code, challenge) {
        writes++
        assert.deepEqual([code,challenge], ['abcd','proof-1'])
        return redeem.promise
      },
    },
  })
  await s.restore()
  const pending = s.restore()
  s.view.switchMode('code')
  check.reject(Error('late'))
  await pending
  assert.equal(s.view.error, undefined)
  s.view.switchMode('password')
  s.view.switchMode('code')
  assert.equal(requests, 1)
  const form = s.view
  const submit = form.submit({code:' abcd '})
  void form.submit({code:'abcd'})
  s.view.switchMode('password')
  await s.restore()
  assert.equal(s.view.mode, 'code')
  redeem.reject(denied)
  await submit
  assert.match(s.view.error, /授权码无效/)
  assert.deepEqual([reads,writes], [2,1])
})

test('a failed challenge remains retryable and closing cancels a pending browser launch', async () => {
  let calls = 0, opened = 0
  const s = fixture({platform:'android', authorization:{
    async request() {
      if (++calls === 1) throw Error('offline')
      return 'proof'
    },
    async open() { opened++ },
  }})
  await s.restore()
  s.view.switchMode('code')
  await Promise.resolve()
  s.view.edit()
  s.view.retry()
  await Promise.resolve()
  assert.equal(s.view.challenge, 'proof')
  const opening = s.view.open()
  s.close()
  await opening
  assert.equal(opened, 0)
  assert.equal(calls, 3)
})

test('a late 401 or logout from a previous session cannot evict the same user after re-login', async () => {
  const stale = Promise.withResolvers()
  const s = fixture({api:async path => {
    if (path === 'auth/me') return user
    if (path === 'slow') return stale.promise
    throw denied
  }})
  await s.restore()
  const old = s.view
  const pending = old.api('slow')
  await assert.rejects(old.api('workspaces'), denied)
  await s.view.submit(credentials)
  stale.reject(denied)
  await assert.rejects(pending, denied)
  await old.logout()
  assert.equal(s.view.user, user)
  assert.notEqual(s.view, old)
  assert.deepEqual(s.cleared, [])
})

test('a concurrent 401 waits for logout to finish before allowing another login', async () => {
  const leaving = Promise.withResolvers()
  let count = 0
  const s = fixture({logout() { count++; return leaving.promise }})
  await s.restore()
  await s.view.submit(credentials)
  const session = s.view
  const pending = session.logout()
  assert.equal(session.logout(), pending)
  await assert.rejects(session.api('workspaces'), denied)
  assert.equal(s.view, session)
  leaving.resolve()
  await pending
  assert.equal(s.view.mode, 'password')
  assert.equal(count, 1)
  assert.deepEqual(s.cleared, [user.id])
})

test('offline logout keeps the Web session and drafts but clears the local Android session', async () => {
  const logout = async () => { throw Error('offline') }
  const web = fixture({logout, api:async () => user})
  const android = fixture({logout, platform:'android', api:async () => user})
  await web.restore()
  await android.restore()
  await assert.rejects(web.view.logout(), /offline/)
  await android.view.logout()
  assert.equal(web.view.user, user)
  assert.deepEqual(web.cleared, [])
  assert.equal(android.view.error, 'offline')
  assert.deepEqual(android.cleared, [user.id])
})
