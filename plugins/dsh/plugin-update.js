import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createVacpClient } from './account-client.js'
import manifest from './package.json' with { type: 'json' }

const versionPattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const maxBytes = 8 * 1024 * 1024
const interval = 30*60_000
const policyKey='vacp-plugin/update-policy'
const releaseBuild=value=>Number.isSafeInteger(value) && value>=0 ? value : 0

function newer(a, b) {
  const left = a.version.split('.').map(Number)
  const right = b.version.split('.').map(Number)
  return (left[0]-right[0] || left[1]-right[1] || left[2]-right[2] || releaseBuild(a.build)-releaseBuild(b.build))>0
}

async function readArchive(client, token, workspace, id, release) {
  const response = await client.fetchPlugin(token, workspace, id, release.version)
  if (!response.body || response.headers.get('content-type') !== 'application/gzip') {
    await response.body?.cancel()
    throw new Error('VACP 未返回有效的安装包。')
  }
  const hash = createHash('sha256')
  const chunks = []
  let bytes = 0
  for await (const chunk of response.body) {
    bytes += chunk.byteLength
    if (bytes > release.bytes) throw new Error('安装包大小与发布信息不一致。')
    hash.update(chunk)
    chunks.push(chunk)
  }
  if (bytes !== release.bytes || hash.digest('hex') !== release.sha256) {
    throw new Error('安装包校验失败，请重新检测更新。')
  }
  return Buffer.concat(chunks, bytes)
}

async function installArchive(ctx,manager,name,release,bytes,{enabled=true,mayApply}={}) {
  const directory = join(ctx.profileContext.dir, 'vacp-updates')
  await mkdir(directory, { recursive: true })
  const staging = await mkdtemp(join(directory, 'release-'))
  const archive = join(staging, release.filename)
  let keep = false
  try {
    await writeFile(archive, bytes, {flag:'wx'})
    if (mayApply && !await mayApply()) return {deferred:true}
    // The profile's saved file dependency needs the archive after a successful install.
    keep = true
    const result = await manager.installBundle(archive, {
      enabled, saveExact:true, expected:{name,version:release.version},
    })
    if (!['applied','restart-required'].includes(result.application)) {
      if (result.stage==='install' && !result.changed) keep=false
      throw new Error('DSH 安装未完成，请在 DSH「插件」中查看安装记录。')
    }
    return {restartRequired:result.application==='restart-required'}
  } finally {
    if (!keep) await rm(staging,{recursive:true,force:true}).catch(()=>{})
  }
}

const workspacePlusName='@vacp/dsh-va-workspace-plus'
const legacyWorkspacePlus=/^0\.1\.[0-8]$/

export async function workspacePlusInstallation(ctx,bundle,release) {
  const installed=bundle?.installed===true
  let version=bundle?.version
  let build=releaseBuild(bundle?.vacpBuild)
  if (installed && (!version || !build) && ctx.profileContext?.dir) {
    try {
      const path=join(ctx.profileContext.dir,'node_modules',workspacePlusName,'package.json')
      const pkg=JSON.parse(await readFile(path,'utf8'))
      if (pkg.name===workspacePlusName && (!version || version===pkg.version)) {
        version=pkg.version
        build=releaseBuild(pkg.vacpBuild)
      }
    } catch (error) { if (error.code!=='ENOENT') throw error }
  }
  let action=null
  if (release && versionPattern.test(release.version)) {
    if (!installed) action='install'
    else if (!versionPattern.test(version??'')) action='reinstall'
    // Only the known pre-build releases migrate across the version reset.
    else if (release.version==='0.0.1' && releaseBuild(release.build)>0 &&
      legacyWorkspacePlus.test(version) && !build) action='update'
    else if (version==='0.0.1' && build && legacyWorkspacePlus.test(release.version) && !releaseBuild(release.build)) action=null
    else if (newer(release,{version,build})) action='update'
  }
  return {installed,installedVersion:version??null,...(build?{installedBuild:build}:{}),enabled:bundle?.enabled===true,action}
}

export async function installWorkspacePlus(ctx,client,token,workspace,selection) {
  const manager=ctx.get('pluginManager')
  if (!manager?.installBundle) throw Object.assign(new Error('此 DSH 未提供插件安装接口，请下载安装包。'),{status:409})
  const name=workspacePlusName
  const id='workspace-plus'
  const items=await client.listPluginSources(token,workspace)
  const release=items.find(item=>item.id===id && item.kind==='builtin' && item.host==='dsh' && item.packageName===name)?.release
  if (!release || !versionPattern.test(release.version) || release.filename!==`vacp-plugin-${id}-${release.version}.tgz` ||
      !Number.isSafeInteger(release.bytes) || release.bytes<1 || release.bytes>maxBytes ||
      !/^[0-9a-f]{64}$/.test(release.sha256) || selection?.version!==release.version || selection?.sha256!==release.sha256)
    throw Object.assign(new Error('插件版本已变化，请刷新仓库后重试。'),{status:409})
  const installed=(await manager.listBundles()).find(item=>item.name===name && item.installed)
  const state=await workspacePlusInstallation(ctx,installed,release)
  if (!state.action) return {alreadyInstalled:true}
  if (state.action==='reinstall' && !selection.reinstall)
    throw Object.assign(new Error('本机版本无法比较，请刷新仓库后选择重新安装。'),{status:409})
  const bytes=await readArchive(client,token,workspace,id,release)
  return installArchive(ctx,manager,name,release,bytes,{enabled:installed?state.enabled:true})
}

export function isDshIdle(ctx) {
  return ctx.get('agents')?.list().every(agent=>agent.status==='idle' && !agent.inbox?.hasPending)===true
}

function disabledOrigins(record) {
  const payload=record?.payload
  if (Array.isArray(payload?.disabledOrigins)) return new Set(payload.disabledOrigins)
  // Earlier builds saved only the last service whose switch was changed.
  return new Set(payload?.enabled===false && typeof payload.origin==='string' ? [payload.origin] : [])
}

export function createPluginUpdate(ctx,clientFor=createVacpClient,replace) {
  let pendingBuild
  const cached=new Map()
  const manager = () => ctx.get('pluginManager')
  const current={version:manifest.version,build:releaseBuild(manifest.vacpBuild)}
  let unloaded=false
  ctx.effect(()=>()=>{unloaded=true})
  const originOf=account=>account.serverAddress??account.address
  const cacheKey=(account,workspace)=>createHash('sha256').update(originOf(account)+'\n'+account.token+'\n'+workspace).digest('hex')
  let schedule
  async function policy(account) {
    const record=await ctx.credentials.readRecord(policyKey)
    return !disabledOrigins(record).has(originOf(account))
  }
  async function onDisk(bundle) {
    if (!bundle?.installed) return current
    try {
      const path=join(ctx.profileContext.dir,'node_modules',manifest.name,'package.json')
      const pkg=JSON.parse(await readFile(path,'utf8'))
      if (pkg.name===manifest.name && versionPattern.test(pkg.version)) return {version:pkg.version,build:releaseBuild(pkg.vacpBuild)}
    } catch(error) { if(error.code!=='ENOENT')throw error }
    return {version:versionPattern.test(bundle.version)?bundle.version:current.version,build:current.build}
  }
  async function check(client, token, workspace, pluginManager) {
    const catalog = await client.listPlugins(token, workspace)
    const releases = catalog.find(item => item.id === 'dsh')?.releases ?? []
    let latest
    for (const release of releases) {
      if (release.version===current.version && /^[a-f0-9]{64}$/.test(release.sha256) &&
        release.filename === 'vacp-plugin-dsh-' + release.version + '.tgz' &&
        Number.isSafeInteger(release.bytes) && release.bytes > 0 && release.bytes <= maxBytes &&
        (release.build===undefined || Number.isSafeInteger(release.build) && release.build>=0) &&
        (!latest || newer(release, latest))) latest = release
    }
    const bundle = (await pluginManager?.listBundles())?.find(item => item.name === manifest.name)
    const installed = await onDisk(bundle)
    const waitingForIdle = pendingBuild!==undefined && installed.build===pendingBuild
    const restartRequired = newer(installed,current) && !waitingForIdle
    return {
      current: current.version,currentBuild:current.build,installed:installed.version,installedBuild:installed.build,latest: latest ?? null,restartRequired,waitingForIdle,
      available: Boolean(latest && newer(latest, installed) && newer(latest,current)),
      canInstall: bundle?.installed === true && bundle.enabled,
      linked: /^(?:workspace:|link:)/i.test(bundle?.source??'') || /^file:/i.test(bundle?.source??'') && !/\.tgz$/i.test(bundle.source),
    }
  }

  const updater={
    async setAutomatic(account,enabled) {
      if (typeof enabled!=='boolean') throw new Error('无效的自动更新设置')
      await ctx.credentials.modifyRecord(policyKey,async record=>{
        const disabled=disabledOrigins(record)
        if (enabled) disabled.delete(originOf(account))
        else disabled.add(originOf(account))
        return {kind:'grant',payload:{disabledOrigins:[...disabled]}}
      })
      cached.clear()
      schedule=undefined
      return {automatic:enabled}
    },
    async check(account, workspace, fresh=false) {
      const key=cacheKey(account,workspace)
      const previous=cached.get(key)
      if(!fresh && previous && Date.now()<previous.until)return previous.value
      const value={...await check(clientFor(account.address), account.token, workspace, manager()),automatic:await policy(account)}
      if(cached.size>=64)cached.delete(cached.keys().next().value)
      cached.set(key,{value,until:Date.now()+interval})
      return value
    },
    async install(account, workspace, selection, automatic=false) {
      const pluginManager = manager()
      const client = clientFor(account.address)
      const status = await check(client, account.token, workspace, pluginManager)
      if (!status.canInstall || status.restartRequired || status.waitingForIdle || !status.available ||
        status.latest.version !== selection?.version || releaseBuild(status.latest.build)!==releaseBuild(selection?.build) ||
        status.latest.sha256 !== selection?.sha256) {
        throw Object.assign(new Error('更新状态已变化，请重新检测版本。'), { status: 409 })
      }
      const release = status.latest
      const bytes = await readArchive(client, account.token, workspace, 'dsh', release)
      const result=await installArchive(ctx,pluginManager,manifest.name,release,bytes,{
        mayApply:automatic ? async()=>!status.linked && await policy(account) && !unloaded && isDshIdle(ctx) : undefined,
      })
      if (result.deferred) return result
      cached.clear()
      const actual=await onDisk({installed:true,version:release.version})
      if (actual.version!==release.version || actual.build!==releaseBuild(release.build))
        throw new Error('安装后构建号与仓库不一致，请检查 DSH 插件管理器。')
      const installed={installed:release.version,installedBuild:actual.build}
      if (replace && !unloaded && !status.linked && ctx.get('agents')?.list && newer(actual,current)) {
        const outcome=await replace(actual.build,()=>!unloaded && isDshIdle(ctx))
        if (outcome==='applied') return {...installed,restartRequired:false,hotApplied:true}
        if (outcome==='busy') {
          pendingBuild=actual.build
          return {...installed,restartRequired:false,waitingForIdle:true}
        }
        return {...installed,restartRequired:true}
      }
      return {...installed,restartRequired:result.restartRequired || !unloaded && newer(actual,current)}
    },
    async maintain(account) {
      if (pendingBuild!==undefined) {
        if (!unloaded && isDshIdle(ctx)) {
          const outcome=await replace(pendingBuild,()=>!unloaded && isDshIdle(ctx))
          if (outcome!=='busy') {pendingBuild=undefined;cached.clear()}
        }
        return
      }
      const key=cacheKey(account,'')
      if (schedule?.key===key && Date.now()<schedule.next && !schedule.pending) return
      if (!schedule || schedule.key!==key || Date.now()>=schedule.next) {
        schedule={key,next:Date.now()+interval}
        if (!await policy(account) || !manager()) return
        const spaces=await clientFor(account.address).listWorkspaces(account.token)
        const workspace=spaces.find(space=>space.role!=='viewer')?.id
        if (!workspace) return
        const status=await updater.check(account,workspace)
        if (status.automatic && status.canInstall && !status.linked && !status.restartRequired && status.available)
          schedule.pending={workspace,release:status.latest}
      }
      if (schedule.pending && isDshIdle(ctx)) {
        const pending=schedule.pending
        schedule.pending=undefined
        const result=await updater.install(account,pending.workspace,pending.release,true)
        if (result.deferred)schedule.pending=pending
      }
    },
  }
  return updater
}
