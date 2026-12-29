import { createVacpClient } from './account-client.js'
import { openConsoleBridge } from './console-bridge.js'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createWorkspaceModels } from './models.js'
import { mountRemoteConversations } from './remote-conversations.js'
import { createPluginUpdate, installWorkspacePlus, isDshIdle, workspacePlusInstallation } from './plugin-update.js'
import {resourceCommand} from './resource-command.js'
import {effectiveResources,groupForSession,readBinding,sessionResources,writeBinding} from './resource-bindings.js'
import { createWorkspaceResources, workspaceIdPattern } from './workspace-resources.js'
import { discoverRotatedPin, presetVacpAddress, restoreSavedGrant, startEncryptedTransport, transportConfig } from './encrypted-transport.js'
import { isDshOwner } from './owner.js'
import { localCodexStatus } from './local-codex.js'
import {officialId,repositorySkill} from './repository-download.js'
import { startRuntime } from './runtime-update.js'
import { desktopLauncher,desktopStartup } from './desktop-startup.js'
import manifest from './package.json' with { type: 'json' }

export const name = 'vacp-account'
export const inject = ['credentials']

const credential = 'vacp-account/default'
const path = '/api/vacp-plugin/account'
const loggedOutView = { account:null, workspaces:[], presetAddress:presetVacpAddress,
  pluginVersion:manifest.version,pluginBuild:manifest.vacpBuild }
async function profileInstance(dir) {
  const path = join(dir,'vacp-instance-id')
  await writeFile(path,randomUUID(),{flag:'wx',mode:0o600}).catch(error=>{
    if (error.code!=='EEXIST') throw error
  })
  const instanceId = (await readFile(path,'utf8')).trim()
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(instanceId)) throw new Error('Invalid VACP instance ID')
  // Both the heartbeat and the chat hello describe the running plugin build.
  const version = manifest.version + ' B' + manifest.vacpBuild
  return {instanceId,hostName:hostname().trim().slice(0,160)||'未知主机',version}
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

async function readJson(req, limit) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw new Error('invalid input')
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) throw new Error('invalid input')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function readLogin(req) {
  const value = await readJson(req, 4096)
  const { address, email, password, code, verifier, fingerprint='' } = value ?? {}
  if (typeof address !== 'string' || !address.trim() || address.length > 1000 ||
      typeof fingerprint !== 'string' || fingerprint.length>110) throw new Error('invalid input')
  let normalizedCode
  if (code !== undefined) {
    normalizedCode=typeof code==='string' ? code.replace(/[\s-]/g,'').toUpperCase() : ''
    if (!/^[A-F0-9]{20}$/.test(normalizedCode) || typeof verifier!=='string' || !/^[\w-]{43}$/.test(verifier)) {
      const request=/^(?:DSH|ANDROID):|#AUTHORIZE\?|^[A-F0-9]{64}$/.test(normalizedCode)
      throw Object.assign(new Error(request
        ? '请将授权请求粘贴到 Web 的「Agent → 客户端授权」，确认后再复制网页生成的一次性授权码。'
        : '请在当前 DSH 发起授权，并填写 Web 生成的 5 组一次性授权码，每组 4 位。'),{code:'vacp_login_code'})
    }
  }
  const service = transportConfig(address.trim(),fingerprint,value.routeMode)
  if (value.name!==undefined) service.name=serviceAlias(value.name)
  if (normalizedCode) return {...service,code:normalizedCode,verifier}
  if (typeof email !== 'string' || !email.trim() || email.length > 254 ||
      typeof password !== 'string' || !password || password.length > 128) throw new Error('invalid input')
  return { ...service, email:email.trim(), password }
}

function serviceAlias(value) {
  if (typeof value!=='string' || value.trim().length>48 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error('invalid alias')
  return value.trim()
}

const commandHelp = [
  '/vacp help — 查看用法',
  '仓库技能 acp-plan — 由配置的 ACP Agent 规划、DSH 执行，未配置时用本机 Codex。每次最多等待 1 小时。',
  '/vacp status — 查看登录状态及本会话的资源配置',
  '/vacp <skill|mcp> enable <ID> | disable <ID> — 在本会话启停自动使用',
  '/vacp <skill|mcp> list | search <关键词> | use <ID> [任务或工具及参数]',
  '/vacp cli — 查看终端登录、列出工作空间及调用资源的方法',
  '/vacp-panel — 打开账号与资源面板（桌面）',
].join('\n')

export function apply(ctx) {
  const runtime={}
  const launch=scope=>typeof scope.plugin==='function'
    ? startRuntime(scope,mountRuntime,manifest,undefined,runtime)
    : mountRuntime(scope,undefined,runtime)
  ctx.inject(['webServer','connection','llm','profileContext','pluginPackages'], scope=>{
    if (!scope.get('connection.authentication')) return launch(scope)
    scope.inject(['connection.authentication'], launch)
  })
  // Keep /vacp available in terminal profiles without the desktop services.
  ctx.inject(['commands'], scope => {
    scope.commands.register({
      definitionId: '@vacp/dsh-vacp/account', name: 'vacp',
      description: 'VACP 命令帮助、登录状态与终端用法',
      input: {hint:'help | status | cli'}, recordInput:false,
      async handler({rawInput,agent,signal}) {
        if (/^(skill|mcp)\b/i.test(rawInput.trim())) {
          try {return {kind:'success',text:await resourceCommand(scope,agent,rawInput.trim(),signal,runtime)}}
          catch(error){return {kind:'error',text:error.message}}
        }
        switch (rawInput.trim().toLowerCase()) {
          case '': case 'help': return {kind:'success',text:commandHelp}
          case 'status': {
            const record = await scope.credentials.readRecord(credential)
            const loggedIn = record?.kind === 'grant' && record.payload?.token && !record.payload.logoutPending
            if(loggedIn){
              try{return {kind:'success',text:'已登录 VACP。\n'+await resourceCommand(scope,agent,'status',signal,runtime)}}
              catch(error){return {kind:'success',text:'已登录 VACP。\n'+error.message}}
            }
            return {kind:'success',text:loggedIn ? '此 DSH 配置已保存 VACP 登录凭据。' : '此 DSH 配置尚未登录。运行 /vacp cli 查看终端用法。'}
          }
          case 'cli': return {kind:'success',text:[
            '在系统终端运行 vacp-dsh --help 查看认证方式。',
            'vacp-dsh workspaces',
            'vacp-dsh <工作空间 UUID> models',
            'vacp-dsh <工作空间 UUID> resources',
          ].join('\n')}
          default: return {kind:'error',text:commandHelp}
        }
      },
    })
  })
}

export async function mountRuntime(ctx,replace,runtime={}) {
  let selectedSkill,refreshSkill
  ctx.inject(['skills'],scope=>{
    let remove
    refreshSkill=()=>{
      if(selectedSkill && !remove)remove=scope.skills.register(selectedSkill)
      if(!selectedSkill){remove?.();remove=undefined}
    }
    refreshSkill()
    scope.effect(()=>()=>{refreshSkill=undefined})
  })
  const instance = await profileInstance(ctx.profileContext.dir)
  const needsModelCatalog = () => typeof ctx.get('modelController')?.catalog !== 'function'
  // Older DSH hosts can authorize workspaces without a remote model picker.
  const remoteServices = ['sessionController', 'workspaceRegistry', 'fileUploads']
  function accountView(account, workspaces, remoteConversations, reachable=true) {
    return {
      needsModelCatalog:needsModelCatalog(),
      account: { email: account.email, address: account.serverAddress??account.address,
        encrypted: Boolean(account.fingerprint),consoleReady:Boolean(account.consoleGrant) },
      connection:{reachable,checkedAt:Date.now(),channels:remote?.connectionStatus()},
      instanceId: instance.instanceId,
      remoteConversations,
      missingRemoteServices: remoteConversations ? [] : remoteServices.filter(name => !ctx.get(name)),
      workspaces: workspaces.map(({ id, name, role, models }) => ({ id, name, role, models: models ?? [] })),
    }
  }
  const providers = await createWorkspaceModels(ctx)
  const pluginUpdate = createPluginUpdate(ctx,undefined,replace)
  const activeResources=new Map()
  const groups=()=>ctx.get('workspaceRegistry')?.list()??[]
  const profile=ctx.profileContext.dir
  async function clearResources() {
    selectedSkill=undefined;refreshSkill?.()
    await Promise.all([...activeResources.values()].map(item=>item.clear()))
  }
  let queue = Promise.resolve()
  let disposed = false
  function run(operation) {
    const result = queue.then(() => { if (!disposed) return operation() })
    queue = result.catch(() => {})
    return result
  }
  let remote
  let tunnel
  let consoleBridge
  function closeConsole() {
    consoleBridge?.close()
    consoleBridge=undefined
  }
  const tunnelKey=config=>[config.address,config.fingerprint,config.routeMode??'auto'].join('#')
  function releaseTunnel() {
    closeConsole()
    const previous=tunnel
    tunnel=undefined
    void previous?.pending.then(bridge=>bridge.close()).catch(()=>{})
  }
  // Keep the Codex-only status route for desktops still running the previous UI.
  for(const target of ['local-planner','local-codex'])ctx.effect(()=>ctx.webServer.register({
    kind:'exact',path:'/api/vacp-plugin/'+target,auth:'required',
    async handler(req,res,peer) {
      if (!isDshOwner(ctx.connection,req,peer)) return send(res,403,{message:'需要 DSH 所有者权限。'})
      if (req.method!=='GET') return send(res,405,{message:'仅支持检测本机规划配置。'})
      if(target==='local-planner' && (process.env.VACP_ACP_COMMAND!==undefined || process.env.VACP_ACP_ARGS!==undefined))
        return send(res,200,{status:'acp-configured'})
      return send(res,200,await localCodexStatus())
    },
  }))
  ctx.effect(()=>ctx.webServer.register({
    kind:'exact',path:'/api/vacp-plugin/desktop-startup',auth:'required',
    async handler(req,res,peer) {
      if (!isDshOwner(ctx.connection,req,peer)) return send(res,403,{message:'需要 DSH 所有者权限。'})
      if (!['GET','POST'].includes(req.method)) return send(res,405,{message:'请求方式无效。'})
      let enabled
      if (req.method==='POST') {
        if (req.headers['x-vacp-account-action']!=='1') return send(res,403,{message:'请求来源无效。'})
        try {
          const body=await readJson(req,128)
          if (typeof body?.enabled!=='boolean' || Object.keys(body).length!==1) throw Error()
          enabled=body.enabled
        } catch { return send(res,400,{message:'启动设置无效。'}) }
      }
      return run(async()=>{
        try {
          const launcher=await desktopLauncher(profile)
          if (!launcher && enabled!==undefined) return send(res,409,{message:'仅支持有可用启动入口的 Windows、macOS DSH 桌面版。'})
          return send(res,200,await desktopStartup(launcher,enabled))
        } catch { return send(res,500,{message:'无法更新开机自启，请检查当前用户的启动项权限及同名配置。'}) }
      })
    },
  }))
  async function connectionAddress(account) {
    // Existing HTTPS and loopback sessions used the client's original transport.
    // New logins always carry the effective, origin-specific pin from readLogin.
    if (!account.fingerprint && account.routeMode!=='proxy') {
      createVacpClient(account.address)
      return account.address
    }
    const config=transportConfig(account.address,account.fingerprint,account.routeMode)
    const key=tunnelKey(config)
    if (tunnel?.key!==key) {
      releaseTunnel()
      const entry={key,pending:startEncryptedTransport(config)}
      tunnel=entry
      void entry.pending.catch(()=>{if(tunnel===entry) tunnel=undefined})
    }
    return (await tunnel.pending).address
  }
  async function forConnection(account) {
    return {...account,serverAddress:account.address,address:await connectionAddress(account)}
  }
  async function serviceStore() {
    const record = await ctx.credentials.readRecord(credential)
    const {savedServices = [], ...active} = record?.kind === 'grant' ? record.payload : {}
    return {active:active.token ? restoreSavedGrant(active) : null, savedServices}
  }
  async function savedGrant() {
    return (await serviceStore()).active
  }
  let expiredAddress
  async function writeGrant(active, savedServices) {
    if (!active || active.logoutPending || (consoleBridge && consoleBridge.token!==active.token)) closeConsole()
    if (savedServices===undefined) {
      const previous=await serviceStore()
      savedServices=previous.savedServices
      if (!active && previous.active) {
        const {address,fingerprint,name,routeMode}=previous.active
        savedServices=[...savedServices,{address,fingerprint,name,routeMode}]
      }
    }
    const saved = savedServices
      .filter(service => service.address !== active?.address)
    expiredAddress=undefined
    if (!active && !saved.length) return ctx.credentials.deleteRecord(credential)
    // DSH validates grant records before serializing them. Optional profile fields must be omitted.
    const definedFields=service=>Object.fromEntries(Object.entries(service??{}).filter(([,value])=>value!==undefined))
    await ctx.credentials.modifyRecord(credential, async () => ({
      kind:'grant', payload:{...definedFields(active), ...(saved.length ? {savedServices:saved.map(definedFields)} : {})},
    }))
  }
  async function readAccount() {
    const grant = await savedGrant()
    return grant && !grant.logoutPending ? forConnection(grant) : null
  }
  // Called on the account queue. A heartbeat can finish after a login or service switch.
  async function expireLogin(account) {
    const grant=await savedGrant()
    if (!grant || grant.logoutPending || grant.token!==account.token ||
        grant.address!==(account.serverAddress??account.address) || grant.fingerprint!==account.fingerprint) return
    // An individual instance can be revoked while another installation still uses this grant.
    // Forget only the rejected local login, without revoking the account on the server.
    await writeGrant(null)
    expiredAddress=grant.address
    try { await sync(undefined) }
    finally { releaseTunnel() }
  }
  function loggedOutStatus(grant) {
    if (grant?.logoutPending) return {...loggedOutView,message:'已退出本机，恢复连接后会撤销服务端凭据。'}
    if (expiredAddress) return {...loggedOutView,presetAddressForLogin:expiredAddress,message:'登录已过期或此实例已关闭，请重新登录。'}
    return loggedOutView
  }
  async function startupWorkspaces(account) {
    try { return await createVacpClient(account.address).listWorkspaces(account.token) }
    catch (error) {
      if (error?.accountRejected) await expireLogin(account)
      throw error
    }
  }
  ctx.effect(()=>ctx.webServer.register({
    kind:'exact',path:path+'/console',auth:'required',
    async handler(req,res,peer) {
      if (!isDshOwner(ctx.connection,req,peer) || req.headers['x-vacp-account-action']!=='1') return send(res,403,{message:'需要 DSH 所有者权限。'})
      if (req.method!=='POST') return send(res,405,{message:'请求方式无效。'})
      return run(async()=>{
        try {
          const input=await readJson(req,2048)
          if (input.close) {
            if (input.close===consoleBridge?.origin) closeConsole()
            return send(res,200,{closed:true})
          }
          const account=await readAccount()
          if (!account?.consoleGrant || !account.fingerprint || account.serverAddress!==input.address || account.email!==input.email)
            return send(res,409,{message:'登录状态已变更，请重新打开 VACP 面板。'})
          const auth=await createVacpClient(account.address).consoleSession(account.token,account.consoleGrant)
          closeConsole()
          const bridge=await openConsoleBridge(account.address,auth,instance.instanceId)
          if (disposed) {bridge.close();return send(res,409,{message:'插件已关闭。'})}
          consoleBridge={...bridge,token:account.token}
          return send(res,200,{origin:bridge.origin,launch:bridge.launch})
        } catch(error) {
          return send(res,502,{message:error.status===401?'免登录授权已失效，请在 VACP 中重新登录。':'无法打开免登录控制台，请检查服务端版本和加密连接。'})
        }
      })
    },
  }))
  async function syncAgent(agent,manager,account,configs) {
      const group=groupForSession(groups(),agent.session.id)
      const binding=account && group && await readBinding(profile,account.serverAddress,account.email,group)
      const overrides=binding && await sessionResources(profile,account.serverAddress,account.email,group,binding.workspace,agent.session.id).read()
      const mcps=account && await readBinding(profile,account.serverAddress,account.email,'@mcps') || {}
      // Preserve explicit session choices without promoting old group grants to every session.
      const workspace=binding?.workspace
      const effective=binding && effectiveResources({...binding,mcpIds:mcps[workspace]??[]},overrides)
      await manager.sync(account,workspace,effective && {...effective,skillIds:[]},configs)
      delete mcps[workspace]
      await manager.syncMcps(account,mcps,configs)
      const selections=account && await readBinding(profile,account.serverAddress,account.email,'@skills')
      if(selections)delete selections.official
      await manager.syncSkills(account,selections,configs)
      return manager.status()
  }
  runtime.refresh=agent=>run(async()=>{
    const manager=activeResources.get(agent)
    if(!manager)throw new Error('会话资源管理尚未就绪')
    return syncAgent(agent,manager,await readAccount())
  })
  ctx.effect(()=>()=>{delete runtime.refresh})
  async function restoreResources(account,workspaces) {
    if (!account) return clearResources()
    const selected=await readBinding(profile,account.serverAddress,account.email,'@skills')
    // A plugin upgrade pins a new digest. Only refresh a previously enabled official skill.
    const workspace=workspaces?.[0]?.id
    selectedSkill=selected?.official?.includes(officialId)
      ? await repositorySkill(profile,workspace && createVacpClient(account.address),account,workspace)
        .catch(error=>{ctx.logger.warn('VACP 官方技能同步失败：%s',error.message)})
      : undefined
    refreshSkill?.()
    const configs=new Map()
    for (const [agent,manager] of activeResources) {
      await syncAgent(agent,manager,account,configs)
    }
  }
  async function finishLogout(account) {
    try { await createVacpClient(await connectionAddress(account)).logout(account.token) }
    catch (error) { if (error?.status !== 401) return false }
    await writeGrant(null)
    releaseTunnel()
    return true
  }
  let rotationCheckedAt=0
  async function recoverPairing(grant) {
    if (!grant.fingerprint || Date.now()-rotationCheckedAt<30_000) return
    rotationCheckedAt=Date.now()
    const fingerprint=await discoverRotatedPin(grant.address,grant.fingerprint,grant.routeMode)
    if (!fingerprint) return
    const candidate=await startEncryptedTransport(transportConfig(grant.address,fingerprint,grant.routeMode))
    let adopted=false
    try {
      const ready=await fetch(candidate.address+'/health/live',{signal:AbortSignal.timeout(5000)})
      if (!ready.ok) return
      const updated={...grant,fingerprint}
      const runtime={...updated,serverAddress:updated.address,address:candidate.address}
      const workspaces=await createVacpClient(runtime.address).listWorkspaces(updated.token)
      await writeGrant(updated)
      releaseTunnel()
      tunnel={key:tunnelKey(updated),pending:Promise.resolve(candidate)}
      adopted=true
      await sync(runtime,workspaces)
      return {runtime,workspaces}
    } finally { if (!adopted) candidate.close() }
  }
  async function maintainAccount() {
    const grant = await savedGrant()
    if (!grant) { await clearResources();return }
    if (grant.logoutPending) await finishLogout(grant)
    else {
      const account=await forConnection(grant)
      report(account)
      await restoreResources(account)
      try { await remote?.maintainRooms(account) }
      catch (error) {
        if (error?.accountRejected) return expireLogin(account)
        ctx.logger.warn('VACP Team 工作区同步延后：%s',error.message)
      }
      try { await pluginUpdate.maintain(account) }
      catch (error) {
        if (error?.accountRejected) return expireLogin(account)
        ctx.logger.warn('VACP 插件自动更新延后：%s',error.message)
      }
    }
  }
  async function sync(account, workspaces) {
    if (disposed) return
    providers.sync(account, workspaces)
    await restoreResources(account,workspaces)
    report(account)
    await remote?.sync(account, workspaces)
  }

  async function signedInView(account, workspaces) {
    const pending=[]
    try { providers.sync(account,workspaces) } catch { pending.push('模型') }
    try { await restoreResources(account,workspaces) } catch { pending.push('Skill / MCP') }
    report(account)
    try { await remote?.sync(account,workspaces) } catch { pending.push('Chat / Team') }
    const view=accountView(account,workspaces,Boolean(remote))
    if (pending.length) view.message='已登录。'+pending.join('、')+' 同步失败，点击「刷新连接信息」可重试。'
    return view
  }

  async function prepareSessionModel(controller, source, workspace, sessionId, alias, signal) {
    try {
      if (typeof alias!=='string' || !/^[\w./:-]{1,80}$/.test(alias)) throw new Error('Invalid gateway model')
      const current=await run(async()=>{
        signal.throwIfAborted()
        const account=await readAccount()
        if (account?.token!==source.token || account?.address!==source.address) throw new Error('VACP account changed')
        const workspaces=await createVacpClient(account.address).listWorkspaces(account.token)
        signal.throwIfAborted()
        if (!workspaces.some(item=>item.id===workspace && item.models?.includes(alias))) throw new Error('Unavailable gateway model')
        providers.sync(account,workspaces)
        return account
      })
      if (!current) throw new Error('VACP plugin disposed')
      const selection={provider:'vacp-'+workspace,model:alias}
      const resolved=await controller.resolveAgent(sessionId)
      if (!resolved.agent) throw new Error('DSH session unavailable')
      const agent=resolved.agent
      const selected=agent.model.current()
      if (selected?.provider===selection.provider && selected.model===selection.model) return
      await ctx.llm.resolveCallConfig(selection)
      signal.throwIfAborted()
      await run(async()=>{
        const active=await readAccount()
        signal.throwIfAborted()
        if (active?.token!==current.token || active?.address!==current.address) throw new Error('VACP account changed')
        await agent.runMaintenance(async()=>{ agent.model.select(selection) })
      })
    } catch (cause) {
      throw Object.assign(new Error('Unable to select the workspace gateway model',{cause}),{code:'VACP_MODEL'})
    }
  }

  let reporting = false
  function report(account) {
    if (!account || disposed || reporting) return
    reporting = true
    void createVacpClient(account.address).reportInstance(account.token, {...instance,serviceAlias:account.name || ''})
      .catch(error => {
        if (error?.accountRejected) return run(()=>expireLogin(account))
        if (error?.status || !account.fingerprint) return
        return run(async()=>{
          const grant=await savedGrant()
          if (grant && !grant.logoutPending && grant.token===account.token &&
            grant.address===account.serverAddress && grant.fingerprint===account.fingerprint) await recoverPairing(grant)
        })
      }).catch(()=>ctx.logger?.warn?.('VACP 后台登录状态同步失败。')).finally(() => { reporting = false })
  }

  ctx.effect(() => {
    const timer = setInterval(() => { void run(maintainAccount).catch(() => {}) }, 30_000)
    timer.unref()
    void run(maintainAccount).catch(()=>{})
    return () => { clearInterval(timer); disposed = true; providers.dispose(); releaseTunnel(); return clearResources() }
  })
  ctx.inject(['agents','workspaceRegistry'],scope=>{
    function attach(agent) {
      if (!activeResources.has(agent)) activeResources.set(agent,createWorkspaceResources(agent.ctx))
    }
    for (const agent of scope.agents.list()) attach(agent)
    scope.on('agent/created',({agent})=>{attach(agent);void run(async()=>restoreResources(await readAccount())).catch(()=>{})})
    scope.on('agent/disposed',({agent})=>{
      const manager=activeResources.get(agent)
      activeResources.delete(agent)
      void run(()=>manager?.clear()).catch(()=>{})
    })
    scope.on('domain/changed',change=>{
      if(change.domain==='workspace')void run(async()=>restoreResources(await readAccount())).catch(()=>{})
    },{global:true})
  })
  ctx.inject(remoteServices, remoteCtx => {
    const bridge = mountRemoteConversations(remoteCtx, readAccount, run, instance, prepareSessionModel,
      async (scope,session)=>{
        if (!session) return true
        const group=groupForSession(groups(),session)
        if (group) {
          const grant=await savedGrant()
          if (!grant || grant.logoutPending) return false
          const bound=await readBinding(profile,grant.address,grant.email,group)
          if (bound && bound.workspace!==scope) return false
        }
        const agent=ctx.get('agents')?.get(session)
        const active=agent && activeResources.get(agent)?.status()
        return !active?.workspace || active.workspace===scope
      },providers)
    remote = bridge
    void run(async () => {
      const account = await readAccount()
      if (account && remote === bridge) {
        await bridge.sync(account, await startupWorkspaces(account))
      }
    }).catch(() => {})
    remoteCtx.effect(() => () => { bridge.close(); if (remote === bridge) remote = undefined })
  })
  void run(async () => {
    const account = await readAccount()
    if (account) {
      const workspaces = await startupWorkspaces(account)
      await sync(account, workspaces)
    } else await maintainAccount()
  }).catch(() => {})

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/vacp-plugin/models', auth: 'required',
    async handler(req, res, peer) {
      if (!isDshOwner(ctx.connection, req, peer)) return send(res, 403, { message: '请在 DSH 所有者会话中配置模型。' })
      if (!['GET','POST'].includes(req.method)) return send(res, 405, { message: '请求方式无效。' })
      if (req.headers['x-vacp-account-action'] !== '1') return send(res, 403, { message: '请求来源无效。' })
      const id = new URL(req.url, 'http://localhost').searchParams.get('workspace')
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id ?? '')) {
        return send(res, 400, { message: '请选择有效的工作空间。' })
      }
      let body
      try { if (req.method==='POST') body = await readJson(req, 65536) }
      catch { return send(res, 400, { message: '模型配置格式无效。' }) }
      return run(async () => {
        try {
          const account = await readAccount()
          if (!account) return send(res, 401, { message: '请先登录 VACP。' })
          const client = createVacpClient(account.address)
          if (req.method==='GET') return send(res,200,await client.modelUpstreams(account.token,id))
          if (body?.action==='save' || body?.action==='remove') {
            if ((body.action==='remove'||body.id!==undefined) && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body.id)) {
              return send(res,400,{message:'平台 Key 无效。'})
            }
            const result=body.action==='remove' ? await client.removeModelUpstream(account.token,id,body.id)
              : await client.saveModelUpstream(account.token,id,body)
            return send(res,200,result)
          }
          if (body?.action==='discover') return send(res,200,await client.discoverModels(account.token,id,body.upstreamId))
          const route = body?.models ? await client.importModels(account.token,id,body)
            : await client.addWorkspaceModel(account.token, id, body)
          try {
            const workspaces = await client.listWorkspaces(account.token)
            await sync(account, workspaces)
            return send(res, 201, { ...route, ...accountView(account, workspaces, Boolean(remote)) })
          } catch {
            return send(res, 201, { ...route, message: '模型已保存到 VACP，请点击「同步模型」刷新。' })
          }
        } catch (error) {
          if ([400, 401, 403, 404, 409].includes(error?.status) || (body?.action==='discover' && error?.status===502)) {
            return send(res, error.status, { message: error.message })
          }
          if (req.method==='GET'||body?.action==='discover') return send(res,502,{message:'无法读取平台或模型，请检查服务连接。'})
          return send(res, 502, { message: '无法确认配置结果，请先同步模型再重试。' })
        }
      })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind:'exact', path:'/api/vacp-plugin/release-preview', auth:'required',
    async handler(req,res,peer) {
      if (!isDshOwner(ctx.connection, req, peer) || req.headers['x-vacp-account-action']!=='1')
        return send(res,403,{message:'请在 DSH 所有者会话中检查更新。'})
      if (req.method!=='POST') return send(res,405,{message:'请求方式无效。'})
      let config
      try {
        const input=await readJson(req,2048)
        config=transportConfig(input.address,input.fingerprint,input.routeMode)
      } catch { return send(res,400,{message:'请先核对服务地址和证书指纹。'}) }
      let bridge
      try {
        bridge=await startEncryptedTransport(config)
        const response=await fetch(bridge.address+'/api/v1/pairing/dsh/releases/'+manifest.version,{
          signal:AbortSignal.timeout(12000),redirect:'error',
        })
        if (response.status===404) return send(res,404,{message:'服务端尚未支持免登录检测，可在网页版查看发布包。'})
        if (!response.ok) {
          const details=await response.json().catch(()=>null)
          if (details?.code==='vacp_handshake') return send(res,502,{message:details.message})
          throw new Error()
        }
        const {release}=await response.json()
        if (release!==null && (release?.version!==manifest.version || !Number.isSafeInteger(release.build) || release.build<1)) throw new Error()
        return send(res,200,{release})
      } catch { return send(res,502,{message:'更新检查失败，请核对服务地址、证书指纹和网络后重试。'}) }
      finally { bridge?.close() }
    },
  }))

  // Only the Desktop shell can choose and install a DSH release. This local
  // check avoids a full account sync while deciding whether to start a download.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/vacp-plugin/desktop-update', auth: 'required',
    async handler(req,res,peer) {
      if (!isDshOwner(ctx.connection,req,peer) || req.headers['x-vacp-account-action']!=='1')
        return send(res,403,{message:'需要 DSH 所有者权限。'})
      if (req.method!=='GET') return send(res,405,{message:'请求方式无效。'})
      try {
        const account=needsModelCatalog() && await savedGrant()
        if (!account || account.logoutPending) return send(res,200,{state:'inactive'})
        return send(res,200,{state:isDshIdle(ctx)?'idle':'busy'})
      } catch { return send(res,503,{message:'无法确认本机任务状态。'}) }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/vacp-plugin/update', auth: 'required',
    async handler(req, res, peer) {
      if (!isDshOwner(ctx.connection, req, peer)) return send(res, 403, { message: '请在 DSH 所有者会话中更新 VACP 插件。' })
      if (!['GET', 'POST'].includes(req.method)) return send(res, 405, { message: '请求方式无效。' })
      const workspace = new URL(req.url, 'http://localhost').searchParams.get('workspace')
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(workspace ?? '')) {
        return send(res, 400, { message: '请选择有效的工作空间。' })
      }
      let selection
      if (req.method === 'POST') {
        if (req.headers['x-vacp-account-action'] !== '1') return send(res, 403, { message: '请求来源无效。' })
        try { selection = await readJson(req, 1024) }
        catch { return send(res, 400, { message: '版本信息无效，请重新检测。' }) }
      }
      return run(async () => {
        try {
          const account = await readAccount()
          if (!account) return send(res, 401, { message: '请先登录 VACP。' })
          const result = req.method === 'GET' ? await pluginUpdate.check(account, workspace,new URL(req.url,'http://localhost').searchParams.has('fresh'))
            : typeof selection?.automatic==='boolean' ? await pluginUpdate.setAutomatic(account,selection.automatic)
            : await pluginUpdate.install(account, workspace, selection)
          return send(res, 200, result)
        } catch (error) {
          if (error?.status === 401) return send(res, 401, { message: 'VACP 登录已过期，请重新登录。' })
          if (error?.status === 404) return send(res, 404, { message: '工作空间、插件仓库或所选版本不可用。' })
          if (error?.status === 409) return send(res, 409, { message: error.message })
          ctx.logger.warn('VACP plugin update failed', error)
          return send(res, 502, { message: req.method === 'GET' ? '无法检测版本，请检查 VACP 连接后重试。'
            : '更新失败。请重新检测已安装版本，或在 DSH「插件」中查看安装记录。' })
        }
      })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/vacp-plugin/repository', auth: 'required',
    async handler(req, res, peer) {
      if (!isDshOwner(ctx.connection, req, peer)) return send(res, 403, { message: '请在 DSH 所有者会话中访问插件仓库。' })
      if (!['GET','POST'].includes(req.method)) return send(res, 405, { message: '请求方式无效。' })
      const query = new URL(req.url, 'http://localhost').searchParams
      const workspace = query.get('workspace')
      const id = query.get('id')
      const version = query.get('version')
      const github = query.get('github')
      const host = query.get('host')
      const sha256 = query.get('sha256')
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(workspace ?? '') ||
          (github !== null && (id !== null || version !== null || !/^[1-9]\d{0,15}$/.test(github) ||
            !['dsh', 'opencode'].includes(host) || !/^[a-f0-9]{64}$/.test(sha256 ?? ''))) ||
          ((id !== null || version !== null) &&
            (!['dsh', 'opencode','workspace-plus'].includes(id) || !/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(version ?? '')))) {
        return send(res, 400, { message: '请选择有效的工作空间和插件版本。' })
      }
      try {
        if (req.method==='POST') {
          if (req.headers['x-vacp-account-action']!=='1') return send(res,403,{message:'请求来源无效。'})
          if (id!=='workspace-plus' || !/^[a-f0-9]{64}$/.test(sha256??'')) return send(res,400,{message:'请选择内置插件版本。'})
          return await run(async()=>{
            const account=await readAccount()
            if (!account) return send(res,401,{message:'请先登录 VACP。'})
            const result=await installWorkspacePlus(ctx,createVacpClient(account.address),account.token,workspace,
              {version,sha256,reinstall:query.get('reinstall')==='1'})
            return send(res,200,result)
          })
        }
        const account = await readAccount()
        if (!account) return send(res, 401, { message: '请先登录 VACP。' })
        const {address, token} = account
        const client = createVacpClient(address)
        if (!id && !github) {
          const items=await client.listPluginSources(token,workspace)
          const manager=ctx.get('pluginManager')
          const bundles=await manager?.listBundles?.() ?? []
          return send(res,200,await Promise.all(items.map(async item=>{
            if (item.kind!=='builtin' || item.id!=='workspace-plus') return item
            const bundle=bundles.find(bundle=>bundle.name===item.packageName && bundle.installed)
            const state=await workspacePlusInstallation(ctx,bundle,item.release)
            return {...item,...state,updateAvailable:state.action==='update',canInstall:!!manager?.installBundle}
          })))
        }
        const upstream = github ? await client.fetchGitHubPlugin(token,workspace,github,host,sha256)
          : await client.fetchPlugin(token,workspace,id,version)
        const type = upstream.headers.get('content-type')
        if (!upstream.body || (type !== 'application/gzip' && !(github && type === 'application/zip'))) {
          await upstream.body?.cancel()
          return send(res, 502, { message: 'VACP 未返回有效的插件安装包。' })
        }
        res.writeHead(200, {
          'Content-Type': type,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': upstream.headers.get('content-disposition') ?? 'attachment',
        })
        await pipeline(Readable.fromWeb(upstream.body),res)
      } catch (error) {
        if (res.headersSent || res.destroyed) { res.destroy(); return }
        if (error?.status===409) return send(res,409,{message:error.message})
        const status = [401, 404].includes(error?.status) ? error.status : 502
        if (req.method==='POST' && status===502) return send(res,502,{message:'安装失败，请刷新仓库，或下载安装包后在 DSH「插件」中安装。'})
        return send(res, status, { message: status === 401 ? 'VACP 登录已过期，请重新登录。' : '无法读取该插件或仓库。' })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind:'exact',path:'/api/vacp-plugin/skill-settings',auth:'required',
    async handler(req,res,peer) {
      if(!isDshOwner(ctx.connection,req,peer))return send(res,403,{message:'仅 DSH 所有者可配置资源'})
      if(!['GET','PUT'].includes(req.method)||(req.method==='PUT'&&req.headers['x-vacp-account-action']!=='1'))
        return send(res,405,{message:'请求方式无效'})
      return run(async()=>{
        try {
          const account=await readAccount()
          if(!account)return send(res,401,{message:'请先登录 VACP'})
          const settings={}
          for(const key of ['skills','mcps'])
            settings[key]=await readBinding(profile,account.serverAddress,account.email,'@'+key)??{}
          if(req.method==='GET'){
            if(!selectedSkill)delete settings.skills.official
            return send(res,200,settings)
          }
          const {workspace,id,enabled,kind='skills'}=await readJson(req,2048)
          if(typeof enabled!=='boolean')return send(res,400,{message:'开关参数无效'})
          if(!['skills','mcps'].includes(kind)||!workspaceIdPattern.test(workspace??'')||!workspaceIdPattern.test(id??''))
            return send(res,400,{message:'资源参数无效'})
          if(enabled){
            const catalog=await createVacpClient(account.address).listWorkspaceResources(account.token,workspace)
            if(kind==='skills' && id===officialId){
              if(!catalog.official?.some(item=>item.id===id))return send(res,400,{message:'仓库未提供该技能'})
              try{await repositorySkill(profile,createVacpClient(account.address),account,workspace)}
              catch{return send(res,502,{message:'仓库技能下载或校验失败，请刷新仓库并检查插件版本'})}
            }else if(!catalog[kind].some(item=>item.id===id&&(kind==='mcps'||item.installed)))
              return send(res,400,{message:'资源未安装或已不可用'})
          }
          const selections=settings[kind]
          const key=kind==='skills'&&id===officialId?'official':workspace
          const ids=new Set(selections[key]??[])
          if(enabled)ids.add(id);else ids.delete(id)
          selections[key]=[...ids]
          await writeBinding(profile,account,'@'+kind,selections)
          await restoreResources(account)
          return send(res,200,settings)
        }catch{return send(res,502,{message:'无法保存资源设置，请检查 VACP 连接'})}
      })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind:'exact',path:'/api/vacp-plugin/local-resources',auth:'required',
    async handler(req,res,peer) {
      if (!isDshOwner(ctx.connection,req,peer)) return send(res,403,{message:'仅 DSH 所有者可配置本地资源'})
      if (!['GET','PUT'].includes(req.method) || (req.method==='PUT' && req.headers['x-vacp-account-action']!=='1')) return send(res,405,{message:'请求方式无效'})
      return run(async()=>{
        try {
          const account=await readAccount()
          if (!account) return send(res,401,{message:'请先登录 VACP'})
          const entries=groups().map(({id,title})=>({id,title}))
          if(req.method==='GET'){
            const group=new URL(req.url,'http://localhost').searchParams.get('group')
            const binding=entries.some(g=>g.id===group) && await readBinding(profile,account.serverAddress,account.email,group)
            return send(res,200,{groups:entries,binding:binding||null})
          }
          const {group,workspace,skillIds,mcpIds,expected}=await readJson(req,16384)
          if (!entries.some(g=>g.id===group)) return send(res,400,{message:'请选择已有 DSH 工作区'})
          if (expected!==undefined) {
            const current=await readBinding(profile,account.serverAddress,account.email,group)
            if (JSON.stringify(current)!==JSON.stringify(expected))
              return send(res,409,{message:'工作区资源已变更，请刷新资源后重试。'})
          }
          let binding=null
          if (workspace!==null) {
            if(!workspaceIdPattern.test(workspace)) return send(res,400,{message:'工作空间无效'})
            const client=createVacpClient(account.address)
            const catalog=await client.listWorkspaceResources(account.token,workspace)
            const valid=(ids,items)=>Array.isArray(ids)&&ids.length<=50&&ids.every(id=>items.some(item=>item.id===id))
            if(!valid(skillIds,catalog.skills.filter(item=>item.installed))||!valid(mcpIds,catalog.mcps))return send(res,400,{message:'默认资源不可用或超过 50 项'})
            binding={workspace,skillIds,mcpIds}
          }
          await writeBinding(profile,account,group,binding)
          await restoreResources(account)
          return send(res,200,{groups:entries,binding})
        } catch { return send(res,502,{message:'无法更新本地资源，请检查 VACP 连接'}) }
      })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind:'exact',path:path+'/agent-tags',auth:'required',
    async handler(req,res,peer) {
      if (!isDshOwner(ctx.connection,req,peer)) return send(res,403,{message:'需要 DSH 所有者权限。'})
      if (!['GET','PUT'].includes(req.method)) return send(res,405,{message:'请求方式无效。'})
      const workspace=new URL(req.url,'http://localhost').searchParams.get('workspace')
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(workspace??'')) {
        return send(res,400,{message:'请选择有效的工作空间。'})
      }
      let body
      if (req.method==='PUT') {
        if (req.headers['x-vacp-account-action']!=='1') return send(res,403,{message:'请求来源无效。'})
        try {body=await readJson(req,2048);if (!Array.isArray(body?.tagIds)) throw Error()}
        catch {return send(res,400,{message:'标签选择无效。'})}
      }
      return run(async()=>{
        try {
          const account=await readAccount()
          if (!account) return send(res,401,{message:'请先登录 VACP。'})
          const client=createVacpClient(account.address)
          return send(res,200,await client.instanceTags(account.token,workspace,instance.instanceId,body))
        } catch(error) {
          if ([400,401,403].includes(error?.status)) return send(res,error.status,{message:error.message})
          if (error?.status===404) return send(res,404,{message:'此 VACP 服务尚未提供 Agent 标签。'})
          return send(res,502,{message:'无法读取或保存 Agent 标签，请检查 VACP 连接。'})
        }
      })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/vacp-plugin/resources', auth: 'required',
    async handler(req, res, peer) {
      if (!isDshOwner(ctx.connection, req, peer)) return send(res, 403, { message: '请在 DSH 所有者会话中查看 VACP 资源。' })
      if (req.method !== 'GET') return send(res, 405, { message: '请求方式无效。' })
      const id = new URL(req.url, 'http://localhost').searchParams.get('workspace')
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id ?? '')) {
        return send(res, 400, { message: '请选择工作空间。' })
      }
      try {
        const account = await readAccount()
        if (!account) return send(res, 401, { message: '请先登录 VACP。' })
        const { address, token } = account
        return send(res, 200, await createVacpClient(address).listWorkspaceResources(token, id))
      } catch (error) {
        if (error?.status === 401) return send(res, 401, { message: 'VACP 登录已过期，请重新登录。' })
        if (error?.status === 404) return send(res, 404, { message: '该工作空间不可用或当前 VACP 尚未提供资源目录。' })
        return send(res, 502, { message: '无法读取 VACP 资源目录，请重试。' })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind:'exact', path:path+'/services', auth:'required',
    async handler(req,res,peer) {
      if (!isDshOwner(ctx.connection,req,peer)) return send(res,403,{message:'需要 DSH 所有者权限。'})
      if (req.method !== 'GET' && req.method !== 'POST') return send(res,405,{message:'请求方式无效。'})
      if (req.method === 'POST' && req.headers['x-vacp-account-action'] !== '1') return send(res,403,{message:'请求来源无效。'})
      return run(async()=>{
        const {active,savedServices}=await serviceStore()
        const entries=active ? [active,...savedServices] : savedServices
        const list=()=>entries.map(service=>({
          name:service.name || new URL(service.address).host,alias:service.name || '',
          address:service.address,email:service.email || '',fingerprint:restoreSavedGrant(service).fingerprint || '',
          routeMode:service.routeMode??'auto',
          current:service.address===active?.address,authenticated:Boolean(service.token),
        }))
        if (req.method === 'GET') return send(res,200,{services:list()})
        let body
        try { body=await readJson(req,4096) } catch { return send(res,400,{message:'服务配置无效。'}) }
        if (!body || typeof body!=='object') return send(res,400,{message:'服务配置无效。'})
        if (body.action==='rename') {
          if (!active || active.address!==body.original) return send(res,409,{message:'当前服务已切换，请刷新。'})
          let name
          try { name=serviceAlias(body.name) } catch { return send(res,400,{message:'服务商别名最多 48 个字符，请使用单行文字。'}) }
          const routeMode=body.routeMode??active.routeMode??'auto'
          if (!['auto','proxy'].includes(routeMode)) return send(res,400,{message:'连接方式无效。'})
          if (routeMode==='proxy' && !active.fingerprint) return send(res,400,{message:'请先配置该服务的证书指纹。'})
          const updated={...active,name,routeMode}
          await writeGrant(updated,savedServices)
          providers.rename(name)
          if (routeMode!==(active.routeMode??'auto')) {
            releaseTunnel()
            await sync(undefined)
          }
          if (active.token && !active.logoutPending) void forConnection(updated).then(report).catch(()=>{})
          return send(res,200,{ok:true})
        }
        if (body.action==='save' || body.action==='remove') {
          const original=entries.find(service=>service.address===body.original)
          if (body.original!=null && !original) return send(res,404,{message:'服务配置已变更，请刷新。'})
          if (original && original.address===active?.address) return send(res,409,{message:'请先切换到其他服务或退出当前账号。'})
          const remaining=savedServices.filter(service=>service!==original)
          if (body.action==='remove') {
            if (!original) return send(res,404,{message:'找不到服务配置。'})
          } else {
            let name
            try { name=serviceAlias(body.name??'') } catch { return send(res,400,{message:'服务商别名最多 48 个字符，请使用单行文字。'}) }
            if (typeof body.address!=='string' || body.address.length>512)
              return send(res,400,{message:'请填写有效的服务地址。'})
            let config
            try { config=transportConfig(body.address.trim(),body.fingerprint,body.routeMode??original?.routeMode) }
            catch { return send(res,400,{message:'请核对服务地址，并填写 DSH 加密入口的 SHA-256 证书指纹。'}) }
            if (entries.some(service=>service!==original && service.address===config.address))
              return send(res,409,{message:'此服务地址已保存，请编辑已有配置。'})
            const sameTrust=original?.address===config.address && restoreSavedGrant(original).fingerprint===config.fingerprint
            remaining.push({...(sameTrust ? original : {}),...config,name})
          }
          await writeGrant(active,remaining)
          return send(res,200,{ok:true})
        }
        if (body.action!==undefined) return send(res,400,{message:'未知操作。'})
        const target=body.address
        const next=savedServices.find(service=>service.address===target)
        if (target !== null && !next) return send(res,404,{message:'找不到已保存的服务。'})
        if (active?.logoutPending) return send(res,409,{message:'请先完成当前账号的退出。'})
        await sync(undefined)
        releaseTunnel()
        await writeGrant(next?.token ? next : null, active ? [...savedServices,active] : savedServices)
        rotationCheckedAt=0
        return send(res,200,{ok:true})
      })
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path, auth: 'required',
    async handler(req, res, peer) {
      if (!isDshOwner(ctx.connection, req, peer)) return send(res, 403, { message: 'DSH 未能确认当前窗口的所有者身份。请在本机 DSH 主窗口重试，或更新 DSH 后重新启动。' })
      if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) return send(res, 405, { message: '请求方式无效。' })
      const mutation = req.method !== 'GET'
      if (mutation && req.headers['x-vacp-account-action'] !== '1') return send(res, 403, { message: '请求来源无效。' })
      let loginInput
      if (req.method === 'POST') {
        try {
          loginInput = await readLogin(req)
        } catch (error) {
          if (error.code==='vacp_login_code') return send(res,400,{message:error.message})
          return send(res, 400, { message: '请检查登录信息和服务地址。更换服务地址时，请填写目标 VACP 的证书 SHA-256 指纹。' })
        }
      }

      return run(async () => {
      try {
        const grant = await savedGrant()
        const account = grant?.logoutPending ? null : grant
        if (req.method==='PUT') {
          if (!account) return send(res,401,{message:'请先登录 VACP。'})
          let config
          try {
            const {fingerprint}=await readJson(req,1024)
            if (typeof fingerprint!=='string' || !fingerprint.trim()) throw new Error('Invalid fingerprint')
            config=transportConfig(account.address,fingerprint,account.routeMode)
            if (!config.fingerprint) throw new Error('Missing fingerprint')
          } catch { return send(res,400,{message:'请填写有效的证书 SHA-256 指纹。'}) }
          const candidate=await startEncryptedTransport(config)
          const updated={...account,fingerprint:config.fingerprint}
          const runtime={...updated,serverAddress:updated.address,address:candidate.address}
          try {
            const workspaces=await createVacpClient(runtime.address).listWorkspaces(updated.token)
            await writeGrant(updated)
            releaseTunnel()
            tunnel={key:tunnelKey(config),pending:Promise.resolve(candidate)}
            await sync(runtime,workspaces)
            return send(res,200,accountView(runtime,workspaces,Boolean(remote)))
          } finally {
            if (!tunnel || (await tunnel.pending.catch(()=>null))!==candidate) candidate.close()
          }
        }
        if (req.method === 'GET') {
          if (!account) {
            await sync(undefined)
            return send(res, 200, loggedOutStatus(grant))
          }
          try {
            const runtime = await forConnection(account)
            let workspaces
            try { workspaces = await createVacpClient(runtime.address).listWorkspaces(account.token) }
            catch (error) {
              const recovered = !error?.status && await recoverPairing(account).catch(()=>undefined)
              if (!recovered) throw error
              return send(res,200,accountView(recovered.runtime,recovered.workspaces,Boolean(remote)))
            }
            return send(res, 200, await signedInView(runtime,workspaces))
          } catch (error) {
            if (!error?.accountRejected) return send(res,200,{
              ...accountView(account,[],Boolean(remote),false), message:error.code==='vacp_handshake'?error.message:'无法连接 VACP。若服务端已换证书，请更新已核对的指纹。',
            })
            await expireLogin(account)
            return send(res, 200, loggedOutStatus())
          }
        }

        if (req.method === 'DELETE') {
          if (account) await writeGrant({...account,logoutPending:true})
          await sync(undefined)
          const revoked = !grant || await finishLogout(grant)
          return send(res, 200, { ...loggedOutView,
            message: revoked ? '已退出 VACP，工作空间模型已关闭。' : '已退出本机，恢复连接后会撤销服务端凭据。' })
        }

        if (grant?.logoutPending && !await finishLogout(grant)) {
          return send(res, 503, { message: '上一次退出的服务端凭据仍待撤销，请恢复连接后重试。' })
        }
        const input = loginInput
        if (account) {
          try {
            await createVacpClient(await connectionAddress(account)).listWorkspaces(account.token)
            return send(res, 409, { message: '请先退出当前 VACP 账号。' })
          } catch (error) {
            if (error?.status !== 401) throw error
          }
        }
        const client = createVacpClient(await connectionAddress(input))
        const login = await client.login({ ...input, device: 'DSH Desktop', version: manifest.version,console:true })
        let stage='读取工作空间'
        let workspaces, entry
        try {
          workspaces = await client.listWorkspaces(login.accountToken)
          stage='保存到 DSH 凭据库'
          const profile=(await serviceStore()).savedServices.find(service=>service.address===input.address)
          entry = { name:input.name??profile?.name, address:input.address, fingerprint:input.fingerprint, routeMode:input.routeMode, email:login.user.email, token:login.accountToken }
          if (login.consoleGrant) entry.consoleGrant=login.consoleGrant
          await writeGrant(entry)
        } catch (error) {
          await client.logout(login.accountToken).catch(() => {})
          return send(res,502,{message:'VACP 已验证账号，但'+stage+'失败'+(error?.status?'（HTTP '+error.status+'）':'')+'。'})
        }
        return send(res,200,await signedInView(await forConnection(entry),workspaces))
      } catch (error) {
        if (error.code==='vacp_handshake') return send(res,502,{message:error.message})
        if (loginInput && [400,403,409,429].includes(error?.status)) return send(res,error.status,{message:error.message})
        if (loginInput && error?.status>=500) return send(res,502,{message:'VACP 登录服务返回 HTTP '+error.status+'，请检查服务端日志。'})
        const message = error?.status === 401 ? (loginInput?.code ? '授权码无效、已使用或已过期，请重新打开授权页。' : '邮箱或密码不正确。') : '无法连接 VACP，请检查服务地址、证书指纹和服务端加密入口。'
        return send(res, error?.status === 401 ? 401 : 502, { message })
      }
      })
    },
  }))
}
