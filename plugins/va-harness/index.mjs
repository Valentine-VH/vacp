import { hostname } from "node:os"
import { createHash, randomBytes } from "node:crypto"
import { parseArgs } from "node:util"
import { account, client, loginService } from "./client.mjs"
import { chat } from "./chat.mjs"

const help = `VACP · Vector Agent Harness (VAH) 模型插件
  vah vacp source
  vah vacp login [--server URL] [--email EMAIL | --web] [--fingerprint SHA256] [--device NAME]
  vah vacp status
  vah vacp models
  vah vacp use MODEL [--space NAME_OR_ID]
  vah vacp logout [--local]

  省略 --server 使用下载包的默认源。可输入其他 VACP 根地址，切换源前先退出旧账号。
  未指定邮箱时，通过浏览器授权。密码或一次性授权码在终端中隐藏输入。
  只在使用管道时加 --password-stdin 或 --code-stdin。
  选择模型后直接使用 vah run。也可传入 --model vacp://空间ID/模型别名。`

function options(context, args, strings, flags) {
  try {
    const spec = Object.fromEntries([...strings.map(k => [k, { type: "string" }]),
      ...flags.map(k => [k, { type: "boolean" }])])
    return parseArgs({ args, options: spec, strict: true, allowPositionals: true })
  } catch { context.fail("ARGUMENT", "无法解析参数。使用 vah vacp --help 查看用法，密码不能放在命令行中") }
}

function chooseDefault(items) {
  if (items.length === 1) return items[0]
  if (new Set(items.map(i => i.spaceId)).size === 1) return items.find(i => i.isDefault)
}

async function login(context, args) {
  const { positionals, values: o } = options(context, args, ["server", "email", "device", "fingerprint"],
    ["web", "password-stdin", "code-stdin"])
  if (positionals.length || (o.email && (o.web || o["code-stdin"])) || (!o.email && o["password-stdin"])) {
    context.fail("ARGUMENT", "使用 --email 进行密码登录，或用 --web 生成网页授权请求")
  }
  if (context.getSecret()) context.fail("VACP_ALREADY_LOGGED_IN", "已有本机账号，请先用 vah vacp logout 退出")
  const origin = loginService(context, o.server, o.fingerprint)
  const device = o.device?.trim() ?? ("Vector Agent Harness · " + hostname()).slice(0, 80)
  if (!device || device.length > 80 || /[\x00-\x1f]/.test(device)) context.fail("ARGUMENT", "设备名须为 1 到 80 个字符")
  let credentials
  if (o.email) {
    context.notice("登录服务源  " + origin.server)
    credentials = { email: o.email, password: await context.readSecret("VACP 密码", o["password-stdin"]) }
  } else {
    const verifier = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(verifier).digest("hex")
    const request = "va-harness:" + challenge
    const url = new URL(origin.server)
    url.hash = "authorize?" + new URLSearchParams({ request })
    context.notice("在浏览器打开 " + url.href + "\n核对识别码 " + challenge.slice(0, 8).toUpperCase() +
      "，授权后将一次性授权码粘贴回此处。\n也可在 VACP 客户端授权页粘贴 " + request)
    const code = (await context.readSecret("一次性授权码", o["code-stdin"])).replace(/[\s-]/g, "").toUpperCase()
    if (!/^[A-F0-9]{20}$/.test(code)) context.fail("VACP_CODE_INVALID", "请输入网页生成的五组授权码")
    credentials = { code, verifier }
  }
  const api = await client(context, origin)
  const grant = await api.login({ ...credentials, device })
  let items
  try {
    items = await api.directory(grant)
    context.setSecret(grant)
  } catch (error) {
    await api.logout(grant).catch(() => {})
    throw error
  }
  const selected = chooseDefault(items)
  if (selected) context.useModel(selected.ref.slice("vacp://".length))
  const tip = selected ? `默认模型 ${selected.space} / ${selected.alias}，可以直接使用 vah run`
    : items.length ? "运行 vah vacp models，再用 vah vacp use MODEL --space SPACE 选择默认模型"
      : "暂无授权模型，请在 VACP 中确认空间成员权限和模型启用状态"
  return {
    data: { email: grant.user.email, server: grant.server, expiresAt: grant.expiresAt,
      modelCount: items.length, selected: selected?.ref ?? null },
    text: `已登录 ${grant.user.email} · ${grant.server} · ${items.length} 个可用模型\n${tip}`,
  }
}

async function directory(context, saved) {
  const grant = account(context, false, saved)
  const api = await client(context, grant)
  return { grant, api, items: await api.directory(grant) }
}

async function models(context) {
  const { items } = await directory(context)
  return { data: items, text: items.map(m =>
    `${m.selected ? "*" : " "} ${m.space} / ${m.alias}   上下文 ${m.contextWindow} · 输出 ${m.maxOutputTokens}\n  ${m.ref}`
  ).join("\n") || "账号下暂无已授权的模型" }
}

async function command(args, context) {
  const [action, ...rest] = args
  if (!action || ["-h", "--help", "help"].includes(action)) return { data: { help }, text: help }
  if (action === "source" && !rest.length) {
    const server = context.deployment?.origin ?? null
    return { data: { server }, text: server ? "下载默认源  " + server : "未预置默认源，登录时请用 --server 指定服务根地址" }
  }
  if (action === "login") return login(context, rest)
  if (action === "logout" && (!rest.length || rest.length === 1 && rest[0] === "--local")) {
    const local = !!rest.length
    if (!local) {
      const grant = account(context, true)
      const api = await client(context, grant)
      await api.logout(grant)
    }
    context.useModel(undefined)
    context.clearSecret()
    return { data: { loggedIn: false, localOnly: local }, text: local
      ? "已清除本机登录，远端会话可能仍然有效，可在 VACP 设备页撤销" : "已退出 VACP，已清除账号和空间令牌" }
  }
  if (action === "models" && !rest.length) return models(context)
  if (action === "status" && !rest.length) {
    const saved = context.getSecret()
    if (!saved) return { data: { loggedIn: false }, text: "未登录 VACP" }
    const { grant, items } = await directory(context, saved)
    const selected = items.find(m => m.selected)
    return { data: { loggedIn: true, email: grant.user.email, server: grant.server, expiresAt: grant.expiresAt,
      modelCount: items.length, selected: selected?.ref ?? null }, text:
      `${grant.user.email} · ${grant.server} · 有效至 ${grant.expiresAt}\n${selected?.ref ?? "尚未选择可用模型"}` }
  }
  if (action === "use") {
    const { positionals, values } = options(context, rest, ["space"], [])
    const [model] = positionals
    if (positionals.length !== 1 || !model) context.fail("ARGUMENT", "使用 vah vacp use MODEL [--space NAME_OR_ID]")
    const { items } = await directory(context)
    const matches = items.filter(m => (m.alias === model || m.ref === model) &&
      (values.space === undefined || [m.spaceId, m.space].includes(values.space)))
    if (matches.length > 1) context.fail("VACP_AMBIGUOUS", "模型别名对应多个空间，请用 --space 指定空间 ID")
    if (!matches.length) context.fail("VACP_MODEL_MISSING", "无此可用模型，请用 vah vacp models 查看")
    const item = matches[0]
    context.useModel(item.ref.slice("vacp://".length))
    return { data: { selected: item.ref }, text: `已选择 ${item.space} / ${item.alias}，下次 vah run 生效` }
  }
  context.fail("ARGUMENT", "未知 VACP 命令或多余参数，请使用 vah vacp --help")
}

async function resolveModel(key, context) {
  const { grant, api, items } = await directory(context)
  const item = items.find(m => m.ref === "vacp://" + key)
  if (!item) context.fail("VACP_MODEL_MISSING", "模型已停用、空间被撤销或账号不匹配，请运行 vah vacp models")
  return api.resolve(grant, item)
}

export default { command, models, resolveModel, chat }
