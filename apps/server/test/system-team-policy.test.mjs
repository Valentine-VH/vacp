import assert from 'node:assert/strict'
import {createHash,randomBytes,randomUUID,scryptSync} from 'node:crypto'
import test from 'node:test'
import pg from 'pg'

test('global Team administration, workspace delegation and concurrent client limits', {
  skip: !process.env.VACP_TEST_DATABASE_URL,
},async t=>{
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  const schema='team_policy_'+randomBytes(8).toString('hex')
  const admin=new pg.Client({connectionString:url.href})
  await admin.connect()
  await admin.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-csearch_path='+schema)
  process.env.DATABASE_URL=url.href
  const {pool,migrateIdentity}=await import('../dist/database.js')
  t.after(async()=>{
    await pool.end()
    await admin.query('DROP SCHEMA '+schema+' CASCADE')
    await admin.end()
  })
  await migrateIdentity()
  const {SystemController}=await import('../dist/system.js')
  const {IdentityController}=await import('../dist/identity.js')
  const {AgentTeamsController}=await import('../dist/agent-teams.js')
  const {bindTeamDevice}=await import('../dist/team-dsh.js')
  const {requireWorkspaceAccess}=await import('../dist/workspace-access.js')
  const {AgentPluginAccountController,rememberInstance,AgentPluginAuthController}=await import('../dist/agent-plugin-sessions.js')
  const {MobileAuthController}=await import('../dist/mobile-auth.js')
  const {rewriteMobileUrl}=await import('../dist/mobile-access.js')
  const system=new SystemController(), identity=new IdentityController(), teams=new AgentTeamsController()
  const space=randomUUID(),other=randomUUID()
  await pool.query("INSERT INTO vacp_workspaces(id,name) VALUES($1,'First'),($2,'Second')",[space,other])
  const password=randomUUID(),salt=randomUUID(),secret=scryptSync(password,salt,64)
  const digest=value=>createHash('sha256').update(value).digest('hex')
  async function fixture(platform,role){
    const id=randomUUID(),email=id+'@example.test',token=randomBytes(32).toString('base64url')
    await pool.query('INSERT INTO vacp_users(id,email,salt,secret,platform_role) VALUES($1,$2,$3,$4,$5)',[id,email,salt,secret,platform])
    if(role) await pool.query('INSERT INTO vacp_members VALUES($1,$2,$3)',[space,id,role])
    await pool.query("INSERT INTO vacp_sessions VALUES($1,$2,now()+interval '1 hour')",[digest(token),id])
    return {id,email,request:{headers:{cookie:'vacp_session='+token}}}
  }
  const root=await fixture('super_admin'),manager=await fixture('admin','admin')
  const regular=await fixture('user','member'),maintainer=await fixture('user','member')
  await identity.assign(manager.request,space,{email:maintainer.email,role:'maintainer'})
  await requireWorkspaceAccess(maintainer.request,space,'tools')
  const {AgentPluginProfilesController}=await import('../dist/agent-plugin-config.js')
  const profiles=new AgentPluginProfilesController()
  await profiles.save(maintainer.request,space,'dsh',{skillIds:[],mcpIds:[]})
  await assert.rejects(profiles.save(maintainer.request,space,'dsh',{skillIds:[],mcpIds:[],rpm:12}),{status:403})
  await assert.rejects(requireWorkspaceAccess(regular.request,space,'tools'),{status:403})
  await assert.rejects(requireWorkspaceAccess(maintainer.request,space,true),{status:403})
  await assert.rejects(requireWorkspaceAccess(maintainer.request,other,'tools'),{status:404})
  for (const entry of [manager,maintainer,regular]) {
    await assert.rejects(system.teams(entry.request),{status:403})
    await assert.rejects(system.saveClientLimits(entry.request,{dsh:9,apps:9}),{status:403})
  }
  assert.deepEqual(await system.clientLimits(root.request),{dsh:5,apps:2})
  await system.saveClientLimits(root.request,{dsh:1,apps:1})
  const plugin=new AgentPluginAccountController()
  const credentials={email:manager.email,password,device:'Test',plugin:'dsh',version:'0.0.1'}
  const logins=await Promise.allSettled([plugin.login(credentials),plugin.login(credentials)])
  assert.equal(logins.filter(r=>r.status==='fulfilled').length,1)
  assert.equal(logins.find(r=>r.status==='rejected').reason.status,409)
  const grant=logins.find(r=>r.status==='fulfilled').value
  const {rows:[account]}=await pool.query('SELECT id FROM vacp_plugin_accounts WHERE token_hash=$1',[digest(grant.accountToken)])
  const instance={id:randomUUID(),hostName:'Desktop',pluginVersion:'0.0.1'}
  await rememberInstance(account.id,instance)
  await rememberInstance(account.id,instance)
  await assert.rejects(rememberInstance(account.id,{...instance,id:randomUUID()}),{status:409})
  const pair='vacp_pair_'+randomBytes(32).toString('base64url')
  await pool.query("INSERT INTO vacp_plugin_pairings VALUES($1,$2,$3,'dsh',now()+interval '5 minutes')",[digest(pair),space,manager.id])
  const legacy=new AgentPluginAuthController()
  await assert.rejects(legacy.redeem({...credentials,code:pair}),{status:409})
  const node=await bindTeamDevice(space,account.id,instance.id,'Shared',true,true,true)
  const elevated=await teams.create(root.request,other,{kind:'group',name:'Outside membership',userIds:[],agentIds:[]})
  assert.equal((await teams.list(root.request,other))[0].id,elevated.id)
  await teams.send(root.request,other,elevated.id,{content:'Authorized participant'})
  assert.equal((await teams.messages(root.request,other,elevated.id)).length,1)
  await system.dissolveTeam(root.request,elevated.id)
  const roomInput={kind:'group',name:'Scope test',userIds:[maintainer.id],agentIds:[node]}
  await assert.rejects(teams.create(regular.request,space,roomInput),{status:404})
  const room=await teams.create(regular.request,space,{...roomInput,agentIds:[]})
  await assert.rejects(teams.addParticipants(regular.request,space,room.id,{userIds:[],agentIds:[node]}),{status:404})
  await teams.addParticipants(maintainer.request,space,room.id,{userIds:[],agentIds:[node]})
  const direct=await teams.create(regular.request,space,{kind:'direct',userIds:[maintainer.id],agentIds:[]})
  const separate=randomUUID()
  await pool.query("INSERT INTO vacp_chat_rooms(id,workspace_id,kind,name) VALUES($1,$2,'group','Other')",[separate,other])
  const listing=await system.teams(root.request)
  assert.deepEqual(listing.items.map(r=>r.id).sort(),[separate,room.id].sort())
  assert.deepEqual(Object.keys(listing.items[0]).sort(),['id','workspace','name','creator','people','agents','activeTasks','updatedAt'].sort())
  await assert.rejects(system.dissolveTeam(manager.request,room.id),{status:403})
  await assert.rejects(system.dissolveTeam(root.request,direct.id),{status:404})
  await teams.send(regular.request,space,room.id,{content:'Test dispatch',agentId:node})
  assert.ok((await pool.query('SELECT id FROM vacp_mock_tasks')).rowCount>0)
  await system.dissolveTeam(root.request,room.id)
  assert.equal((await pool.query('SELECT id FROM vacp_mock_tasks')).rowCount,0)
  assert.equal((await pool.query('SELECT id FROM vacp_chat_rooms')).rowCount,2)
  await plugin.logout({headers:{authorization:'Bearer '+grant.accountToken}})
  await legacy.redeem({...credentials,code:pair})
  await assert.rejects(plugin.login(credentials),{status:409})
  process.env.VACP_MOBILE_HTTPS_ORIGIN='https://test.invalid'
  const raw={socket:{remoteAddress:'127.0.0.1'},headers:{host:'test.invalid','x-forwarded-proto':'https'},url:'/api/v1/mobile/auth/login',method:'POST'}
  rewriteMobileUrl(raw)
  const mobile=new MobileAuthController(),request={raw,headers:{}}
  const android=await mobile.login(request,credentials)
  await assert.rejects(mobile.login(request,credentials),{status:409})
  const refreshed=await mobile.refresh(request,android)
  await mobile.logout(request,refreshed)
  await mobile.login(request,credentials)
})
