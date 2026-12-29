import { openTransport } from "./transport.mjs"

const prefix = "/api/v1/agent-plugin-auth/account"
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const validText = v => typeof v === "string" && v.length > 0 && !/[\x00-\x1f\x7f]/.test(v)
const alive = expiresAt => Number.isFinite(Date.parse(expiresAt)) && Date.parse(expiresAt) > Date.now()

export function account(context, allowExpired = false, saved = context.getSecret()) {
  if (!saved) context.fail("VACP_LOGIN_REQUIRED", "请先用 vah vacp login 登录")
  if (saved.v !== 1 || !uuid.test(saved.user?.id) || !/^vacp_va_account_[\w-]{43}$/.test(saved.accountToken)) {
    context.fail("VACP_GRANT_INVALID", "本机登录记录不兼容，请用 vah vacp logout --local 清理后重登")
  }
  if (!allowExpired && !alive(saved.expiresAt)) context.fail("VACP_EXPIRED", "登录已过期，请先退出再登录")
  return saved
}

function origin(context, server) {
  if (typeof server !== "string" || server.length > 512 || !URL.canParse(server) ||
      !/^https?:\/\/[^/?#@\\\s\x00-\x1f\x7f]+\/?$/i.test(server) || new URL(server).port === "0") {
    context.fail("VACP_SERVER", "请用 --server 指定 VACP 服务根地址，只含协议、主机和端口")
  }
  return new URL(server)
}

// Only a new login can use package defaults. Restoring a grant always uses
// the server and pin saved together with that account, even after an upgrade.
export function loginService(context, server, fingerprint) {
  const preset = context.deployment
  if (server === undefined && !preset) context.fail("VACP_SERVER", "此安装包未预置默认源，请用 --server 指定 VACP 服务根地址")
  if (fingerprint === "") context.fail("VACP_PIN", "指定指纹不能为空")
  const target = origin(context, server === undefined ? preset.origin : server)
  const pin = fingerprint ?? (target.origin === preset?.origin ? preset.fingerprint : undefined)
  return service(context, target.origin, pin)
}

export function service(context, server, fingerprint = "") {
  const url = origin(context, server)
  if (typeof fingerprint !== "string") context.fail("VACP_PIN", "证书指纹无效")
  const pin = fingerprint.replace(/[:\s]/g, "").toLowerCase()
  if (fingerprint && !/^[a-f0-9]{64}$/.test(pin)) context.fail("VACP_PIN", "请核对 VACP 的 SHA-256 证书指纹")
  if (url.protocol === "http:" && !["localhost","127.0.0.1","[::1]"].includes(url.hostname) && !pin) {
    context.fail("VACP_PIN_REQUIRED", "远程 HTTP 服务需要 --fingerprint，使用 VACP 配对信息中的证书指纹")
  }
  return { server: url.origin, fingerprint: pin }
}

export async function client(context, saved) {
  const { server, fingerprint } = service(context, saved.server, saved.fingerprint)
  const base = fingerprint ? await openTransport(context, server, fingerprint) : server
  let agentConnector = false
  async function request(path, { method = "GET", token, body, gateway = false, logout = false } = {}) {
    const endpoint = base + (gateway ? "" : prefix) + path
    const headers = new Headers({ Accept: "application/json" })
    if (token) headers.set("Authorization", "Bearer " + token)
    if (body) headers.set("Content-Type", "application/json")
    let response
    try {
      response = await fetch(endpoint, {
        method, headers, redirect: "error", body: body && JSON.stringify(body),
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]),
      })
    } catch {
      if (context.signal.aborted) context.fail("CANCELLED", "已取消 VACP 请求")
      context.fail("VACP_NETWORK", "无法连接 VACP，请检查服务地址、证书和网络")
    }
    if (logout && response.status === 401) return
    if (!response.ok) {
      await response.body?.cancel()
      if (fingerprint && response.headers.get("x-vacp-transport") === "pin") {
        context.fail("VACP_PIN", "配对证书已过期或指纹不匹配，请核对 VACP 配对信息")
      }
      if (response.status === 401) context.fail("VACP_AUTH_FAILED", path === "/login"
        ? "邮箱密码或一次性授权码无效" : "VACP 登录已失效或被撤销，请退出后重新登录")
      if (response.status === 403) context.fail("VACP_FORBIDDEN", "VACP 已拒绝当前空间的访问")
      if (response.status === 429) context.fail("VACP_RATE_LIMIT", "VACP 请求达到限制，请稍后再试")
      if (response.status === 400 && path === "/login") context.fail("VACP_LOGIN_REJECTED",
        "登录请求被拒绝，请确认 VACP 服务端已支持 va-harness 并检查登录信息")
      context.fail("VACP_REQUEST_FAILED", "VACP 请求失败，HTTP " + response.status)
    }
    if (path === "/workspaces") agentConnector = response.headers.get("x-vacp-agent-connector") === "1"
    if (response.status === 204) return
    try { return await response.json() }
    catch { context.fail("VACP_PROTOCOL", "VACP 返回了无效数据，请检查 API 地址") }
  }

  return {
    base,
    // Older VACP servers expose the same protocol only under its original name.
    get chatPath() { return agentConnector ? "/api/v1/agent-connector/ws" : "/api/v1/dsh-connector/ws" },
    async login(credentials) {
      const response = await request("/login", { method: "POST", body: {
        plugin: "va-harness", version: context.build ? `${context.version} B${context.build}` : context.version, ...credentials,
      } })
      if (!/^vacp_va_account_[\w-]{43}$/.test(response?.accountToken) || !alive(response.expiresAt)
        || !uuid.test(response.user?.id) || !validText(response.user.email)) {
        context.fail("VACP_PROTOCOL", "无效的 VACP 账号响应")
      }
      const { accountToken, expiresAt, user: { id, email } } = response
      return { v: 1, server, fingerprint, accountToken, expiresAt, user: { id, email }, sessions: {} }
    },
    async spaces(grant) {
      const spaces = await request("/workspaces", { token: grant.accountToken })
      if (!Array.isArray(spaces) || spaces.some(s => !uuid.test(s?.id) || !validText(s.name) ||
        !Array.isArray(s.models) || s.models.some(m => !validText(m)))) {
        context.fail("VACP_PROTOCOL", "VACP 模型目录格式无效")
      }
      return spaces
    },
    async directory(grant) {
      const spaces = await this.spaces(grant)
      const entries = []
      for (const space of spaces) {
        for (const alias of space.models) {
          const limits = Object.hasOwn(space.modelLimits ?? {}, alias) ? space.modelLimits[alias] : {}
          const key = space.id + "/" + encodeURIComponent(alias)
          entries.push({
            spaceId: space.id, space: space.name, alias, ref: "vacp://" + key,
            isDefault: space.defaultModel === alias, selected: context.defaultModel === key,
            contextWindow: limits?.contextWindow ?? 32768, maxOutputTokens: limits?.maxOutputTokens ?? 4096,
            supportsImage: limits?.supportsImage === true,
            reasoningEfforts: ["off","minimal","low","medium","high","xhigh","max"].filter(level =>
              Array.isArray(limits?.reasoningEfforts) && limits.reasoningEfforts.includes(level)),
          })
        }
      }
      return entries
    },
    async resolve(grant, item) {
      const space = item.spaceId
      // Issuing another session would revoke the existing one. Reuse it across CLI processes.
      let session = grant.sessions[space]
      if (!session || !alive(session.expiresAt)) {
        const result = await request("/workspaces/" + space + "/session", { method: "POST", token: grant.accountToken })
        if (!result || result.workspaceId !== space || result.plugin !== "va-harness"
          || !/^vacp_plugin_[\w-]{43}$/.test(result.accessToken) || !alive(result.expiresAt)) {
          context.fail("VACP_PROTOCOL", "VACP 空间令牌与所选空间不符")
        }
        session = { accessToken: result.accessToken, expiresAt: result.expiresAt }
        grant.sessions[space] = session
        context.setSecret(grant)
      }
      const list = await request("/v1/models", { gateway: true, token: session.accessToken })
      if (!Array.isArray(list?.data) || !list.data.some(model => model?.id === item.alias)) {
        context.fail("VACP_MODEL_MISSING", "此网关已无法提供所选模型，请用 vah vacp models 刷新")
      }
      return {
        model: item.alias, baseUrl: base + "/v1", apiKey: session.accessToken,
        scope: JSON.stringify([server, grant.user.id, space]),
        contextWindow: item.contextWindow, maxOutputTokens: item.maxOutputTokens, supportsImage: item.supportsImage,
        reasoningEfforts: item.reasoningEfforts,
      }
    },
    async logout(grant) {
      await request("/session", { method: "DELETE", token: grant.accountToken, logout: true })
    },
  }
}
