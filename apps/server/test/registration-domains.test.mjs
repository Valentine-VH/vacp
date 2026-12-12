import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import test from 'node:test'
import pg from 'pg'

// Importing the validation helper also initializes the shared pool.
const schema='registration_'+randomUUID().replaceAll('-','')
if (process.env.VACP_TEST_DATABASE_URL) {
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  url.searchParams.set('options','-c search_path='+schema)
  process.env.DATABASE_URL=url.href
}

test('registration domain names are normalized, deduplicated and validated', async () => {
  const {normalizeRegistrationDomains:normalize}=await import('../dist/registration-domains.js')
  assert.deepEqual(normalize([' @QQ.com ', 'qq.com', 'a-b.school.edu.cn']), ['qq.com','a-b.school.edu.cn'])
  for (const value of [null, [], 'qq.com', [''], [null], ['qq.com',22], ['*@qq.com'], ['*.qq.com'],
    ['mail@qq.com'], ['localhost'], ['qq.com.'], ['.qq.com'], ['qq..com'], ['qq.com:443'],
    ['https://qq.com'], ['qq.com/'], ['-qq.com'], ['qq-.com'], ['x'.repeat(64)+'.com'], ['127.0.0.1']]) {
    assert.throws(()=>normalize(value), error=>error.status===400)
  }
})

test('only super admins may restrict new signups; exact domains persist across restarts and toggles', {
  skip:!process.env.VACP_TEST_DATABASE_URL,timeout:25000,
},async t=>{
  const admin=new pg.Client({connectionString:process.env.VACP_TEST_DATABASE_URL})
  await admin.connect()
  await admin.query('CREATE SCHEMA '+schema)
  process.env.NODE_ENV='test'
  delete process.env.VACP_BOOTSTRAP_TOKEN_SHA256
  const {pool,migrateIdentity}=await import('../dist/database.js')
  t.after(async()=>{
    await pool.end()
    await admin.query('DROP SCHEMA '+schema+' CASCADE')
    await admin.end()
  })
  const {IdentityController}=await import('../dist/identity.js')
  const {SystemController}=await import('../dist/system.js')
  const auth=new IdentityController(), system=new SystemController()
  const signup=email=>auth.register({email,password:'test-password'})
  async function login(email) {
    let cookie
    await auth.login({email,password:'test-password'},{header:(_,v)=>{cookie=v.split(';')[0]}})
    return {headers:{cookie}}
  }
  await migrateIdentity()
  const owner=await signup('root@example.test')
  const req=await login(owner.email)
  const get=()=>system.registrationDomains(req)
  const update=change=>system.setRegistrationDomains(req,change)
  const initial=await get()
  assert.equal(initial.revision,1)
  assert.equal(initial.enabled,false)
  assert.ok(initial.domains.includes('qq.com') && initial.domains.includes('gmail.com'))
  const existing=await signup('existing@private.test')
  const member=await login(existing.email)
  await assert.rejects(system.registrationDomains({headers:{}}),{status:401})
  for(const role of ['user','admin']){
    await pool.query('UPDATE vacp_users SET platform_role=$1 WHERE id=$2',[role,existing.id])
    await assert.rejects(system.registrationDomains(member),{status:403})
    await assert.rejects(system.setRegistrationDomains(member,{enabled:true}),{status:403})
  }
  for(const revision of [undefined,null,'1',0,-1,1.5,2147483648]){
    await assert.rejects(update({revision,enabled:true}),{status:400})
  }
  const enabled=await update({enabled:true,revision:initial.revision})
  assert.equal(enabled.revision,2)
  assert.deepEqual(enabled.domains,initial.domains)
  await assert.rejects(update({enabled:false,revision:initial.revision}),{status:409})
  assert.equal((await signup('User@QQ.COM')).email,'user@qq.com')
  for(const domain of ['child.qq.com','notqq.com','qq.com.example.org','qq.com.','private.test']){
    await assert.rejects(signup('someone@'+domain),{status:403,message:/注册白名单/})
  }
  await login(existing.email)
  await login(owner.email)
  for(const invalid of [{}, {enabled:1},{enabled:false,domains:[]},{domains:['*.test']}]){
    await assert.rejects(update({...invalid,revision:enabled.revision}),{status:400})
  }
  assert.equal((await get()).enabled,true)
  const edits=await Promise.allSettled(['first.test','second.test'].map(domain=>
    update({revision:enabled.revision,domains:[domain]})))
  const [winner]=edits.filter(edit=>edit.status==='fulfilled')
  const [loser]=edits.filter(edit=>edit.status==='rejected')
  assert.equal(loser.reason.status,409)
  assert.equal(winner.value.revision,enabled.revision+1)
  assert.deepEqual(await get(),winner.value)
  const custom=await update({revision:winner.value.revision,domains:[' @Company.TEST ', 'company.test']})
  await assert.rejects(signup('another@qq.com'),{status:403})
  await signup('new@company.test')
  const disabled=await update({enabled:false,revision:custom.revision})
  await assert.rejects(update({revision:custom.revision,domains:['stale.test']}),{status:409})
  await signup('open@private.test')
  await migrateIdentity()
  assert.deepEqual(await get(),disabled)
  assert.deepEqual((await get()).domains,['company.test'])
  assert.equal((await get()).enabled,false)
  const reenabled=await update({enabled:true,revision:disabled.revision})
  await migrateIdentity()
  assert.deepEqual(reenabled.domains,['company.test'])
  assert.equal((await get()).enabled,true)
  await assert.rejects(signup('denied@qq.com'),{status:403})
  await update({domains:initial.commonDomains,revision:reenabled.revision})
  await signup('restored@qq.com')
})
