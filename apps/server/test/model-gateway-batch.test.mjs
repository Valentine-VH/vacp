import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import pg from 'pg'

test('discovers upstream models and imports a batch with a single default', {
  skip: !process.env.VACP_TEST_DATABASE_URL,
}, async () => {
  const schema = 'gateway_batch_' + randomUUID().replaceAll('-', '')
  const url = new URL(process.env.VACP_TEST_DATABASE_URL)
  const db = new pg.Client({connectionString:url.href})
  await db.connect()
  await db.query('CREATE SCHEMA ' + schema)
  url.searchParams.set('options','-c search_path='+schema)
  process.env.DATABASE_URL=url.href
  process.env.VACP_GATEWAY_ENCRYPTION_KEY='11'.repeat(32)
  let expectedKey='fixture-key'
  const upstream=createServer((req,res)=>{
    if (req.method!=='GET' || req.url!=='/v1/models?provider=fixture' || req.headers.authorization!=='Bearer '+expectedKey) {
      res.writeHead(401).end()
      return
    }
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({
      data:[{id:'model-b'},{id:'model-a'},{id:'model-a'},{id:42}],
    }))
  })
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve))
  const origin='http://127.0.0.1:'+upstream.address().port
  process.env.VACP_GATEWAY_ALLOWED_ORIGINS=origin
  const {migrateIdentity,pool}=await import('../dist/database.js')
  const {IdentityController}=await import('../dist/identity.js')
  const {AgentPluginAccountController}=await import('../dist/agent-plugin-sessions.js')
  const {ModelGatewayAdminController,AgentPluginModelsController}=await import('../dist/model-gateway.js')
  try {
    await migrateIdentity()
    const identity=new IdentityController()
    const gateway=new ModelGatewayAdminController()
    const credentials={email:'admin@example.test',password:'fixture-password'}
    await identity.register(credentials)
    let cookie
    await identity.login(credentials,{header:(_,value)=>{cookie=value.split(';')[0]}})
    const req={headers:{cookie}}
    const {id:workspace}=await identity.create(req,{name:'Gateway'})
    const connection={baseUrl:origin+'/v1/chat/completions?provider=fixture',upstreamKey:'fixture-key'}
    // Recreate a pre-upgrade route whose ciphertext is bound to its route UUID.
    const {id:legacySpace}=await identity.create(req,{name:'Legacy'})
    const legacy=await gateway.create(req,legacySpace,{...connection,alias:'old',upstreamModel:'model-a'})
    await pool.query(`
      ALTER TABLE vacp_gateway_routes ADD COLUMN base_url text, ADD COLUMN secret_cipher text;
      UPDATE vacp_gateway_routes r SET id=u.id,base_url=u.base_url,secret_cipher=u.secret_cipher
        FROM vacp_gateway_upstreams u WHERE u.id=r.upstream_id;
      ALTER TABLE vacp_gateway_routes DROP COLUMN upstream_id;
      DELETE FROM vacp_gateway_upstreams;
    `)
    await migrateIdentity()
    await migrateIdentity()
    const restored=await gateway.list(req,legacySpace)
    assert.equal(restored.routes[0].id,legacy.upstreamId)
    assert.equal(restored.upstreams.length,1)
    assert.deepEqual(await gateway.discover(req,legacySpace,{upstreamId:legacy.upstreamId}),{models:['model-a','model-b']})
    assert.deepEqual(await gateway.discover(req,workspace,connection),{models:['model-a','model-b']})
    const models=[{alias:'first',upstreamModel:'model-a'},{alias:'second',upstreamModel:'model-b'}]
    assert.deepEqual(await gateway.createBatch(req,workspace,{...connection,models,defaultAlias:'second'}),{count:2})
    const {routes}=await gateway.list(req,workspace)
    assert.deepEqual(routes.map(route=>[route.alias,route.isDefault]),[['first',false],['second',true]])
    assert.deepEqual(routes.map(route=>route.supportsImage),[false,false])
    const sourceRouteId=routes[0].id
    const edit={alias:'first',upstreamModel:'model-a',baseUrl:connection.baseUrl}
    assert.equal((await gateway.edit(req,workspace,sourceRouteId,{...edit,supportsImage:true})).supportsImage,true)
    assert.equal((await gateway.edit(req,workspace,sourceRouteId,edit)).supportsImage,true)
    await assert.rejects(gateway.edit(req,workspace,sourceRouteId,{...edit,supportsImage:'true'}),{status:400})
    const accounts=new AgentPluginAccountController()
    const grant=await accounts.login({...credentials,device:'DSH Desktop',plugin:'dsh',version:'0.0.1'})
    const pluginReq={headers:{authorization:'Bearer '+grant.accountToken}}
    const limits=async()=> (await accounts.workspaces(pluginReq)).find(space=>space.id===workspace).modelLimits
    assert.equal((await limits()).first.supportsImage,true)
    assert.equal((await limits()).second.supportsImage,false)
    await gateway.edit(req,workspace,sourceRouteId,{...edit,supportsImage:false})
    assert.equal((await limits()).first.supportsImage,false)
    assert.deepEqual(await gateway.discover(req,workspace,{sourceRouteId}),{models:['model-a','model-b']})
    await assert.rejects(gateway.createBatch(req,workspace,{
      sourceRouteId,models:[{alias:'rolled-back',upstreamModel:'model-a'},models[0]],defaultAlias:'rolled-back',
    }),{status:409})
    assert.deepEqual((await gateway.list(req,workspace)).routes.map(route=>[route.alias,route.isDefault]),[['first',false],['second',true]])
    await gateway.createBatch(req,workspace,{sourceRouteId,supportsImage:true,models:[{alias:'vision',upstreamModel:'model-a'}]})
    assert.equal((await limits()).vision.supportsImage,true)
    const plugin=new AgentPluginModelsController()
    const {upstreams}=await plugin.upstreams(pluginReq,workspace)
    assert.equal(upstreams.length,1)
    assert.equal(upstreams[0].modelCount,3)
    assert.ok(routes.every(route=>route.upstreamId===upstreams[0].id))
    const saved=await plugin.addUpstream(pluginReq,workspace,{...connection,label:'Provider'})
    assert.deepEqual(Object.keys(saved).sort(),['baseUrl','id','label'])
    const upstreamId=saved.id
    const source={upstreamId}
    assert.deepEqual(await plugin.discover(pluginReq,workspace,source),{models:['model-a','model-b']})
    const {id:other}=await identity.create(req,{name:'Other'})
    await assert.rejects(plugin.discover(pluginReq,other,source),{status:404})
    await assert.rejects(gateway.createBatch(req,other,{...source,models}),{status:404})
    await assert.rejects(plugin.editUpstream(pluginReq,workspace,upstreamId,{label:'Provider',baseUrl:'https://example.test/v1'}),{status:400})
    const selected=models.map(model=>({...model,alias:'new-'+model.alias}))
    await plugin.createBatch(pluginReq,workspace,{...source,models:selected})
    await assert.rejects(plugin.deleteUpstream(pluginReq,workspace,upstreamId),{status:409})
    expectedKey='rotated-key'
    await gateway.editUpstream(req,workspace,upstreamId,{...saved,upstreamKey:expectedKey})
    const after=await gateway.list(req,workspace)
    assert.doesNotMatch(JSON.stringify(after),/rotated-key|fixture-key|provider=fixture|secret_cipher/)
    const bound=after.routes.filter(route=>route.upstreamId===upstreamId)
    assert.equal(bound.length,2)
    for(const route of bound) {
      assert.deepEqual(await gateway.discover(req,workspace,{sourceRouteId:route.id}),{models:['model-a','model-b']})
      await gateway.edit(req,workspace,route.id,{...route,upstreamId:upstreams[0].id})
    }
    await plugin.deleteUpstream(pluginReq,workspace,upstreamId)
    await assert.rejects(plugin.discover(pluginReq,workspace,source),{status:404})
    await pool.query("UPDATE vacp_plugin_accounts SET expires_at=now()-interval '1 minute'")
    await assert.rejects(plugin.upstreams(pluginReq,workspace),{status:403})
  } finally {
    upstream.close()
    await pool.end()
    await db.query('DROP SCHEMA ' + schema + ' CASCADE')
    await db.end()
  }
})
