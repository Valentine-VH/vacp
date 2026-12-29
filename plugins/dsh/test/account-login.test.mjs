import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../host.js'
import { createVacpClient } from '../account-client.js'
import { transportConfig } from '../encrypted-transport.js'
import { writeBinding } from '../resource-bindings.js'
import { plannerDownload } from '../../../apps/server/src/official-skills.ts'
import { dshSdk } from './dsh-sdk.mjs'

test('HTTP service addresses keep their scheme and require the pinned connector before account requests',()=>{
  const origin='http://vacp.example.test:5777'
  const fingerprint='a'.repeat(64)
  assert.deepEqual(transportConfig(origin+'/',fingerprint),{address:origin,fingerprint,routeMode:'auto'})
  assert.throws(()=>transportConfig(origin,'invalid'),/fingerprint/)
  assert.throws(()=>createVacpClient(origin),/HTTP.*加密连接.*证书指纹/)
  assert.doesNotThrow(()=>createVacpClient('http://127.0.0.1:51001'))
  assert.doesNotThrow(()=>createVacpClient('https://vacp.example.test'))
})

test('DSH with a separate authentication service injects it before mounting account routes',()=>{
  let injected=false
  apply({inject(names,open){
    if (!names.includes('webServer')) return
    assert.ok(names.includes('connection'))
    assert.ok(!names.includes('connection.authentication'))
    open({
      get:key=>key==='connection.authentication'?{}:undefined,
      inject(deps,mount){
        assert.deepEqual(deps,['connection.authentication'])
        assert.equal(typeof mount,'function')
        injected=true
      },
    })
  }})
  assert.ok(injected)
})

test('DSH login persists without an alias and survives a failed model sync', {
  skip:!process.env.DSH_LLMPiAI_DIR,
},async t=>{
  const {installAnchor,pluginPackages}=dshSdk()
  const dir=await mkdtemp(join(tmpdir(),'vacp-login-'))
  const routes=new Map(), cleanups=[]
  const gatewayCalls=[], logins=[], reports=[]
  let activeSkill,downloads=0
  let mounting, grant, failModels=true, revocations=0, remoteInjection
  t.after(async()=>{
    for(const cleanup of cleanups.reverse())cleanup()
    await rm(dir,{force:true,recursive:true})
  })
  const ctx={
    profileContext:{dir,installAnchor},pluginPackages,
    modelController:{catalog:async()=>({groups:[]})},
    credentials:{
      readRecord:async()=>grant,
      modifyRecord:async(_,mutate)=>{
        const record=await mutate()
        assert.deepEqual(record,JSON.parse(JSON.stringify(record)))
        grant=record
      },
    },
    llm:{registerAdapter(){
      if(failModels)throw Error('simulated provider failure')
      return Object.assign(()=>{}, {replace(){}})
    }},
    get:key=>ctx[key],inject(names,fn){
      if(names.includes('skills'))fn({...ctx,skills:{register(skill){activeSkill=skill;return ()=>{activeSkill=undefined}}}})
      if(names.includes('sessionController')) remoteInjection={names,fn}
      if(names.includes('webServer')){
        // Desktop exposes connection.admit without a separate verifier.
        if(names.includes('connection.authentication'))return
        assert.ok(names.includes('connection'))
        mounting=fn(ctx)
      }
    },
    effect(fn){const cleanup=fn();if(typeof cleanup==='function')cleanups.push(cleanup)},
    webServer:{register(route){routes.set(route.path,route.handler)}},
  }
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    const path=new URL(url).pathname
    if(path.includes('/model-gateway/')){
      assert.equal(init.headers.get('Authorization'),'Bearer test')
      gatewayCalls.push([path.split('/model-gateway/')[1],init.method,init.body&&JSON.parse(init.body)])
      if(path.endsWith('/upstreams'))return Response.json(init.method==='GET'?{upstreams:[]}:{id:'key'})
      if(path.endsWith('/upstream-models'))return Response.json({models:['chat']})
      if(path.endsWith('/routes/batch'))return Response.json({count:1})
    }
    if(path.endsWith('/login')){
      logins.push(JSON.parse(init.body))
      return Response.json({user:{email:'test@example.test'},accountToken:'test'})
    }
    if(path.endsWith('/workspaces'))return Response.json([{id:'space',role:'member',name:'Test',models:['chat']}])
    if(path.endsWith('/space/session'))return Response.json({accessToken:'resources',expiresAt:new Date(Date.now()+60000)})
    if(path.endsWith('/skills/'+plannerDownload.id)){
      assert.equal(init.headers.get('Authorization'),'Bearer resources')
      downloads++
      return Response.json(plannerDownload)
    }
    if(path.endsWith('/instance') && init.method==='PUT'){
      reports.push(JSON.parse(init.body))
      return new Response(null,{status:204})
    }
    if(path.endsWith('/session') && init.method==='DELETE')revocations++
    return new Response(null,{status:204})
  })
  apply(ctx)
  await mounting
  assert.ok(routes.has('/api/vacp-plugin/account'))
  assert.ok(routes.has('/api/vacp-plugin/account/services'))
  for(const [kind,method,expected] of [['guest','GET',403],['owner','POST',405]]){
    let status
    for(const path of ['local-planner','local-codex']){
      await routes.get('/api/vacp-plugin/'+path)({method},{writeHead(code){status=code},end(){}},{principal:{kind}})
      assert.equal(status,expected)
    }
  }
  async function account(method,body,expected=200){
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[])
    Object.assign(req,{method,headers:{'x-vacp-account-action':'1','content-type':'application/json'}})
    let status, data
    await routes.get('/api/vacp-plugin/account')(req,{
      writeHead(value){status=value},end(value){data=JSON.parse(value)},
    },{principal:{kind:'owner'}})
    assert.equal(status,expected,JSON.stringify(data))
    return data
  }
  const loggedOut=await account('GET')
  assert.ok(loggedOut.pluginBuild>0)
  const codeLogin={address:'http://example.test',fingerprint:'a'.repeat(64),verifier:'v'.repeat(43)}
  await t.test('a request, identifier or truncated code never reaches the login endpoint',async()=>{
    for (const code of ['dsh:'+'a'.repeat(64),'a'.repeat(64),'A1B2C3D4','b'.repeat(30),'a'.repeat(21)]) {
      const {message}=await account('POST',{...codeLogin,code},400)
      assert.match(message,code.length>=64?/授权请求.*Web/:/一次性授权码/)
      assert.doesNotMatch(message,/指纹|证书/)
    }
    assert.equal(logins.length,0)
  })
  await t.test('account routes require an authenticated owner peer from DSH',async()=>{
    const owner={principal:{kind:'owner'}}
    const guest={principal:{kind:'guest'}}
    const expired={...owner,signal:AbortSignal.abort()}
    const request={method:'GET',headers:{}}
    async function statusFor(peer,req=request) {
      let status
      await routes.get('/api/vacp-plugin/account')(req,{
        writeHead(value){status=value},end(){},
      },peer)
      return status
    }
    assert.equal(await statusFor(undefined),403)
    const checked=[]
    ctx.connection={admit(req){checked.push(req);return {peer:owner}}}
    try {
      assert.equal(await statusFor(undefined),200)
      assert.equal(checked[0],request)
      for (const peer of [guest,expired,null,{}]) {
        assert.equal(await statusFor(peer),403)
        assert.equal(await statusFor(peer,{method:'DELETE',headers:{'x-vacp-account-action':'1'}}),403)
      }
      assert.equal(checked.length,1)
      for (const admission of [{peer:guest},{peer:expired},{rejection:401},undefined]) {
        ctx.connection.admit=()=>admission
        assert.equal(await statusFor(undefined),403)
      }
      ctx.connection.admit=()=>{throw Error('DSH is shutting down')}
      assert.equal(await statusFor(undefined),403)
    } finally {delete ctx.connection}
  })
  const result=await account('POST',{address:'http://example.test',fingerprint:'a'.repeat(64),
    email:'test@example.test',password:'fixture-password'})
  assert.equal(result.account.email,'test@example.test')
  assert.equal(logins.at(-1).version,loggedOut.pluginVersion)
  assert.equal(reports.at(-1).instanceId,result.instanceId)
  assert.equal(reports.at(-1).version,loggedOut.pluginVersion+' B'+loggedOut.pluginBuild)
  assert.match(result.message,/模型.*同步失败/)
  assert.equal(grant.payload.token,'test')
  assert.equal(revocations,0)
  failModels=false
  assert.equal((await account('GET')).message,undefined)
  await t.test('the planner refreshes an enabled binding once after an upgrade',async()=>{
    const owner={serverAddress:grant.payload.address,email:grant.payload.email}
    assert.equal(downloads,0)
    await writeBinding(dir,owner,'@skills',{official:[plannerDownload.id]})
    await account('GET')
    assert.equal(activeSkill?.name,'acp-plan')
    await account('GET')
    assert.equal(downloads,1)
    await writeBinding(dir,owner,'@skills',{official:[]})
    await account('GET')
    assert.equal(activeSkill,undefined)
  })
  await t.test('a missing catalog is a separate capability, and only a signed-in idle owner can prepare a host update',async()=>{
    const controller=ctx.modelController
    const owner={principal:{kind:'owner'}}
    async function readiness(peer=owner,method='GET',headers={'x-vacp-account-action':'1'}) {
      let status,body
      await routes.get('/api/vacp-plugin/desktop-update')({method,headers},{
        writeHead(code){status=code},end(data){body=JSON.parse(data)},
      },peer)
      return status===200?body.state:status
    }
    assert.equal(await readiness(),'inactive')
    delete ctx.modelController
    assert.deepEqual(remoteInjection.names.slice().sort(),['fileUploads','sessionController','workspaceRegistry'])
    const remoteCleanups=[]
    const scope={...ctx,sessionController:{},workspaceRegistry:{list:()=>[]},fileUploads:{},on(){},
      effect(fn){const cleanup=fn();if(typeof cleanup==='function')remoteCleanups.push(cleanup)}}
    remoteInjection.fn(scope)
    try {
      const ready=await account('GET')
      assert.ok(ready.remoteConversations)
      assert.deepEqual(ready.missingRemoteServices,[])
      assert.equal(ready.needsModelCatalog,true)
    } finally { for(const cleanup of remoteCleanups.reverse())cleanup() }
    const view=await account('GET')
    assert.equal(view.needsModelCatalog,true)
    assert.equal(view.message,undefined)
    assert.equal(grant.payload.token,'test')
    assert.equal(await readiness({principal:{kind:'guest'}}),403)
    assert.equal(await readiness(owner,'GET',{}),403)
    assert.equal(await readiness(owner,'POST'),405)
    assert.equal(await readiness(),'busy')
    const agent={status:'running',inbox:{hasPending:false}}
    ctx.agents={list:()=>[agent]}
    assert.equal(await readiness(),'busy')
    agent.status='idle'
    agent.inbox.hasPending=true
    assert.equal(await readiness(),'busy')
    agent.inbox.hasPending=false
    assert.equal(await readiness(),'idle')
    const stored=grant
    grant=undefined
    assert.equal(await readiness(),'inactive')
    grant=stored
    delete ctx.agents
    ctx.modelController=controller
    assert.equal((await account('GET')).needsModelCatalog,false)
    assert.equal(await readiness(),'inactive')
  })

  await t.test('DSH uses the saved platform ID for discovery and batch import',async()=>{
    const workspace='22222222-2222-4444-8888-222222222222'
    const endpoint='/api/vacp-plugin/models'
    async function models(body){
      const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[])
      Object.assign(req,{url:endpoint+'?workspace='+workspace,method:body?'POST':'GET',
        headers:{'x-vacp-account-action':'1','content-type':'application/json'}})
      let result
      await routes.get(endpoint)(req,{writeHead(){},end(value){result=JSON.parse(value)}},{principal:{kind:'owner'}})
      return result
    }
    assert.deepEqual(await models(),{upstreams:[]})
    const saved=await models({action:'save',label:'test',baseUrl:'https://example.test/v1',upstreamKey:'test-only'})
    const upstreamId=saved.id
    assert.deepEqual(await models({action:'discover',upstreamId}),{models:['chat']})
    const batch={upstreamId,models:[{alias:'chat',upstreamModel:'chat'}]}
    assert.equal((await models(batch)).count,1)
    assert.deepEqual(gatewayCalls.slice(2),[['upstream-models','POST',{upstreamId:'key'}],['routes/batch','POST',batch]])
  })
  await t.test('DSH accepts all five code groups with paste whitespace and retains the proof',async()=>{
    await account('DELETE')
    const result=await account('POST',{...codeLogin,code:'  abcd - 1234 - 5678 - 90ef - aaaa  '})
    assert.equal(result.account.email,'test@example.test')
    assert.equal(logins.at(-1).code,'ABCD1234567890EFAAAA')
    assert.equal(logins.at(-1).verifier,codeLogin.verifier)
    assert.equal(logins.at(-1).console,true)
    assert.ok(!('password' in logins.at(-1)))
  })
})
