import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createVacpClient } from './account-client.js'

const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
// We construct profiles directly, bypassing DSH's conversion from the provider
// setting (requestImageMaxBytes) to the normalized profile field (maxImageBytes).
const requestImageMaxBytes = 1024 * 1024
const requestImageBudget = {
  requestImagePixelBudget: 2048 * 2048,
  requestImageMaxBytes,
  maxImageBytes: requestImageMaxBytes,
  // Leave 2 MiB of the 8 MiB gateway limit for text, tools and JSON overhead.
  maxRequestImageBytes: 6 * 1024 * 1024,
  requestImageBudgetCount: 4,
  maxRequestImages: 50,
  imageOffloadCountQuantum: 10,
}

const noAmbientAuth = {
  credentials: {
    read: async () => undefined,
    list: async () => [],
    modify: async () => undefined,
    delete: async () => {},
  },
  authContext: { env: async () => undefined, fileExists: async () => false },
}

export async function createWorkspaceModels(ctx) {
  const resolve = createRequire(ctx.profileContext.installAnchor)
  const piEntry = resolve.resolve('@deepseek-ai/dsh-llm-pi-ai')
  const sdk = ctx.pluginPackages.packageOf('@earendil-works/pi-ai', pathToFileURL(piEntry).href)
  const apiExport = sdk?.manifest.exports?.['./api/*']?.import
  if (typeof apiExport !== 'string') throw new Error('此 DSH 宿主缺少兼容的 OpenAI Completions 适配器。')
  const protocolEntry = join(sdk.dir, apiExport.replace('*', 'openai-completions.lazy'))
  const [{ PiAiAdapter }, { openAICompletionsApi }, { LlmError }] = await Promise.all([
    import(pathToFileURL(piEntry).href),
    import(pathToFileURL(protocolEntry).href),
    import(pathToFileURL(resolve.resolve('@deepseek-ai/dsh-llm')).href),
  ])
  const protocol = openAICompletionsApi()
  let registration, account, accountLifetime, serviceName, refreshing
  let profiles = new Map()
  const sessions = new Map()

  async function sessionFor(provider, profile) {
    const selected = account
    if (!selected || profiles.get(provider) !== profile) throw new LlmError('请重新同步 VACP 工作空间模型。', 'MISSING_CREDENTIAL')
    if (!sessions.has(provider)) {
      sessions.set(provider, createVacpClient(selected.address).connectWorkspace(selected.token, profile.workspaceId))
    }
    const pending = sessions.get(provider)
    try {
      const session = await pending
      if (account !== selected || profiles.get(provider) !== profile || Date.parse(session.expiresAt) <= Date.now()) {
        throw new Error('workspace session is no longer active')
      }
      return session.accessToken
    } catch {
      if (sessions.get(provider) === pending) sessions.delete(provider)
      throw new LlmError('无法连接该 VACP 工作空间，请刷新模型或重新登录。', 'MISSING_CREDENTIAL')
    }
  }

  class WorkspaceAdapter extends PiAiAdapter {
    async listModels(provider) {
      const profile = profiles.get(provider)
      return profile?.piProvider.getModels().map(model => ({
        provider, id: model.id, name: model.name, inputModalities: model.input ?? ['text'],
      })) ?? []
    }
  }
  const adapter = new WorkspaceAdapter({
    profiles: () => profiles,
    auth: noAmbientAuth,
    resolveApiKey: sessionFor,
    // 声明 image 输入后 pi-ai 在发送含图请求时要求宿主持久附件服务；缺失内核会拒绝图片。
    resolveAttachments: () => ctx.get('attachments'),
  })

  function rename(name) {
    serviceName = name
    let changed=false
    for (const profile of profiles.values()) {
      const label=(name || 'VACP')+' · '+profile.workspaceName
      if (profile.displayName===label) continue
      profile.displayName=profile.piProvider.name=label
      changed=true
    }
    if (changed) registration?.replace([...profiles.keys()])
  }

  function sync(nextAccount, workspaces = []) {
    // A login, logout or manual sync supersedes any earlier picker read.
    refreshing = undefined
    const modelSpaces = workspaces.filter(workspace => workspace.models?.length)
    const sameAccount = account?.token === nextAccount?.token && account?.address === nextAccount?.address
    const previous = profiles
    const lifetime = sameAccount ? accountLifetime : new AbortController()
    const nextProfiles = new Map(modelSpaces.map(workspace => {
      const provider = 'vacp-' + workspace.id
      const signature = JSON.stringify([workspace.name, workspace.models, workspace.modelLimits])
      // A change in one workspace must not invalidate another's pending sessionFor().
      const existing = previous.get(provider)
      if (sameAccount && existing?.signature === signature) return [provider, existing]
      const displayName = (nextAccount.name || 'VACP') + ' · ' + workspace.name
      const baseUrl = new URL('/v1', nextAccount.address).href
      const scopedOptions = options => ({ ...options,
        signal: options?.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal })
      const models = workspace.models.map(alias => {
        const limits = workspace.modelLimits?.[alias]
        const efforts = thinkingLevels.filter(level => limits?.reasoningEfforts?.includes(level))
        const reasoning = efforts.length > 0
        const vision = limits?.supportsImage === true
        const thinkingLevelMap = Object.fromEntries(thinkingLevels.map(level =>
          [level, efforts.includes(level) ? (level === 'off' ? 'none' : level) : null]))
        return {
          id: alias, name: alias, provider, baseUrl, api: 'openai-completions',
          input: vision ? ['text','image'] : ['text'], reasoning,
          ...(reasoning ? { thinkingLevelMap } : {}),
          contextWindow: limits?.contextWindow ?? 32768,
          maxTokens: limits?.maxOutputTokens ?? 4096,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          compat: { supportsStore: false, supportsDeveloperRole: false, maxTokensField: 'max_tokens', supportsReasoningEffort: reasoning },
        }
      })
      return [provider, {
        provider, displayName, signature, workspaceId: workspace.id, workspaceName:workspace.name, streamIdleTimeoutMs: 120000,
        imageModels: new Set(models.filter(model => model.input.includes('image')).map(model => model.id)),
        ...requestImageBudget,
        configuredMaxTokens: new Map(models.map(model => [model.id, model.maxTokens])), modelErrors: new Map(),
        piProvider: {
          id: provider, name: displayName, baseUrl,
          getModels: () => models,
          auth: { apiKey: { name: 'VACP', resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key }, source: 'VACP' }) } },
          stream: (model, context, options) => protocol.stream(model, context, scopedOptions(options)),
          streamSimple: (model, context, options) => protocol.streamSimple(model, context, scopedOptions(options)),
        },
      }]
    }))
    if (sameAccount && previous.size === nextProfiles.size &&
      [...nextProfiles].every(([id, profile]) => previous.get(id) === profile)) return rename(nextAccount?.name)
    profiles = nextProfiles
    try {
      if (registration) registration.replace([...profiles.keys()])
      else if (profiles.size) registration = ctx.llm.registerAdapter([...profiles.keys()], adapter)
    } catch (error) {
      profiles = previous
      throw error
    }
    if (!sameAccount) {
      accountLifetime?.abort()
      accountLifetime = lifetime
      sessions.clear()
    }
    else for (const provider of sessions.keys()) if (!profiles.has(provider)) sessions.delete(provider)
    account = sameAccount ? account : nextAccount
    rename(nextAccount?.name)
  }

  // Web and mobile can open several pickers at once. Only share the in-flight
  // read, never a completed response: a route may have just been disabled.
  async function refresh(source, selecting=false) {
    const selected = account
    if (!selected || source.token !== selected.token || source.address !== selected.address) {
      throw new Error('VACP account changed')
    }
    if (!refreshing) {
      // Leave room for DSH to build the native catalogue within the 9s request.
      const signal = AbortSignal.any([accountLifetime.signal, AbortSignal.timeout(selecting ? 6000 : 2500)])
      const pending = createVacpClient(selected.address).listWorkspaces(selected.token, signal)
        .then(spaces => {
          signal.throwIfAborted()
          if (!Array.isArray(spaces)) throw new Error('Invalid VACP workspace list')
          if (refreshing === pending) sync({ ...selected, name: serviceName }, spaces)
        }).finally(() => {
          if (refreshing === pending) refreshing = undefined
        })
      refreshing = pending
    }
    await refreshing
    if (account !== selected) throw new Error('VACP account changed')
    return profiles.size
  }

  const supportsImage = (provider, model) => profiles.get(provider)?.imageModels.has(model)
  const hasModel = (source,provider,model) => Boolean(account && account.token===source.token &&
    account.address===source.address && profiles.get(provider)?.configuredMaxTokens.has(model))
  // Export only picker metadata from this login. Never forward provider URLs or auth.
  function pickerGroups(source) {
    if (!account || account.token!==source.token || account.address!==source.address) return []
    return [...profiles.values()].map(profile=>({
      id:profile.provider,name:profile.displayName,
      models:profile.piProvider.getModels().map(model=>{
        const efforts=thinkingLevels.filter(level=>model.thinkingLevelMap?.[level]!=null)
        return {id:model.id,name:model.name,supportsImage:profile.imageModels.has(model.id),
          ...(efforts.length?{reasoning:{efforts:efforts.map(id=>({id,name:id}))}}:{})}
      }),
    }))
  }
  return { sync, rename, refresh, supportsImage, hasModel, pickerGroups, dispose: () => {
    sync(undefined)
    registration?.()
    registration = undefined
  } }
}
