import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import manifest from '../package.json' with {type:'json'}
import { createPluginUpdate, installWorkspacePlus, workspacePlusInstallation } from '../plugin-update.js'

test('repository compares the installed manifest, preserves disabled plugins and requires explicit reinstall for unknown versions',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vacp-repository-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const name='@vacp/dsh-va-workspace-plus',pkgDir=join(dir,'node_modules',name)
  const bytes=Buffer.from('verified test archive')
  const release={filename:'vacp-plugin-workspace-plus-0.1.2.tgz',version:'0.1.2',bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
  const bundle={name,installed:true,enabled:false}
  let installs=0
  const manager={listBundles:async()=>[bundle],installBundle:async(path,options)=>{
    assert.deepEqual(await readFile(path),bytes)
    assert.equal(options.enabled,false)
    await writeFile(join(pkgDir,'package.json'),JSON.stringify({name,version:release.version}))
    installs++
    return {application:'applied'}
  }}
  const ctx={profileContext:{dir},get:()=>manager}
  const client={listPluginSources:async()=>[{id:'workspace-plus',kind:'builtin',host:'dsh',packageName:name,release}],
    fetchPlugin:async()=>new Response(bytes,{headers:{'content-type':'application/gzip'}})}
  const install=(selection=release)=>installWorkspacePlus(ctx,client,'token','ws',selection)
  await mkdir(pkgDir,{recursive:true})
  assert.equal((await workspacePlusInstallation(ctx,bundle,release)).action,'reinstall')
  await assert.rejects(install(),{status:409})
  await install({...release,reinstall:true})
  await writeFile(join(pkgDir,'package.json'),JSON.stringify({name,version:'0.1.0'}))
  assert.deepEqual(await workspacePlusInstallation(ctx,bundle,release),{installed:true,enabled:false,installedVersion:'0.1.0',action:'update'})
  assert.deepEqual(await install(),{restartRequired:false})
  assert.deepEqual(await install(),{alreadyInstalled:true})
  bundle.version='0.2.0'
  assert.deepEqual(await install(),{alreadyInstalled:true})
  assert.equal(installs,2)
})

test('Workspace+ migrates legacy versions and compares identical versions by build',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'vacp-wp-build-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const name='@vacp/dsh-va-workspace-plus',pkgDir=join(dir,'node_modules',name)
  await mkdir(pkgDir,{recursive:true})
  const check=async(version,vacpBuild,build)=>{
    await writeFile(join(pkgDir,'package.json'),JSON.stringify({name,version,vacpBuild}))
    return (await workspacePlusInstallation({profileContext:{dir}},{installed:true,version},{version:'0.0.1',build})).action
  }
  for(let i=0;i<=8;i++) assert.equal(await check('0.1.'+i,undefined,1),'update')
  assert.equal(await check('0.1.8',undefined,undefined),null)
  assert.equal(await check('0.2.0',undefined,1),null)
  assert.equal(await check('0.0.1',undefined,1),'update')
  assert.equal(await check('0.0.1',1,2),'update')
  assert.equal(await check('0.0.1',2,2),null)
  assert.equal(await check('0.0.1',3,2),null)
  assert.equal((await workspacePlusInstallation({profileContext:{dir}},{installed:true,version:'0.0.1'},{version:'0.1.8'})).action,null)
})

async function fixture(t,initialPolicy,replace) {
  const dir=await mkdtemp(join(tmpdir(),'vacp-build-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const pkgDir=join(dir,'node_modules',manifest.name)
  await mkdir(pkgDir,{recursive:true})
  await writeFile(join(pkgDir,'package.json'),JSON.stringify(manifest))
  const bytes=Buffer.from('test installation'), build=manifest.vacpBuild+1
  const release={version:manifest.version,build,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),
    filename:'vacp-plugin-dsh-'+manifest.version+'.tgz'}
  const account={token:'test-token',address:'https://first.example'}
  const counts={installs:0,spaces:0,checks:0}
  const agent={status:'idle'},bundle={name:manifest.name,version:manifest.version,installed:true,enabled:true}
  let policy=initialPolicy,dispose
  const host={hot:false}
  const ctx={profileContext:{dir},effect:fn=>{dispose=fn()},get:key=>key==='agents'?{list:()=>[agent]}:{
    listBundles:async()=>[bundle],
    installBundle:async path=>{
      assert.deepEqual(await readFile(path),bytes)
      counts.installs++
      await writeFile(join(pkgDir,'package.json'),JSON.stringify({...manifest,vacpBuild:build}))
      if (host.hot) {dispose();return {application:'applied'}}
      return {application:'restart-required'}
    },
  },credentials:{readRecord:async()=>policy,modifyRecord:async(_,fn)=>{policy=await fn(policy)}}}
  const api={listWorkspaces:async()=>{counts.spaces++;return [{id:'space',role:'member'}]},
    listPlugins:async()=>{counts.checks++;return [{id:'dsh',releases:[{...release,version:'0.4.17',filename:'vacp-plugin-dsh-0.4.17.tgz'},release]}]},
    fetchPlugin:async()=>new Response(bytes,{headers:{'content-type':'application/gzip'}})}
  const createUpdater=()=>createPluginUpdate(ctx,()=>api,replace)
  return {updater:createUpdater(),createUpdater,account,release,counts,agent,bundle,host}
}

test('a busy DSH switches the installed runtime once idle without reinstalling',async t=>{
  const applied=[]
  const {agent,account,updater,counts,release}=await fixture(t,undefined,(build,idle)=>{
    if (!idle()) return 'busy'
    applied.push(build)
    return 'applied'
  })
  agent.status='running'
  assert.ok((await updater.install(account,'space',release)).waitingForIdle)
  assert.ok((await updater.check(account,'space')).waitingForIdle)
  await updater.maintain(account)
  assert.deepEqual(applied,[])
  agent.status='idle'
  await updater.maintain(account)
  assert.deepEqual(applied,[release.build])
  assert.equal(counts.installs,1)
})

test('automatic updates default on and advance once on an idle host, preserving the pending restart',async t=>{
  const {updater,account,release,counts,agent}=await fixture(t)
  agent.status='running'
  await updater.maintain(account)
  assert.equal((await updater.check(account,'space')).automatic,true)
  await updater.maintain(account)
  assert.deepEqual(counts,{installs:0,spaces:1,checks:1})
  agent.status='idle'
  await updater.maintain(account)
  await updater.maintain(account)
  const state=await updater.check(account,'space')
  assert.equal(counts.installs,1)
  assert.equal(counts.spaces,1)
  assert.equal(state.restartRequired,true)
  assert.equal(state.available,false)
  assert.equal(state.installedBuild,release.build)
  assert.equal(state.currentBuild,manifest.vacpBuild)
  await updater.maintain({...account,address:'https://other.example'})
  assert.equal(counts.spaces,2)
  assert.equal(counts.installs,1)
})

test('each server defaults on and remembers opt-outs across switches, local tunnel changes and restarts',async t=>{
  const {updater,createUpdater,account,counts}=await fixture(t)
  const first={...account,serverAddress:'http://first.example:5777',address:'http://127.0.0.1:50101'}
  const second={...first,serverAddress:'https://first.example:5777'}
  assert.equal((await updater.check(first,'space')).automatic,true)
  await updater.setAutomatic(first,false)
  await updater.maintain(first)
  assert.equal(counts.spaces,0)
  assert.equal((await updater.check(second,'space')).automatic,true)
  await updater.setAutomatic(second,false)
  const restarted=createUpdater()
  assert.equal((await restarted.check({...first,address:'http://127.0.0.1:50202'},'space')).automatic,false)
  assert.equal((await restarted.check(second,'space')).automatic,false)
  await restarted.setAutomatic(first,true)
  assert.equal((await restarted.check(second,'space')).automatic,false)
  await restarted.maintain(first)
  assert.equal(counts.installs,1)
})

test('an existing opt-out survives setting up another service and disabling cancels a queued update',async t=>{
  const {updater,account,agent,counts,createUpdater}=await fixture(t,{kind:'grant',payload:{origin:'https://first.example',enabled:false}})
  const second={...account,address:'https://second.example'}
  assert.equal((await updater.check(account,'space')).automatic,false)
  agent.status='running'
  await updater.maintain(second)
  assert.equal(counts.spaces,1)
  await updater.setAutomatic(second,false)
  agent.status='idle'
  await updater.maintain(second)
  assert.equal(counts.installs,0)
  const restarted=createUpdater()
  assert.equal((await restarted.check(account,'space')).automatic,false)
  assert.equal((await restarted.check(second,'space')).automatic,false)
})

test('an applied update whose old host was unloaded reports the new build without a restart',async t=>{
  const {updater,account,release,host}=await fixture(t)
  host.hot=true
  const result=await updater.install(account,'space',release)
  assert.equal(result.installedBuild,release.build)
  assert.equal(result.restartRequired,false)
})

test('a linked development install, a previous build and a corrupt package never auto-install',async t=>{
  const {updater,account,bundle,release,counts}=await fixture(t)
  await updater.setAutomatic(account,true)
  bundle.source='link:/local/dev'
  await updater.maintain(account)
  assert.equal(counts.installs,0)
  delete bundle.source
  const latest=await updater.check(account,'space',true)
  await assert.rejects(updater.install(account,'space',{...latest.latest,build:manifest.vacpBuild}),{status:409})
  release.sha256='a'.repeat(64)
  await assert.rejects(updater.install(account,'space',release),/校验失败/)
  release.build=0
  assert.equal((await updater.check(account,'space',true)).available,false)
  assert.equal(counts.installs,0)
})
