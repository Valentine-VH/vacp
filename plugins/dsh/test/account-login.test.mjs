import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { apply } from '../host.js'

test('DSH login persists without an alias and survives a failed model sync', {
  skip:!process.env.DSH_LLMPiAI_DIR,
},async t=>{
  const sdk=resolve(process.env.DSH_LLMPiAI_DIR)
  const dir=await mkdtemp(join(tmpdir(),'vacp-login-'))
  const routes=new Map(), cleanups=[]
  const gatewayCalls=[]
  let mounting, grant, failModels=true, revocations=0
  t.after(async()=>{
    for(const cleanup of cleanups.reverse())cleanup()
    await rm(dir,{force:true,recursive:true})
  })
  const ctx={
    profileContext:{dir,installAnchor:join(sdk,'package.json')},connection:{},
    pluginPackages:{packageOf(name){
      const dir=join(sdk,'node_modules',name)
      return {dir,manifest:JSON.parse(readFileSync(join(dir,'package.json'),'utf8'))}
    }},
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
    get(){},inject(names,fn){if(names.includes('webServer'))mounting=fn(ctx)},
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
    if(path.endsWith('/login'))return Response.json({user:{email:'test@example.test'},accountToken:'test'})
    if(path.endsWith('/workspaces'))return Response.json([{id:'space',role:'member',name:'Test',models:['chat']}])
    if(path.endsWith('/instance'))return new Response(null,{status:204})
    if(path.endsWith('/session') && init.method==='DELETE')revocations++
    return new Response(null,{status:204})
  })
  apply(ctx)
  await mounting
  async function account(method,body){
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[])
    Object.assign(req,{method,headers:{'x-vacp-account-action':'1','content-type':'application/json'}})
    let status, data
    await routes.get('/api/vacp-plugin/account')(req,{
      writeHead(value){status=value},end(value){data=JSON.parse(value)},
    },{principal:{kind:'owner'}})
    assert.equal(status,200,JSON.stringify(data))
    return data
  }
  const loggedOut=await account('GET')
  assert.ok(loggedOut.pluginBuild>0)
  const result=await account('POST',{address:'http://example.test',fingerprint:'a'.repeat(64),
    email:'test@example.test',password:'fixture-password'})
  assert.equal(result.account.email,'test@example.test')
  assert.match(result.message,/模型.*同步失败/)
  assert.equal(grant.payload.token,'test')
  assert.equal(revocations,0)
  failModels=false
  assert.equal((await account('GET')).message,undefined)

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
})
