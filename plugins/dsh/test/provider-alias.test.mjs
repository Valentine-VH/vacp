import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join,resolve } from 'node:path'
import test from 'node:test'
import { createWorkspaceModels } from '../models.js'

// Point to packages/llm/llm-pi-ai in a built DSH checkout to exercise its actual picker metadata.
async function mount(t) {
  const dir=resolve(process.env.DSH_LLMPiAI_DIR)
  let adapter, routes, refreshes=0
  const registry=await createWorkspaceModels({
    profileContext:{installAnchor:join(dir,'package.json')},
    pluginPackages:{packageOf(name){
      const pkg=join(dir,'node_modules',name)
      return {dir:pkg,manifest:JSON.parse(readFileSync(join(pkg,'package.json'),'utf8'))}
    }},
    llm:{registerAdapter(ids,registered){
      adapter=registered
      routes=ids
      return Object.assign(()=>{}, {replace(ids){routes=ids;refreshes++}})
    }},
  })
  t.after(()=>registry.dispose())
  return {registry,get adapter(){return adapter},get routes(){return routes},get refreshes(){return refreshes}}
}

const account={address:'http://127.0.0.1:5777',token:'test'}
test('service aliases refresh the DSH model picker without changing model routes', {
  skip: !process.env.DSH_LLMPiAI_DIR,
},async t=>{
  const host=await mount(t)
  const {registry}=host
  const spaces=[{id:'a',name:'设计组',models:['chat']},{id:'b',name:'研发组',models:['chat']}]
  registry.sync(account,spaces)
  const {adapter}=host
  const before=await adapter.listModels('vacp-a')
  assert.equal(adapter.providerInfo('vacp-a').name,'VACP · 设计组')
  registry.rename('正式环境')
  assert.equal(host.refreshes,1)
  assert.equal(adapter.providerInfo('vacp-b').name,'正式环境 · 研发组')
  registry.sync({...account,name:'正式环境'},spaces)
  assert.equal(host.refreshes,1)
  assert.deepEqual(adapter.providerInfo('vacp-a'),{id:'vacp-a',name:'正式环境 · 设计组'})
  assert.deepEqual(await adapter.listModels('vacp-a'),before)
  registry.sync({...account,name:'测试环境'},spaces)
  assert.equal(adapter.providerInfo('vacp-a').name,'测试环境 · 设计组')
  registry.rename('')
  assert.equal(adapter.providerInfo('vacp-b').name,'VACP · 研发组')
  assert.deepEqual(host.routes,['vacp-a','vacp-b'])
  assert.deepEqual(before[0].inputModalities,['text'])
  const spacesWithVision=[{...spaces[0],modelLimits:{chat:{supportsImage:true}}},spaces[1]]
  registry.sync({...account,name:'正式环境'},spacesWithVision)
  assert.deepEqual((await adapter.listModels('vacp-a'))[0].inputModalities,['text','image'])
  const imageTarget=(width,height)=>adapter.imageRequestTarget('vacp-a','chat',{width,height})
  // DSH split maxBytes into a hard cap and an encoding target. Both forms
  // must supply finite limits, even for profiles created outside its parser.
  const mib=1024*1024
  const small=imageTarget(300,200)
  const limits='maxBytes' in small ? {maxBytes:mib} : {maxImageBytes:mib,imageTargetBytes:mib}
  assert.deepEqual(small,{width:300,height:200,...limits})
  assert.deepEqual(imageTarget(4096,4096),{width:2048,height:2048,...limits})
  assert.deepEqual((await adapter.listModels('vacp-b'))[0].inputModalities,['text'])
  registry.sync({...account,name:'正式环境'},spaces)
  assert.deepEqual(await adapter.listModels('vacp-a'),before)
  registry.dispose()
  assert.deepEqual(host.routes,[])
})

test('refreshing another workspace preserves a pending DSH stream and its selected reasoning level', {
  skip: !process.env.DSH_LLMPiAI_DIR, timeout: 12000,
},async t=>{
  const host=await mount(t)
  const {registry}=host
  const chat={id:'a',name:'研发组',models:['chat'],modelLimits:{chat:{reasoningEfforts:['low','high']}}}
  const requests=[]
  const server=createServer(async (req,res)=>{
    let body=''
    for await (const data of req) body+=data
    requests.push({url:req.url,auth:req.headers.authorization,body:body&&JSON.parse(body)})
    if (req.url.endsWith('/session')) {
      registry.sync(local,[chat,{id:'b',name:'设计组',models:['vision']}])
      res.end(JSON.stringify({accessToken:'space-a',expiresAt:new Date(Date.now()+60000).toISOString()}))
      return
    }
    const event=(delta,finish_reason=null)=>'data: '+JSON.stringify({id:'test',object:'chat.completion.chunk',
      created:123,model:'chat',choices:[{index:0,delta,finish_reason}]})+'\n\n'
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.end(event({role:'assistant',content:'通过'})+event({},'stop')+'data: [DONE]\n\n')
  }).listen(0,'127.0.0.1')
  t.after(()=>{server.closeAllConnections();server.close()})
  await once(server,'listening')
  const local={...account,address:'http://127.0.0.1:'+server.address().port}
  registry.sync(local,[chat])
  let reply=''
  for await (const chunk of host.adapter.stream({
    provider:'vacp-a',model:'chat',reasoningEffort:'high',sessionId:'session',maxTokens:1024,
    messages:[{role:'user',content:[{type:'text',text:'测试'}]}],signal:AbortSignal.timeout(7000),
  })) if (chunk.type==='text-delta') reply+=chunk.text
  assert.equal(reply,'通过')
  assert.deepEqual(host.routes,['vacp-a','vacp-b'])
  assert.deepEqual(requests.map(({url,auth})=>[url,auth]),[
    ['/api/v1/agent-plugin-auth/account/workspaces/a/session','Bearer test'],
    ['/v1/chat/completions','Bearer space-a'],
  ])
  assert.equal(requests[1].body.model,'chat')
  assert.equal(requests[1].body.reasoning_effort,'high')
  assert.equal(requests[1].body.stream,true)
})

test('picker refresh coalesces concurrent reads, respects newer syncs and cannot revive a signed-out account', {
  skip: !process.env.DSH_LLMPiAI_DIR,
},async t=>{
  const host=await mount(t)
  const {registry}=host
  const reads=[]
  t.mock.method(globalThis,'fetch',async(url,{headers,signal})=>{
    assert.equal(url.pathname,'/api/v1/agent-plugin-auth/account/workspaces')
    assert.equal(headers.get('Authorization'),'Bearer test')
    const {promise,resolve}=Promise.withResolvers()
    reads.push({resolve,signal})
    return promise
  })
  registry.sync(account,[])
  const chat={id:'a',name:'工作空间',models:['chat'],modelLimits:{chat:{supportsImage:true}}}
  const web=registry.refresh(account), mobile=registry.refresh({...account})
  assert.equal(reads.length,1)
  registry.rename('生产')
  reads[0].resolve(Response.json([chat]))
  assert.deepEqual(await Promise.all([web,mobile]),[1,1])
  assert.equal(host.adapter.providerInfo('vacp-a').name,'生产 · 工作空间')
  assert.equal(registry.supportsImage('vacp-a','chat'),true)
  assert.deepEqual(registry.pickerGroups(account),[{id:'vacp-a',name:'生产 · 工作空间',models:[{id:'chat',name:'chat',supportsImage:true}]}])
  assert.deepEqual(registry.pickerGroups({...account,token:'other'}),[])
  assert.equal(registry.hasModel(account,'vacp-a','chat'),true)
  assert.equal(registry.hasModel({...account,token:'other'},'vacp-a','chat'),false)
  assert.equal(registry.hasModel(account,'vacp-a','removed'),false)
  const unchanged=registry.refresh(account)
  reads[1].resolve(Response.json([chat]))
  await unchanged
  assert.equal(host.refreshes,0)
  const earlier=registry.refresh(account)
  registry.sync(account,[{...chat,modelLimits:{chat:{supportsImage:false}}}])
  reads[2].resolve(Response.json([chat]))
  await earlier
  assert.equal(registry.supportsImage('vacp-a','chat'),false)
  assert.equal(host.refreshes,1)
  const failed=registry.refresh(account)
  reads[3].resolve(new Response(null,{status:503}))
  await assert.rejects(failed,{status:503})
  const invalid=registry.refresh(account)
  reads[4].resolve(new Response(null,{status:204}))
  await assert.rejects(invalid,/Invalid VACP workspace list/)
  assert.deepEqual(host.routes,['vacp-a'])
  const removed=registry.refresh(account)
  reads[5].resolve(Response.json([]))
  assert.equal(await removed,0)
  assert.deepEqual(host.routes,[])
  const late=registry.refresh(account)
  registry.sync(undefined)
  assert.equal(reads[6].signal.aborted,true)
  reads[6].resolve(Response.json([chat]))
  await assert.rejects(late)
  await assert.rejects(registry.refresh(account))
  assert.equal(reads.length,7)
  assert.deepEqual(host.routes,[])
})
