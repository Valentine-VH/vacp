import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import test from 'node:test'
import { createWorkspaceModels } from '../models.js'

// Point to packages/llm/llm-pi-ai in a built DSH checkout to exercise its actual picker metadata.
test('service aliases refresh the DSH model picker without changing model routes', {
  skip: !process.env.DSH_LLMPiAI_DIR,
},async()=>{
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
  const account={address:'http://127.0.0.1:5777',token:'test'}
  const spaces=[{id:'a',name:'设计组',models:['chat']},{id:'b',name:'研发组',models:['chat']}]
  registry.sync(account,spaces)
  const before=await adapter.listModels('vacp-a')
  assert.equal(adapter.providerInfo('vacp-a').name,'VACP · 设计组')
  registry.rename('正式环境')
  assert.equal(refreshes,1)
  assert.equal(adapter.providerInfo('vacp-b').name,'正式环境 · 研发组')
  registry.sync({...account,name:'正式环境'},spaces)
  assert.equal(refreshes,1)
  assert.deepEqual(adapter.providerInfo('vacp-a'),{id:'vacp-a',name:'正式环境 · 设计组'})
  assert.deepEqual(await adapter.listModels('vacp-a'),before)
  registry.sync({...account,name:'测试环境'},spaces)
  assert.equal(adapter.providerInfo('vacp-a').name,'测试环境 · 设计组')
  registry.rename('')
  assert.equal(adapter.providerInfo('vacp-b').name,'VACP · 研发组')
  assert.deepEqual(routes,['vacp-a','vacp-b'])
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
  assert.deepEqual(routes,[])
})
