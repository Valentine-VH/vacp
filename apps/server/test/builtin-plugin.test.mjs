import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {Module} from '@nestjs/common'
import {NestFactory} from '@nestjs/core'
import {FastifyAdapter} from '@nestjs/platform-fastify'
import {AgentPluginRepositoryController,AgentPluginsController} from '../dist/agent-plugins.js'
import {pool} from '../dist/database.js'
import {createVacpClient} from '../../../plugins/dsh/account-client.js'
import {installWorkspacePlus} from '../../../plugins/dsh/plugin-update.js'

test('Web and DSH deliver the same built-in bundle and DSH installs only the verified selection',async t=>{
  const workspace='11111111-1111-4111-8111-111111111111'
  const other='22222222-2222-4222-8222-222222222222'
  let ticket
  t.mock.method(pool,'query',async(sql,args)=>{
    if (sql.includes('FROM vacp_sessions ')) return {rows:[{id:'member'}]}
    if (sql.includes('FROM vacp_workspaces w LEFT JOIN')) return {rows:args[0]===workspace?[{role:'member'}]:[]}
    if (sql.includes('FROM vacp_plugin_accounts a')) return {rows:[{allowed:args[1]===workspace}]}
    if (sql.includes('FROM vacp_plugin_github_sources s')) return {rows:[]}
    if (sql.includes('DELETE FROM vacp_plugin_install_links')) return {}
    if (sql.includes('INSERT INTO vacp_plugin_install_links')) {
      ticket=[args[0],args[1],args[3],args[4]]
      return {rows:[{expiresAt:new Date(Date.now()+600000)}]}
    }
    if (sql.includes('SELECT 1 FROM vacp_plugin_install_links')) return {rowCount:Number(args.every((v,i)=>v===ticket[i]))}
    throw new Error('Unexpected database query')
  })
  class TestModule {}
  Module({controllers:[AgentPluginsController,AgentPluginRepositoryController]})(TestModule)
  const app=await NestFactory.create(TestModule,new FastifyAdapter(),{logger:false})
  await app.listen(0,'127.0.0.1')
  t.after(()=>app.close())
  const origin=await app.getUrl()
  const url=origin+'/api/v1/workspaces/'+workspace+'/agent-plugins'
  const headers={cookie:'vacp_session='+'w'.repeat(43)}
  const catalog=await (await fetch(url,{headers})).json()
  const entry=catalog.find(p=>p.kind==='builtin' && p.id==='workspace-plus')
  assert.ok(entry?.available)
  const [release]=entry.releases
  const version=url+'/'+entry.id+'/versions/'+release.version
  assert.equal((await fetch(version+'/download')).status,401)
  const link=await (await fetch(version+'/install-link',{method:'POST',headers})).json()
  const response=await fetch(new URL(link.path,origin))
  assert.equal(response.status,200)
  const bytes=Buffer.from(await response.arrayBuffer())
  assert.equal(bytes.length,release.bytes)
  assert.equal(createHash('sha256').update(bytes).digest('hex'),release.sha256)
  const client=createVacpClient(origin)
  const token='vacp_account_'+'a'.repeat(43)
  const [source]=await client.listPluginSources(token,workspace)
  assert.equal(source.packageName,entry.packageName)
  assert.deepEqual(source.release,release)
  const oldSources=await fetch(origin+'/api/v1/agent-plugin-auth/account/workspaces/'+workspace+'/plugins/sources',
    {headers:{authorization:'Bearer '+token}})
  assert.deepEqual(await oldSources.json(),[])
  await assert.rejects(client.listPluginSources(token,other),{status:404})
  const dir=await mkdtemp(join(tmpdir(),'vacp-builtin-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const bundles=[]
  const manager={listBundles:async()=>bundles,installBundle:async(path,options)=>{
    assert.deepEqual(await readFile(path),bytes)
    assert.deepEqual(options,{enabled:true,saveExact:true,expected:{name:entry.packageName,version:release.version}})
    assert.equal(release.version,'0.0.1')
    assert.ok(release.build>0)
    bundles.splice(0,bundles.length,{name:entry.packageName,installed:true,version:release.version,vacpBuild:release.build,enabled:true})
    return {application:'restart-required'}
  }}
  const ctx={profileContext:{dir},get:()=>manager}
  await assert.rejects(installWorkspacePlus(ctx,client,token,workspace,{...release,sha256:'0'.repeat(64)}),{status:409})
  const corrupt={...client,fetchPlugin:async()=>new Response(Buffer.alloc(bytes.length),{headers:{'content-type':'application/gzip'}})}
  await assert.rejects(installWorkspacePlus(ctx,corrupt,token,workspace,release),/校验失败/)
  assert.deepEqual(await installWorkspacePlus(ctx,client,token,workspace,release),{restartRequired:true})
  assert.deepEqual(await installWorkspacePlus(ctx,client,token,workspace,release),{alreadyInstalled:true})
  bundles[0].version='0.1.8'
  delete bundles[0].vacpBuild
  assert.deepEqual(await installWorkspacePlus(ctx,client,token,workspace,release),{restartRequired:true})
  assert.equal(bundles[0].version,release.version)
})
