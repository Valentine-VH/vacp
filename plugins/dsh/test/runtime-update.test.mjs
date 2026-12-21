import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, rm, writeFile, copyFile, cp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import manifest from '../package.json' with {type:'json'}
import { startRuntime,prepareRuntime } from '../runtime-update.js'
import { dshSdk } from './dsh-sdk.mjs'
import { mountRuntime } from '../host.js'

test('a fresh runtime loads new transitive imports and refuses incompatible entry metadata',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vacp-reload-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const pkg=join(dir,'node_modules',manifest.name)
  await mkdir(pkg,{recursive:true})
  const next={...manifest,vacpBuild:manifest.vacpBuild+1}
  const save=()=>writeFile(join(pkg,'package.json'),JSON.stringify(next))
  await save()
  for(const file of next.files) await copyFile(new URL('../'+file,import.meta.url),join(pkg,file))
  await cp(dirname(createRequire(import.meta.url).resolve('undici/package.json')),join(pkg,'node_modules','undici'),{recursive:true})
  const source=await prepareRuntime(dir,manifest,next.vacpBuild)
  assert.equal(typeof source.mount,'function')
  if (process.env.DSH_LLMPiAI_DIR) {
    const sdk=dshSdk()
    const {Context}=await sdk.load('@deepseek-ai/cordis')
    const ctx=new Context(), routes=new Map()
    const services={profileContext:{dir,installAnchor:sdk.installAnchor},pluginPackages:sdk.pluginPackages,
      credentials:{readRecord:async()=>undefined},llm:{},connection:{},
      webServer:{register({path,handler}){
        assert.ok(!routes.has(path),'duplicate '+path)
        routes.set(path,handler)
        return ()=>{routes.delete(path)}
      }}}
    for(const [key,value] of Object.entries(services))ctx.provide(key,value)
    let activate
    const owner=ctx.inject(Object.keys(services),scope=>startRuntime(scope,(s,replace)=>{
      activate=replace
      return mountRuntime(s,replace)
    },manifest,async()=>source))
    async function running(){
      let data
      await routes.get('/api/vacp-plugin/account')({method:'GET',headers:{'x-vacp-account-action':'1'}},
        {writeHead(code){assert.equal(code,200)},end(body){data=JSON.parse(body)}},{principal:{kind:'owner'}})
      return data.pluginBuild
    }
    try {
      await owner
      assert.equal(await running(),manifest.vacpBuild)
      const count=routes.size
      assert.equal(await activate(next.vacpBuild,()=>true),'applied')
      assert.equal(routes.size,count)
      assert.equal(await running(),next.vacpBuild)
    } finally {await owner.dispose()}
    assert.equal(routes.size,0)
  }
  await source.clear()
  await writeFile(join(pkg,'host.js'),"export { version as mountRuntime } from './version.js'")
  for (const n of [1,2]) {
    next.files=[...manifest.files,'version.js']
    next.vacpBuild++
    await save()
    await writeFile(join(pkg,'version.js'),'export const version=()=>'+n)
    const runtime=await prepareRuntime(dir,manifest,next.vacpBuild)
    assert.equal(runtime.mount(),n)
    await runtime.clear()
  }
  next.vacpRuntime=2
  await save()
  await assert.rejects(prepareRuntime(dir,manifest,next.vacpBuild),/入口/)
})

test('DSH Cordis disposes the previous runtime before activation and restores it on failure',
  {skip:!process.env.DSH_LLMPiAI_DIR},async()=>{
  const {Context}=await dshSdk().load('@deepseek-ai/cordis')
  const ctx=new Context()
  ctx.provide('profileContext',{dir:tmpdir()})
  const events=[]
  let switchTo
  const version=v=>(scope,replace)=>{
    switchTo=replace
    events.push('start'+v)
    scope.effect(()=>()=>{events.push('stop'+v)})
    if(v===3) throw Error('failed activation')
  }
  const owner=ctx.inject(['profileContext'],scope=>startRuntime(scope,version(1),manifest,
    async(_,__,build)=>({mount:version(build),clear:async()=>{}})))
  await owner
  assert.equal(await switchTo(2,()=>true),'applied')
  assert.equal(await switchTo(3,()=>true),'restart')
  await owner.dispose()
  assert.deepEqual(events,['start1','stop1','start2','stop2','start3','stop3','start2','stop2'])
})
