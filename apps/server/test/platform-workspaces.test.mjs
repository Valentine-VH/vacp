import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import pg from 'pg'

test('platform roles govern workspace creation, switching and project management', {
  skip: !process.env.VACP_TEST_DATABASE_URL,
}, async () => {
  const schema = 'workspace_roles_' + randomUUID().replaceAll('-', '')
  const url = new URL(process.env.VACP_TEST_DATABASE_URL)
  const db = new pg.Client({ connectionString: url.href })
  await db.connect()
  await db.query('CREATE SCHEMA ' + schema)
  url.searchParams.set('options', '-c search_path=' + schema)
  process.env.DATABASE_URL = url.href
  const { migrateIdentity, pool } = await import('../dist/database.js')
  const { IdentityController } = await import('../dist/identity.js')
  const { SystemController } = await import('../dist/system.js')
  try {
    await migrateIdentity()
    const identity = new IdentityController()
    const system = new SystemController()
    async function register(email) {
      const credentials = {email, password:'fixture-password'}
      const user = await identity.register(credentials)
      let cookie
      await identity.login(credentials, {header: (_, value) => { cookie = value.split(';')[0] }})
      return {user, req:{headers:{cookie}}}
    }
    const root = await register('root@example.test')
    const manager = await register('manager@example.test')
    const member = await register('member@example.test')
    assert.equal(root.user.platformRole, 'super_admin')
    assert.equal(manager.user.platformRole, 'user')
    await assert.rejects(identity.create(member.req,{name:'Forbidden'}), {status:403})
    await assert.rejects(system.assignRole(root.req,root.user.id,{role:'admin'}), {status:409})
    const legacySpace = randomUUID()
    await pool.query(`
      ALTER TABLE vacp_users DROP CONSTRAINT vacp_users_platform_role_check;
      ALTER TABLE vacp_users ADD CONSTRAINT vacp_users_platform_role_check CHECK (platform_role IN ('super_admin','user'));
      DELETE FROM vacp_identity_migrations WHERE name IN ('platform-roles-v2','workspace-creators-v1');
    `)
    await pool.query('INSERT INTO vacp_workspaces(id,name) VALUES($1,$2)', [legacySpace,'Legacy'])
    await pool.query("INSERT INTO vacp_members VALUES($1,$2,'owner')", [legacySpace,root.user.id])
    await migrateIdentity()
    assert.equal((await pool.query('SELECT created_by FROM vacp_workspaces WHERE id=$1',[legacySpace])).rows[0].created_by,root.user.id)
    await system.assignRole(root.req,manager.user.id,{role:'admin'})
    const results = await Promise.allSettled([1,2,3,4].map(i => identity.create(manager.req,{name:'Space '+i})))
    const spaces = results.filter(result => result.status === 'fulfilled').map(result => result.value)
    assert.equal(spaces.length, 3)
    assert.equal(results.find(result => result.status === 'rejected').reason.status, 409)
    const space = spaces[0].id
    assert.equal((await identity.list(root.req)).length, 4)
    assert.deepEqual((await pool.query(`
      SELECT vacp_can_manage_workspace($1,$2) AS root,
        vacp_can_manage_workspace($1,$3) AS owner,
        vacp_can_manage_workspace($1,$4) AS member
    `, [space, root.user.id,manager.user.id,member.user.id])).rows[0], {root:true, owner:true, member:false})
    await identity.rename(root.req,space,{name:'Renamed by root'})
    await identity.assign(root.req,space,{email:member.user.email,role:'member'})
    assert.equal((await identity.list(member.req))[0].role, 'member')
    await identity.transfer(root.req,space,{email:member.user.email})
    await assert.rejects(identity.create(manager.req,{name:'Still over quota'}), {status:409})
    const project = await identity.createProject(root.req,space,{name:'Project'})
    await identity.renameProject(root.req,space,project.id,{name:'Renamed'})
    assert.equal((await identity.projects(root.req,space))[0].name, 'Renamed')
    await assert.rejects(identity.projects(manager.req,space), {status:403})
    for (let i=0;i<4;i++) await identity.create(root.req,{name:'Root space '+i})
    await migrateIdentity()
    assert.equal((await identity.list(root.req)).length, 8)
  } finally {
    await pool.end()
    await db.query('DROP SCHEMA ' + schema + ' CASCADE')
    await db.end()
  }
})
