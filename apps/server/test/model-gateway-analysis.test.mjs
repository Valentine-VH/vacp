import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import test from 'node:test'
import pg from 'pg'

// Import the gateway only after binding its database pool to a private schema.
test('session analysis uses the displayed workspace model, checks access and accounts for each call', {
  skip: !process.env.VACP_TEST_DATABASE_URL,
}, async () => {
  const schema='analysis_gateway_'+randomUUID().replaceAll('-','')
  const url=new URL(process.env.VACP_TEST_DATABASE_URL)
  const db=new pg.Client({connectionString:url.href})
  await db.connect()
  await db.query('CREATE SCHEMA '+schema)
  url.searchParams.set('options','-c search_path='+schema)
  process.env.DATABASE_URL=url.href
  process.env.VACP_GATEWAY_ENCRYPTION_KEY='11'.repeat(32)
  const received=[]
  let status=200
  const upstream=createServer(async (req,res)=>{
    const chunks=[]
    for await (const chunk of req) chunks.push(chunk)
    received.push({path:req.url,auth:req.headers.authorization,body:JSON.parse(Buffer.concat(chunks))})
    res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(status===200 ? {
      choices:[{message:{content:'example result'}}],usage:{prompt_tokens:20,completion_tokens:10},
    } : {error:{message:'private upstream detail'}}))
  })
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve))
  const origin='http://127.0.0.1:'+upstream.address().port
  process.env.VACP_GATEWAY_ALLOWED_ORIGINS=origin
  const {migrateIdentity,pool}=await import('../dist/database.js')
  const {IdentityController}=await import('../dist/identity.js')
  const {ModelGatewayAdminController,analysisModel,runAnalysisModel}=await import('../dist/model-gateway.js')
  try {
    await migrateIdentity()
    const identity=new IdentityController()
    const gateway=new ModelGatewayAdminController()
    const credentials={email:'owner@example.test',password:'fixture-password'}
    const owner=await identity.register(credentials)
    let cookie
    await identity.login(credentials,{header:(_,value)=>{cookie=value.split(';')[0]}})
    const req={headers:{cookie}}
    const {id:workspace}=await identity.create(req,{name:'Gateway'})
    const {id:user}=await identity.register({...credentials,email:'member@example.test'})
    assert.equal(await analysisModel(workspace,owner.id),null)
    await gateway.createBatch(req,workspace,{
      baseUrl:origin+'/v1?provider=fixture',upstreamKey:'fixture-key',maxOutputTokens:1024,
      models:[{alias:'alpha',upstreamModel:'model-a'},{alias:'beta',upstreamModel:'model-b'}],defaultAlias:'beta',
    })
    const model=await analysisModel(workspace,owner.id)
    assert.deepEqual(model,{id:model.id,alias:'beta'})
    const messages=[{role:'system',content:'Summarize'},{role:'user',content:'Test'}]
    const run=()=>runAnalysisModel(workspace,user,model.id,messages)
    assert.equal(await analysisModel(workspace,user),null)
    await assert.rejects(run(),{status:403})
    await pool.query("INSERT INTO vacp_members VALUES ($1,$2,'viewer')",[workspace,user])
    assert.equal(await analysisModel(workspace,user),null)
    await assert.rejects(run(),{status:403})
    await pool.query("UPDATE vacp_members SET role='member' WHERE user_id=$1",[user])
    await assert.rejects(runAnalysisModel(workspace,user,model.id,[{role:'user',content:'中'.repeat(40000)}]),{status:400})
    assert.equal(await run(),'example result')
    assert.deepEqual(received,[{path:'/v1/chat/completions?provider=fixture',auth:'Bearer fixture-key',
      body:{model:'model-b',stream:false,max_tokens:1024,messages}}])
    status=500
    await assert.rejects(run(),error=>error.status===502 && !error.message.includes('private upstream detail'))
    const {rows:[usage]}=await pool.query(`
      SELECT sum(requests)::int AS requests,sum(failed)::int AS failed,sum(total_tokens)::int AS total
      FROM vacp_gateway_usage_hourly WHERE workspace_id=$1 AND user_id=$2 AND model='beta' AND use_case='会话提炼'
    `,[workspace,user])
    assert.deepEqual(usage,{requests:2,failed:1,total:30})
    await pool.query(`UPDATE vacp_gateway_plugin_rate SET minute_bucket=date_trunc('minute',now())+interval '1 minute',
      minute_count=60 WHERE workspace_id=$1 AND user_id=$2`,[workspace,user])
    await assert.rejects(run(),{status:429})
    await gateway.setDefault(req,workspace,{routeId:null})
    assert.equal((await analysisModel(workspace,user)).alias,'alpha')
    await assert.rejects(run(),{status:403})
    assert.equal(received.length,2)
  } finally {
    upstream.close()
    await pool.end()
    await db.query('DROP SCHEMA '+schema+' CASCADE')
    await db.end()
  }
})
