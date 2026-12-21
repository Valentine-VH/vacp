import assert from 'node:assert/strict'
import { Module } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter } from '@nestjs/platform-fastify'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import pg from 'pg'

function mockReply() {
  const raw = Object.assign(new EventEmitter(), {statusCode:200, writableFinished:true, destroyed:false})
  let status = 200
  let body
  const res = {
    raw,
    code(value) { status = value; raw.statusCode = value; return res },
    header() { return res },
    send(value) { body = value; raw.emit('finish'); return value },
  }
  return {res, status: () => status, body: () => body}
}

test('gateway relays upstream client errors and distinguishes context overflow', {
  skip: !process.env.VACP_TEST_DATABASE_URL,
}, async () => {
  const schema = 'gateway_errors_' + randomUUID().replaceAll('-', '')
  const url = new URL(process.env.VACP_TEST_DATABASE_URL)
  const db = new pg.Client({connectionString:url.href})
  await db.connect()
  await db.query('CREATE SCHEMA ' + schema)
  url.searchParams.set('options','-c search_path='+schema)
  process.env.DATABASE_URL=url.href
  process.env.VACP_GATEWAY_ENCRYPTION_KEY='11'.repeat(32)

  let scenario = 'context'
  let received
  const upstream=createServer(async(req,res)=>{
    assert.equal(req.method,'POST')
    assert.equal(req.url,'/v1/chat/completions?provider=fixture')
    if (scenario==='success') {
      const chunks=[]
      for await (const chunk of req) chunks.push(chunk)
      received=JSON.parse(Buffer.concat(chunks).toString())
      res.writeHead(200,{'Content-Type':'application/json'}).end('{"choices":[{"message":{"role":"assistant","content":"ok"}}]}')
    } else if (scenario==='context') {
      res.writeHead(400,{'Content-Type':'application/json'}).end(JSON.stringify({
        error:{message:"This model's maximum context length is 245760 tokens. However, you requested 250000 tokens.",
          type:'invalid_request_error',code:'context_length_exceeded'},
      }))
    } else if (scenario==='badrequest') {
      res.writeHead(400,{'Content-Type':'application/json'}).end('{"error":{"message":"Invalid message format"}}')
    } else if (scenario==='ratelimit') {
      res.writeHead(429,{'Content-Type':'application/json'}).end('{"error":{"message":"Rate limit reached"}}')
    } else {
      res.writeHead(500,{'Content-Type':'text/plain'}).end('internal boom')
    }
  })
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve))
  const origin='http://127.0.0.1:'+upstream.address().port
  process.env.VACP_GATEWAY_ALLOWED_ORIGINS=origin
  const {migrateIdentity,pool}=await import('../dist/database.js')
  const {IdentityController}=await import('../dist/identity.js')
  const {allowGatewayImageRequests,ModelGatewayAdminController,ModelGatewayController}=await import('../dist/model-gateway.js')
  try {
    await migrateIdentity()
    const identity=new IdentityController()
    const gateway=new ModelGatewayAdminController()
    const credentials={email:'admin@example.test',password:'fixture-password'}
    await identity.register(credentials)
    let cookie
    await identity.login(credentials,{header:(_,value)=>{cookie=value.split(';')[0]}})
    const adminReq={headers:{cookie}}
    const {id:workspace}=await identity.create(adminReq,{name:'GatewayErrors'})
    const connection={baseUrl:origin+'/v1/chat/completions?provider=fixture',upstreamKey:'fixture-key'}
    await gateway.createBatch(adminReq,workspace,{...connection,
      models:[{alias:'flash',upstreamModel:'model-a'}],defaultAlias:'flash',supportsImage:true})
    const {routes}=await gateway.list(adminReq,workspace)
    // Simulate a shared key issued before the management API became read-only.
    const key={id:randomUUID(),token:'vacp_gw_'+randomBytes(32).toString('base64url')}
    await pool.query(`INSERT INTO vacp_gateway_keys(id,workspace_id,route_id,label,prefix,token_hash,rpm)
      VALUES ($1,$2,$3,'existing',$4,$5,60)`,
      [key.id,workspace,routes[0].id,key.token.slice(0,14),createHash('sha256').update(key.token).digest('hex')])
    const gatewayChat=new ModelGatewayController()
    const chat=async (content='hi') => {
      const reply=mockReply()
      await gatewayChat.chat({headers:{authorization:'Bearer '+key.token}},reply.res,
        {model:'flash',messages:[{role:'user',content}]})
      return reply
    }

    scenario='success'
    const imageContent=[
      {type:'text',text:'describe this image'},
      {type:'image_url',image_url:{url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRfoAAAAASUVORK5CYII='}},
    ]
    for (const content of [imageContent,'hi']) {
      assert.equal((await chat(content)).status(),200)
      assert.deepEqual(received.messages,[{role:'user',content}])
      assert.equal(received.model,'model-a')
    }

    const adapter=new FastifyAdapter()
    allowGatewayImageRequests(adapter)
    class GatewayTestModule {}
    Module({controllers:[ModelGatewayController,ModelGatewayAdminController]})(GatewayTestModule)
    const app=await NestFactory.create(GatewayTestModule,adapter,{logger:false})
    try {
      await app.init()
      const http=adapter.getInstance()
      const path='/api/v1/workspaces/'+workspace+'/model-gateway'
      const listKeys=async()=>{
        const result=await http.inject({method:'GET',url:path,headers:{cookie}})
        assert.equal(result.statusCode,200)
        return result.json().keys
      }
      const before=await listKeys()
      assert.deepEqual(before.map(k=>k.id),[key.id])
      assert.equal(before[0].revokedAt,null)
      for (const [method,suffix,payload] of [
        ['POST','/keys',{label:'new',routeId:routes[0].id,rpm:60}],
        ['PATCH','/keys/'+key.id+'/use-case',{useCase:'edited'}],
        ['POST','/keys/'+key.id+'/revoke',{}],
      ]) {
        const denied=await http.inject({method,url:path+suffix,headers:{cookie},payload})
        assert.equal(denied.statusCode,403)
        assert.match(denied.json().message,/网关 Key 仅供查看/)
      }
      assert.deepEqual(await listKeys(),before)
      const request={method:'POST',url:'/v1/chat/completions',headers:{authorization:'Bearer '+key.token}}
      const message={role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+'A'.repeat(2*1024*1024)}}]}
      const response=await http.inject({...request,payload:{model:'flash',messages:[message]}})
      assert.equal(response.statusCode,200)
      assert.deepEqual(received.messages,[message])
      const tooLarge=await http.inject({...request,payload:{model:'flash',messages:[{role:'user',content:'A'.repeat(8*1024*1024)}]}})
      assert.equal(tooLarge.statusCode,413)
    } finally {
      await app.close()
    }

    scenario='context'
    {
      const reply=await chat()
      assert.equal(reply.status(),400)
      assert.equal(reply.body().error.code,'context_length_exceeded')
      assert.match(reply.body().error.message,/maximum context length/)
    }

    scenario='badrequest'
    {
      const reply=await chat()
      assert.equal(reply.status(),400)
      assert.equal(reply.body().error.code,'upstream_rejected')
      assert.equal(reply.body().error.message,'Upstream rejected the request with HTTP 400')
    }

    scenario='ratelimit'
    {
      const reply=await chat()
      assert.equal(reply.status(),429)
      assert.equal(reply.body().error.code,'upstream_rate_limit')
    }

    scenario='server'
    {
      const reply=await chat()
      assert.equal(reply.status(),502)
      assert.equal(reply.body().error.code,'upstream_error')
      assert.match(reply.body().error.message,/Upstream model request failed/)
      assert.doesNotMatch(reply.body().error.message,/internal boom/)
    }
  } finally {
    upstream.close()
    await pool.end()
    await db.query('DROP SCHEMA ' + schema + ' CASCADE')
    await db.end()
  }
})
