import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'

// Run against a test database whose role can create a temporary schema.
test('browser authorization is scoped to its session, client and proof, and is consumed atomically',
  {skip: !process.env.VACP_TEST_DATABASE_URL}, async () => {
    const admin = new pg.Client({connectionString: process.env.VACP_TEST_DATABASE_URL})
    await admin.connect()
    const schema = 'vacp_code_test_' + randomBytes(8).toString('hex')
    const url = new URL(process.env.VACP_TEST_DATABASE_URL)
    url.searchParams.set('options', '-csearch_path=' + schema)
    const original = process.env.DATABASE_URL
    process.env.DATABASE_URL = url.href
    const {pool, migrateIdentity} = await import('../dist/database.js')
    try {
      await admin.query('CREATE SCHEMA ' + schema)
      await migrateIdentity()
      const {ClientLoginCodesController, withClientLogin} = await import('../dist/client-login-codes.js')
      const controller = new ClientLoginCodesController()
      const digest = value => createHash('sha256').update(value).digest('hex')
      const userId = randomUUID()
      const session = randomBytes(32).toString('base64url')
      const verifier = randomBytes(32).toString('base64url')
      const request = {client:'dsh', challenge:digest(verifier), userId}
      const browser = {headers:{cookie:'vacp_session='+session}}
      await pool.query("INSERT INTO vacp_users(id,email,salt,secret) VALUES($1,'fixture@example.test','salt','x')",[userId])
      await pool.query("INSERT INTO vacp_sessions VALUES($1,$2,now()+interval '1 hour')",[digest(session),userId])
      await assert.rejects(controller.issue({headers:{}},request), {status:401})
      await assert.rejects(controller.issue(browser,{...request,userId:randomUUID()}), {status:401})
      const {code:oldCode} = await controller.issue(browser,request)
      const {code} = await controller.issue(browser,request)
      assert.match(code,/^[0-9A-F]{4}(?:-[0-9A-F]{4}){4}$/)
      const issue = async (_db,user) => user.id
      const login = (target,code,proof=verifier) => withClientLogin(target,{code,verifier:proof},issue)
      await assert.rejects(login('dsh',oldCode), {status:401})
      await assert.rejects(login('android',code), {status:401})
      await assert.rejects(login('dsh',code,randomBytes(32).toString('base64url')), {status:401})
      await assert.rejects(withClientLogin('dsh',{code,verifier},async ()=>{throw Error('session write failed')}), /session write failed/)
      const attempts = await Promise.allSettled([login('dsh',code),login('dsh',code)])
      assert.deepEqual(attempts.filter(v=>v.status==='fulfilled').map(v=>v.value),[userId])
      assert.equal(attempts.find(v=>v.status==='rejected').reason.status,401)
      const mobile = await controller.issue(browser,{...request,client:'android'})
      await pool.query("UPDATE vacp_client_login_codes SET expires_at=now()-interval '1 second'")
      await assert.rejects(login('android',mobile.code), {status:401})
      const pending = await controller.issue(browser,{...request,client:'android'})
      await pool.query('DELETE FROM vacp_sessions WHERE token=$1',[digest(session)])
      await assert.rejects(login('android',pending.code), {status:401})
      await pool.query("INSERT INTO vacp_sessions(token,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')",[digest(session),userId])

      const {AgentPluginAccountController}=await import('../dist/agent-plugin-sessions.js')
      const {actor}=await import('../dist/identity.js')
      const accounts=new AgentPluginAccountController()
      const client={plugin:'dsh',device:'DSH Desktop',version:'0.0.1',verifier,console:true}
      const unscoped=await controller.issue(browser,request)
      await assert.rejects(accounts.login({...client,code:unscoped.code}),{status:400})
      const authorize=async()=>{
        const {code}=await controller.issue(browser,{...request,console:true})
        const grant=await accounts.login({...client,code})
        const peer={headers:{authorization:'Bearer '+grant.accountToken}}
        return {peer,open:()=>accounts.consoleSession(peer,{grant:grant.consoleGrant})}
      }
      const identify=session=>actor({headers:{cookie:'vacp_session='+session}})
      const first=await authorize()
      await assert.rejects(accounts.consoleSession(first.peer,{grant:'a'.repeat(43)}),{status:401})
      const opened=await first.open()
      assert.equal((await identify(opened.session)).id,userId)
      assert.ok(opened.expiresAt.getTime()<=Date.now()+8*3600000+1000)
      const renewed=await first.open()
      await assert.rejects(identify(opened.session),{status:401})
      await accounts.logout(first.peer)
      await assert.rejects(identify(renewed.session),{status:401})
      await assert.rejects(first.open(),{status:401})
      const next=await authorize()
      const active=await next.open()
      await pool.query('UPDATE vacp_users SET secret=$1 WHERE id=$2',['updated',userId])
      await assert.rejects(identify(active.session),{status:401})
      await assert.rejects(next.open(),{status:401})
      assert.equal((await actor(browser)).id,userId)
    } finally {
      await pool.end()
      if (original === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = original
      await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE')
      await admin.end()
    }
  })
