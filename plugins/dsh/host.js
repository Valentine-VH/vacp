import { createVacpClient } from './account-client.js'
import { Readable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createWorkspaceModels } from './models.js'
import { mountRemoteConversations } from './remote-conversations.js'
import { createPluginUpdate } from './plugin-update.js'
import { createWorkspaceResources, workspaceIdPattern } from './workspace-resources.js'
import { discoverRotatedPin, presetVacpAddress, restoreSavedGrant, startEncryptedTransport, transportConfig } from './encrypted-transport.js'
import { isDshOwner } from './owner.js'
import manifest from './package.json' with { type: 'json' }

export const name = 'vacp-account'
export const inject = ['webServer', 'connection', 'credentials', 'llm', 'profileContext', 'pluginPackages']

const credential = 'vacp-account/default'
const path = '/api/vacp-plugin/account'
const loggedOutView = { account:null, workspaces:[], presetAddress:presetVacpAddress }
async function profileInstance(dir) {
  const path = join(dir,'vacp-instance-id')
  await writeFile(path,randomUUID(),{flag:'wx',mode:0o600}).catch(error=>{
    if (error.code!=='EEXIST') throw error
  })
  const instanceId = (await readFile(path,'utf8')).trim()
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(instanceId)) throw new Error('Invalid VACP instance ID')
  return {instanceId,hostName:hostname().trim().slice(0,160)||'未知主机',version:manifest.version}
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
  const service = transportConfig(address.trim(),fingerprint)
  if (code !== undefined) {
    if (typeof code!=='string' || code.length>30 || !/^[a-f\d]{20}$/i.test(code.replace(/[\s-]/g,'')) ||
        typeof verifier!=='string' || !/^[\w-]{43}$/.test(verifier)) throw new Error('invalid code')
    return {...service,code,verifier}
  }
  if (typeof email !== 'string' || !email.trim() || email.length > 254 ||
      typeof password !== 'string' || !password || password.length > 128) throw new Error('invalid input')
  return { ...service, email:email.trim(), password }
}

export async function apply(ctx) {
  const instance = await profileInstance(ctx.profileContext.dir)
  function accountView(account, workspaces, remoteConversations) {
    return {
      account: { email: account.email, address: account.serverAddress??account.address,
        encrypted: Boolean(account.fingerprint) },
      instanceId: instance.instanceId,
      remoteConversations,
      workspaces: workspaces.map(({ id, name, role, models }) => ({ id, name, role, models: models ?? [] })),
    }
  }
  const providers = await createWorkspaceModels(ctx)
  const pluginUpdate = createPluginUpdate(ctx)
  const resources = createWorkspaceResources(ctx)
  const resourcePreference = 'vacp-account/resource-workspace'
  let queue = Promise.resolve()
  let disposed = false
  function run(operation) {
    const result = queue.then(() => { if (!disposed) return operation() })
    queue = result.catch(() => {})
    return result
  }
  let remote
  let tunnel
  function releaseTunnel() {
    const previous=tunnel
    tunnel=undefined
    void previous?.pending.then(bridge=>bridge.close()).catch(()=>{})
  }
  async function connectionAddress(account) {
    // Existing HTTPS and loopback sessions used the client's original transport.
    // New logins always carry the effective, origin-specific pin from readLogin.
    if (!account.fingerprint) {
      createVacpClient(account.address)
      return account.address
    }
    const config=transportConfig(account.address,account.fingerprint)
    const key=config.address+'#'+config.fingerprint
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
  async function savedGrant() {
    const record = await ctx.credentials.readRecord(credential)
    return record?.kind === 'grant' ? restoreSavedGrant(record.payload) : null
  }
  async function readAccount() {
    const grant = await savedGrant()
    return grant && !grant.logoutPending ? forConnection(grant) : null
  }
  async function restoreResources(account) {
    if (!account) return resources.sync(null)
    const saved=await ctx.credentials.readRecord(resourcePreference)
    const preference=saved?.kind==='grant' ? saved.payload : undefined
    const workspace=preference?.address===account.serverAddress && preference?.email===account.email
      ? preference.workspace : null
    return resources.sync(account,workspace)
  }
  async function finishLogout(account) {
    try { await createVacpClient(await connectionAddress(account)).logout(account.token) }
    catch (error) { if (error?.status !== 401) return false }
    await ctx.credentials.deleteRecord(credential)
    releaseTunnel()
    return true
  }
  let rotationCheckedAt=0
  async function recoverPairing(grant) {
    if (!grant.fingerprint || Date.now()-rotationCheckedAt<30_000) return
    rotationCheckedAt=Date.now()
    const fingerprint=await discoverRotatedPin(grant.address,grant.fingerprint)
    if (!fingerprint) return
    const candidate=await startEncryptedTransport(transportConfig(grant.address,fingerprint))
    let adopted=false
    try {
      const ready=await fetch(candidate.address+'/health/live',{signal:AbortSignal.timeout(5000)})
      if (!ready.ok) return
      const updated={...grant,fingerprint}
      const runtime={...updated,serverAddress:updated.address,address:candidate.address}
      const workspaces=await createVacpClient(runtime.address).listWorkspaces(updated.token)
      await ctx.credentials.modifyRecord(credential,async()=>({kind:'grant',payload:updated}))
      releaseTunnel()
      tunnel={key:updated.address+'#'+fingerprint,pending:Promise.resolve(candidate)}
      adopted=true
      await sync(runtime,workspaces)
      return {runtime,workspaces}
    } finally { if (!adopted) candidate.close() }
  }
  async function maintainAccount() {
    const grant = await savedGrant()
    if (!grant) { await resources.clear();return }
    if (grant.logoutPending) await finishLogout(grant)
    else {
      const account=await forConnection(grant)
      report(account)
      await restoreResources(account)
    }
  }
  async function sync(account, workspaces) {
    if (disposed) return
    providers.sync(account, workspaces)
    await restoreResources(account)
    report(account)
    await remote?.sync(account, workspaces)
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
    void createVacpClient(account.address).reportInstance(account.token, instance)
      .catch(error => {
        if (error?.status || !account.fingerprint) return
        return run(async()=>{
          const grant=await savedGrant()
          if (grant && !grant.logoutPending && grant.token===account.token &&
            grant.address===account.serverAddress && grant.fingerprint===account.fingerprint) await recoverPairing(grant)
        }).catch(()=>{})
      }).finally(() => { reporting = false })
  }

  ctx.effect(() => {
    const timer = setInterval(() => { void run(maintainAccount).catch(() => {}) }, 30_000)
    timer.unref()
    void run(maintainAccount).catch(()=>{})
    return () => { clearInterval(timer); disposed = true; providers.dispose(); releaseTunnel(); void resources.clear() }
  })
  ctx.inject(['sessionController', 'workspaceRegistry', 'fileUploads'], remoteCtx => {
    const bridge = mountRemoteConversations(remoteCtx, readAccount, run, instance, prepareSessionModel,
      scope=>{
        const active=resources.status()
        return (!active.skills.length && !active.mcps.length) || active.workspace===scope
      })
    remote = bridge
    void run(async () => {
      const account = await readAccount()
      if (account && remote === bridge) {
        await bridge.sync(account, await createVacpClient(account.address).listWorkspaces(account.token))
      }
    }).catch(() => {})
    remoteCtx.effect(() => () => { bridge.close(); if (remote === bridge) remote = undefined })
  })
  void run(async () => {
    const account = await readAccount()
    if (account) {
      const workspaces = await createVacpClient(account.address).listWorkspaces(account.token)
      await sync(account, workspaces)
    } else await maintainAccount()
  }).catch(() => {})

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/api/vacp-plugin/models', auth: 'required',
    async handler(req, res, peer) {
      if (!isDshOwner(ctx.connection, req, peer)) return send(res, 403, { message: '请在 DSH 所有者会话中配置模型。' })
      if (req.method !== 'POST') return send(res, 405, { message: '请求方式无效。' })
      if (req.headers['x-vacp-account-action'] !== '1') return send(res, 403, { message: '请求来源无效。' })
      const id = new URL(req.url, 'http://localhost').searchParams.get('workspace')
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id ?? '')) {
        return send(res, 400, { message: '请选择有效的工作空间。' })
      }
      let body
      try { body = await readJson(req, 16384) }
      catch { return send(res, 400, { message: '模型配置格式无效。' }) }
      return run(async () => {
        try {
          const account = await readAccount()
          if (!account) return send(res, 401, { message: '请先登录 VACP。' })
          const client = createVacpClient(account.address)
          const route = await client.addWorkspaceModel(account.token, id, body)
          try {
            const workspaces = await client.listWorkspaces(account.token)
            await sync(account, workspaces)
            return send(res, 201, { ...route, ...accountView(account, workspaces, Boolean(remote)) })
          } catch {
            return send(res, 201, { ...route, message: '模型已保存到 VACP，请点击「同步模型」刷新。' })
          }
        } catch (error) {
          if ([400, 401, 403, 409].includes(error?.status)) return send(res, error.status, { message: error.message })
          return send(res, 502, { message: '无法确认配置结果，请先同步模型再重试。' })
        }
      })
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
          const result = req.method === 'GET' ? await pluginUpdate.check(account, workspace)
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
      if (req.method !== 'GET') return send(res, 405, { message: '请求方式无效。' })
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
            (!['dsh', 'opencode'].includes(id) || !/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(version ?? '')))) {
        return send(res, 400, { message: '请选择有效的工作空间和插件版本。' })
      }
      try {
        const account = await readAccount()
        if (!account) return send(res, 401, { message: '请先登录 VACP。' })
        const {address, token} = account
        const client = createVacpClient(address)
        if (!id && !github) return send(res, 200, await client.listPluginSources(token, workspace))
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
        const status = [401, 404].includes(error?.status) ? error.status : 502
        return send(res, status, { message: status === 401 ? 'VACP 登录已过期，请重新登录。' : '无法读取该插件或仓库。' })
      }
    },
  }))

  ctx.effect(() => ctx.webServer.register({
    kind:'exact',path:'/api/vacp-plugin/local-resources',auth:'required',
    async handler(req,res,peer) {
      if (!isDshOwner(ctx.connection,req,peer)) return send(res,403,{message:'仅 DSH 所有者可配置本地资源'})
      if (req.method==='GET') return send(res,200,resources.status())
      if (req.method!=='PUT' || req.headers['x-vacp-account-action']!=='1') return send(res,405,{message:'请求方式无效'})
      return run(async()=>{
        try {
          const {workspace}=await readJson(req,1024)
          if (workspace!==null && (typeof workspace!=='string' || !workspaceIdPattern.test(workspace))) {
            return send(res,400,{message:'工作空间无效'})
          }
          const account=await readAccount()
          if (!account) return send(res,401,{message:'请先登录 VACP'})
          if (workspace && !(await createVacpClient(account.address).listWorkspaces(account.token)).some(item=>item.id===workspace)) {
            return send(res,404,{message:'当前账号无法访问此工作空间'})
          }
          await ctx.credentials.modifyRecord(resourcePreference,async()=>({kind:'grant',payload:{
            address:account.serverAddress,email:account.email,workspace,
          }}))
          return send(res,200,await resources.sync(account,workspace))
        } catch { return send(res,502,{message:'无法更新本地资源，请检查 VACP 连接'}) }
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
    kind: 'exact', path, auth: 'required',
    async handler(req, res, peer) {
      if (!isDshOwner(ctx.connection, req, peer)) return send(res, 403, { message: '请在 DSH 所有者会话中管理 VACP 账号。' })
      if (!['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) return send(res, 405, { message: '请求方式无效。' })
      const mutation = req.method !== 'GET'
      if (mutation && req.headers['x-vacp-account-action'] !== '1') return send(res, 403, { message: '请求来源无效。' })
      let loginInput
      if (req.method === 'POST') {
        try {
          loginInput = await readLogin(req)
        } catch {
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
            config=transportConfig(account.address,fingerprint)
            if (!config.fingerprint) throw new Error('Missing fingerprint')
          } catch { return send(res,400,{message:'请填写有效的证书 SHA-256 指纹。'}) }
          const candidate=await startEncryptedTransport(config)
          const updated={...account,fingerprint:config.fingerprint}
          const runtime={...updated,serverAddress:updated.address,address:candidate.address}
          try {
            const workspaces=await createVacpClient(runtime.address).listWorkspaces(updated.token)
            await ctx.credentials.modifyRecord(credential,async()=>({kind:'grant',payload:updated}))
            releaseTunnel()
            tunnel={key:config.address+'#'+config.fingerprint,pending:Promise.resolve(candidate)}
            await sync(runtime,workspaces)
            return send(res,200,accountView(runtime,workspaces,Boolean(remote)))
          } finally {
            if (!tunnel || (await tunnel.pending.catch(()=>null))!==candidate) candidate.close()
          }
        }
        if (req.method === 'GET') {
          if (!account) {
            await sync(undefined)
            return send(res, 200, { ...loggedOutView,
              ...(grant?.logoutPending ? {message: '已退出本机，恢复连接后会撤销服务端凭据。'} : {}) })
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
            await sync(runtime, workspaces)
            return send(res, 200, accountView(runtime, workspaces, Boolean(remote)))
          } catch (error) {
            if (error?.status !== 401) return send(res,200,{
              ...accountView(account,[],Boolean(remote)), message:'无法连接 VACP。若服务端已换证书，请更新已核对的指纹。',
            })
            await sync(undefined)
            return send(res, 200, { ...loggedOutView, message: '登录已过期，请重新登录。' })
          }
        }

        if (req.method === 'DELETE') {
          if (account) await ctx.credentials.modifyRecord(credential, async () => ({
            kind: 'grant', payload: { ...account, logoutPending: true },
          }))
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
        const login = await client.login({ ...input, device: 'DSH Desktop', version: manifest.version })
        const entry = { address: input.address, fingerprint:input.fingerprint, email: login.user.email, token: login.accountToken }
        try {
          const workspaces = await client.listWorkspaces(entry.token)
          await ctx.credentials.modifyRecord(credential, async () => ({ kind: 'grant', payload: entry }))
          const runtime=await forConnection(entry)
          await sync(runtime, workspaces)
          return send(res, 200, accountView(runtime, workspaces, Boolean(remote)))
        } catch (error) {
          await sync(undefined)
          await client.logout(entry.token).catch(() => {})
          throw error
        }
      } catch (error) {
        const message = error?.status === 401 ? (loginInput?.code ? '授权码无效、已使用或已过期，请重新打开授权页。' : '邮箱或密码不正确。') : '无法连接 VACP，请检查服务地址、证书指纹和服务端加密入口。'
        return send(res, error?.status === 401 ? 401 : 502, { message })
      }
      })
    },
  }))
}
