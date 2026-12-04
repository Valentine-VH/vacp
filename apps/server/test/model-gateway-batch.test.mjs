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
  const upstream=createServer((req,res)=>{
    if (req.method!=='GET' || req.url!=='/v1/models?provider=fixture' || req.headers.authorization!=='Bearer fixture-key') {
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
  const {ModelGatewayAdminController}=await import('../dist/model-gateway.js')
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
    assert.deepEqual(await gateway.discover(req,workspace,connection),{models:['model-a','model-b']})
    const models=[{alias:'first',upstreamModel:'model-a'},{alias:'second',upstreamModel:'model-b'}]
    assert.deepEqual(await gateway.createBatch(req,workspace,{...connection,models,defaultAlias:'second'}),{count:2})
    const {routes}=await gateway.list(req,workspace)
    assert.deepEqual(routes.map(route=>[route.alias,route.isDefault]),[['first',false],['second',true]])
    const sourceRouteId=routes[0].id
    assert.deepEqual(await gateway.discover(req,workspace,{sourceRouteId}),{models:['model-a','model-b']})
    await assert.rejects(gateway.createBatch(req,workspace,{
      sourceRouteId,models:[{alias:'rolled-back',upstreamModel:'model-a'},models[0]],defaultAlias:'rolled-back',
    }),{status:409})
    assert.deepEqual((await gateway.list(req,workspace)).routes.map(route=>[route.alias,route.isDefault]),[['first',false],['second',true]])
  } finally {
    upstream.close()
    await pool.end()
    await db.query('DROP SCHEMA ' + schema + ' CASCADE')
    await db.end()
  }
})
