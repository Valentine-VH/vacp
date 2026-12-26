# VACP 配置与联调手册

本手册记录系统管理、模型网关、插件认证与资源接口，以及技能扫描和 AgentTeams 的联调步骤。本地安装见 [项目 README](../README.md#快速启动)。

## 控制台导航

桌面网页和 DSH 内嵌控制台都可以点击侧栏的放大镜，或在输入框外按 `Ctrl+K` 查找功能。支持按用途搜索，例如输入「验收」「配对」或「白名单」。用方向键选中结果，回车打开，按 `Esc` 关闭。侧栏可以收起为图标，网页和 DSH 各自记住展开状态。

| 分组 | 常用操作 |
| --- | --- |
| 协作 | 在 Chat 处理会话，在 Team 分派任务，在「项目」处理待办、验收交付和整理个人项目。 |
| 空间与资源 | 在「当前空间」管理成员与基本信息，超管可在「空间项目」页签维护空间项目。Skill、MCP 和模型网关各有独立入口。 |
| 设备与接入 | 在「Agent 设备」查看登录设备、配置 Team 执行和 DSH 默认资源。在「插件中心」或「移动 App」获取安装包和配对信息。 |
| 平台管理 | 超管可在「功能目录」按名称、分组或权限查找入口。在「全局设置」调整注册与接入、团队与附件规则。 |

手机网页底栏固定显示 Chat、Team、项目、Agent 和更多。点「更多」进入当前账号可见的资源和管理页面。原生 App 保留移动工作台和服务连接设置。切换窗口宽度或重新打开服务时，会优先选中该账号上次使用且仍有权限的工作空间。

进入「客户端授权」后，随时可点「返回 Agent 设备」。DSH 内嵌控制台重载时只恢复常规功能页，授权页和初始化页不会成为下次启动入口。

### VACP-Console 免登录

先运行根目录的 `pnpm build`，同步发布服务端、Web 和 DSH 插件构建 41 或以上。单独打包时先构建 Web 再构建服务端，保留 `apps/server/dist/console-web`。配置加密入口和服务证书，确认插件已校验指纹。DSH 桌面版在「VACP → 本机配置」开启 VACP-Console，升级前已登录的用户需在插件退出再登录一次。授权码方式请使用新版网页确认授权。

插件宿主通过加密隧道换取当前账号的独立 Web 会话，最多有效 8 小时。内嵌浏览器只接收一次性启动请求头和本机临时 Cookie。关闭面板会关闭本机转发，重新进入会替换旧控制台会话。控制台内退出仅结束这次 Web 会话，重新加载可再次进入。插件退出、账号授权失效或密码变更后，服务端会撤销关联会话。普通浏览器的登录独立管理。

## 系统管理

本地开发默认由空数据库中首个注册账户成为超管，后续账号默认为普通用户。已有且只有一个账户的数据库升级时，该账户会成为超管。超管可在「平台管理」中查看功能目录，管理工作空间、用户、角色、全局设置和配对证书。系统必须保留至少一位超管。工作空间业务接口另行校验成员角色。

### 注册邮箱域白名单

超管可在「平台管理 → 全局设置 → 注册与接入 → 注册邮箱域白名单」开启限制。默认关闭，首次开启时使用预设的常用邮箱域。可在开启前编辑白名单，输入域名后回车添加，支持批量粘贴、移除和恢复常用邮箱域。保存后生效，关闭开关保留自定义名单。

多个窗口同时编辑时，后保存的窗口会提示版本冲突。编辑器会读取最新名单，在草稿中合并本次增删，请核对后再次保存。开关冲突时先显示最新状态。通过接口维护时，向 `/api/v1/system/settings/registration-domains` 发送 PUT 请求需带上 GET 返回的 `revision`。收到 HTTP 409 后重新读取并核对，避免覆盖其他管理员的修改。

注册时按完整域名匹配，忽略大小写。允许 `example.com` 不会同时允许 `team.example.com`，所有子域名需单独添加。限制不影响首次超管初始化和已有账号登录。该功能只检查注册时填写的邮箱域名，无法证明注册者持有该邮箱。

### 首次创建生产超管

在 `NODE_ENV=production` 或已设置 `VACP_BOOTSTRAP_TOKEN_SHA256` 的实例上，首位超管需要一次性注册链接。在管理员的本地终端运行以下命令，生成一对匹配的配置值和链接片段。

```sh
node --input-type=module -e "
import { randomBytes, createHash } from 'node:crypto'
const token = randomBytes(32).toString('base64url')
console.log('VACP_BOOTSTRAP_TOKEN_SHA256=' + createHash('sha256').update(token).digest('hex'))
console.log('#setup=' + token)
"
```

1. 将第一行摘要加入 API 环境并启动服务。已运行的 API 需要重新加载环境。
2. 将第二行片段附在控制台地址后，例如 `https://vacp.example.org/#setup=<令牌>`。由预定的超管打开链接，填写邮箱和密码，点击「创建超管」。
3. 创建成功后，后续账号走普通注册入口。超管登录时可按提示创建 DSH 配对证书。

## 模型网关

工作空间所有者或管理员可在 Web 或 DSH 的「模型网关 → 平台 Key」保存名称、平台 Base URL 和 API Key。保存后自动请求平台的 `GET /models`，也可以从「模型」中选用已保存的 Key。勾选模型并设置别名，每次最多添加 50 个。不提供模型列表的平台可手动输入模型 ID。

同一工作空间的多个模型可以绑定同一个平台 Key。修改它会影响所有绑定模型。要单独切换某个模型，请在 Web「模型 → 编辑模型」更换平台 Key。仍有模型绑定的 Key 不能删除。升级时每个旧模型的连接会保留为独立的平台 Key，名称沿用原模型别名。同地址下的不同凭据不会自动合并。

「网关 Key」仅供查看。工作空间管理员和平台超管均无法手动签发、修改用例或撤销网关 Key。旧版管理接口会返回 403。已签发的 Key 仍受原有模型绑定和限流规则约束。插件继续自动管理会话凭据，DSH 无需手动配置网关 Key。

已有外部客户端的 Base URL 使用控制台域名加 `/v1`，模型名填网关别名。网关支持 `GET /v1/models` 和 `POST /v1/chat/completions`，可转发 SSE。停用模型后，所有绑定该模型的 Key 从新请求起停止访问。部署反向代理时将 `/v1` 转发到 Server 并禁用 SSE 缓冲。

公网 HTTP / HTTPS 上游可直接添加。部署者可通过 `VACP_GATEWAY_ALLOWED_ORIGINS` 配置逗号分隔的精确 Origin，以接入内网服务或使用服务器配置的出站代理。Base URL 支持查询参数和 URL Basic 认证，使用 Basic 时 Bearer Key 留空。查询参数和上游凭据以 AES-256-GCM 加密，开发密钥保存在被 Git 忽略的 `.gateway-key`，生产设置 `VACP_GATEWAY_ENCRYPTION_KEY`（32 随机字节的 64 位十六进制）。数据库仅保存网关 Key 的哈希和前缀等信息。周期和总 Token 额度留待后续实现。

开发时可通过 `VACP_SERVER_PORT` 指定 API 监听端口，Web 的 `VACP_DEV_API_PORT` 指向对应端口。默认均为 `3320`。

## 插件市场

侧栏「插件中心 → VACP 发布」提供 DeepSeek Harness 和 OpenCode 的版本包、SHA-256 和安装指南。客户端通过工作空间权限访问同一目录。DSH 内的「VACP → 插件仓库」支持校验后下载，OpenCode 安装包内的 `cli.js` 支持终端登录、列出版本和校验下载。发布目录和接口见 [Agent 插件发布说明](../plugins/releases/README.md)。

工作空间成员可从「设备与接入 → Vector Agent Harness」下载 VAH Windows x64 便携包或单独下载 VACP 插件。桌面 ZIP 与 `vah-desktop.json` 放在同一个插件发布目录。轮换服务证书或更新插件后，如果新插件的摘要与桌面清单不符，网页会暂停提供旧版 ZIP。请按 [VAH 桌面发布说明](../plugins/releases/README.md#vah-桌面版下载) 重新打包并核对摘要。

工作空间成员从侧栏的「移动 App」下载 VACP Android 安装包。APK 与插件使用同一发布目录，更新安装包后刷新页面即可。文件命名见 [Android 发布说明](../apps/mobile-android/README.md#在控制台提供-apk-下载)。

「插件中心 → GitHub 来源」支持按仓库名搜索（例如 `DSH-*`）或按客户端发现热门插件。工作空间所有者和管理员可从搜索结果添加条目，也可以直接提交公开仓库地址。成员可查看仓库和 Releases，按作者说明安装。服务端需要访问 `api.github.com`，可选环境变量 `VACP_GITHUB_TOKEN` 用于提高 API 频率限制。

## Agent 插件账号登录

[Vector Agent Harness 模型插件](../plugins/va-harness/README.md)使用独立的 `va-harness` 客户端标识。服务端首次运行迁移时扩展账号、空间会话和网页授权码的客户端约束。新客户端的账号令牌仅允许列出空间模型、换取空间令牌和退出。该空间令牌仅用于 `/v1/models` 和 `/v1/chat/completions`。下文提到的控制台、Skill、MCP、Chat 与旧连接码不属于此插件的授权范围。

### DSH 本地 Skill 与 MCP

工作空间管理员在 **Agent 设备 → DSH 默认资源** 选择已审核并安装的 Skill 版本及已启用的 MCP。用户登录 DSH 插件后，在 **VACP → 技能仓库 / MCP 仓库** 选择工作空间和 DSH 工作区。每个 DSH 工作区可绑定一个 VACP 工作空间。停用或切换会卸载旧的 VACP MCP，Skill 正文在实际调用时获取并校验摘要。当前 Skill 接入使用仓库中审核通过的 Markdown 正文。

命令行可运行安装包中的 `vacp-dsh`，也可直接在解压目录中运行 `node resources-cli.js`。设置 `VACP_URL` 及 `VACP_FINGERPRINT`，从本实例下载的预配包可使用其内置指纹。为脚本注入现有 DSH 工作空间令牌 `VACP_DSH_WORKSPACE_TOKEN`，或设置 `VACP_DSH_EMAIL` 并通过标准输入提供密码。密码方式使用一次性进程会话，执行完成后撤销。命令只使用指定工作空间的默认资源：

```sh
vacp-dsh <workspace-id> resources
vacp-dsh <workspace-id> skill <skill-release-id>
vacp-dsh <workspace-id> skill-run <skill-release-id> "按这个 Skill 完成我的任务"
vacp-dsh <workspace-id> mcp-list <mcp-id>
vacp-dsh <workspace-id> mcp-call <mcp-id> <tool-name> '{"query":"example"}'
```

在 DSH 的 **VACP → 技能仓库 / MCP 仓库** 选择工作空间和 DSH 工作区，点击「在 DSH 启用」。每个 DSH 工作区可单独设置，空集合也可以保存。终端通过 `VACP_DSH_PROFILE_DIR` 指向保存绑定的 Profile 目录，并设置 `VACP_URL` 和 `VACP_DSH_EMAIL`。

```sh
vacp-dsh --dsh-workspace <DSH工作区ID> skill search github
vacp-dsh --dsh-workspace <DSH工作区ID> skill list --page 2 --size 5
vacp-dsh --dsh-workspace <DSH工作区ID> skill use <Skill版本ID> "检查项目说明"
vacp-dsh --dsh-workspace <DSH工作区ID> mcp use <MCP服务ID>
vacp-dsh --dsh-workspace <DSH工作区ID> mcp use <MCP服务ID> <工具名> '{"query":"example"}'
```

会话内可直接输入 `/vacp skill search github` 等命令。工作区取自当前会话。显式 `use` 对本次调用生效，有认证的 MCP 由 VACP 代理并代填上游凭据。
`skill` 读取审核正文。`skill-run` 将任务与已校验的正文交给本机 `dsh --profile headless`，执行使用该 Profile 的模型和权限。

### DSH 加密直连

DSH 从安装包读取发布实例的地址和证书 SHA-256 指纹。首次登录时，协议、主机和有效端口都相同才使用预置指纹。即使把下载到的 `.tgz` 复制到另一台电脑安装，默认服务仍是原发布实例。连接其他地址时，在目标实例的「插件中心 → VACP 发布 → DeepSeek Harness」复制服务证书指纹，粘贴到 DSH 登录表单。账号密码和授权码两种登录都经过这项校验。

**首次部署。** 在仓库根目录的 `.env` 填入用户能访问的下载地址，例如 `VACP_PUBLIC_ORIGIN=http://vacp.example.org:5777`。提供 HTTPS 的站点可填写 `https://vacp.example.org`。API 运行环境需包含项目的 `plugins/dsh` 和 `plugins/va-harness` 插件目录（含各自的 `LICENSE`）、npm 和支持 `req -addext` 的 OpenSSL。可通过 `VACP_OPENSSL_BIN` 指定 OpenSSL 的绝对路径。

```sh
pnpm --filter @vacp/server build
pnpm --filter @vacp/server start
```

超管登录或恢复 Web 会话时，系统检查配对证书的有效期、可读性和公私钥匹配情况。缺少证书、证书过期、尚未生效或配置无效时，控制台可以继续使用，DSH 加密入口和插件安装暂停。打开「平台管理 → 证书管理」，选择「创建证书」或「更换证书」。可以在服务端生成一年有效的证书，也可使用 `VACP_DSH_TLS_CERT` 和 `VACP_DSH_TLS_KEY` 指向的 PEM。部署预设的公开地址会显示在表单中，未预设时由超管确认地址。

预览显示候选指纹和有效期，十分钟内由同一位超管确认。API 先验证证书并准备插件包，再切换生效版本。打包失败可重试，并发操作以先成功的确认为准。确认生效后，加密入口、网页公钥、DSH 和 VAH 下载包使用同一张证书。VAH 在 `/login` 中显示预置的公开地址，用户可按 Enter 接受或输入其他实例的根地址。切换源时需重新登录并核对目标实例的配对信息。已有部署提供的有效证书可继续使用，部署脚本可调用 `pnpm deploy:pairing` 重新打包。没有可用证书时，脚本提示超管在网页处理。

**容器和代理。** API 用户需要对整个 `VACP_DEPLOY_DIR` 有读写权限。请将此目录持久化并备份，限制目录和备份的访问权限。系统将生效版本记录在 `active.json`，证书、私钥和匹配的插件包保存在 `generations/<版本标识>/`。已有的外部 PEM 仍可只读挂载。容器根文件系统为只读时，将 `npm_config_cache` 指向 API 用户可写的临时目录，例如挂载为 tmpfs 的 `/tmp/vacp-npm-cache`。多 API 实例需要共用 PostgreSQL、同一个配对卷和相同的公开地址。示例路径相对于 Compose 文件。

```yaml
environment:
  VACP_PUBLIC_ORIGIN: ${VACP_PUBLIC_ORIGIN}
  VACP_DEPLOY_DIR: /var/lib/vacp/pairing
  VACP_AGENT_PLUGIN_DIR: /var/lib/vacp/releases
volumes:
  - ./.vacp-deploy:/var/lib/vacp/pairing
  - ./plugins/releases:/var/lib/vacp/releases:ro
```

反向代理需转发 `/api/v1/dsh-connector/secure` 的 WebSocket Upgrade。DSH 在 WS 或 WSS 内协商 TLS 1.3，校验 VACP 服务证书及有效期后才发送账号和模型请求。使用 WSS 时，外层代理的 HTTPS 证书还需受客户端信任。可通过 `VACP_DSH_TLS_FORWARD_PORT` 选择本机转发端口。若控制台从单独的管理地址访问，按现有方式配置 `WEB_ORIGIN`，安装指南仍使用 `VACP_PUBLIC_ORIGIN` 签发下载地址。

**核对与轮换。** 在「插件中心 → VACP 发布」复制 DSH 配对配置或生效证书的 SHA-256 指纹。超管可在「平台管理 → 证书管理」下载 PEM 公钥证书。公网 HTTP 首次分发时，通过独立可信渠道核对安装包摘要和证书指纹。正常换证时可让旧证书签署新指纹，已支持此功能的 DSH 插件会验证服务地址、签名和实际握手后保存新指纹。签名有效期最多 30 天，且以旧证书到期时间为上限。怀疑旧密钥泄露时取消勾选自动迁移，并通过可信渠道分发新指纹。旧版插件可从账号页手动更新指纹。共用隧道证书的 Android 用户从「移动 App」复制新的配对配置。

本模式保护 DSH 插件与 VACP 之间的跨主机通信。浏览器到 VACP、VACP 到模型或 MCP 上游，以及 Team 在数据库中的存储，各自使用独立的安全配置。

用户在插件中填写 VACP 服务地址并用现有邮箱和密码登录。Owner / Admin 在「模型网关」「Skill 技能」「MCP 服务」维护各自资源。「Agent 设备 → 登录设备」在插件登录后即显示有权访问当前工作空间的设备。工作空间管理员可查看成员的设备，普通成员可查看自己的设备。撤销作用于当前工作空间。只读成员的工作空间不会进入插件模型目录。

以下路径以 `/api/v1/agent-plugin-auth` 为前缀。先调用 `POST /account/login`，提交 `email`、`password`、`plugin`、`device`、`version`。以返回的 `accountToken` 作为 Bearer 获取 `GET /account/workspaces`，并调用 `POST /account/workspaces/:id/session` 取得空间级 `accessToken`。资源请求使用空间级 Bearer，退出登录调用 `DELETE /account/session` 并清除本地凭据。

- `GET /config` 返回当前空间启用的模型、仍审核通过的已安装 Skill、启用的 MCP。返回值不含上游认证密钥。
- `GET /account/workspaces/:id/resources` 使用账号令牌读取指定空间的资源目录。Skill 包含该空间自己已审核发布的版本，以及该空间已安装且仍通过审核的版本。MCP 目录只显示已启用服务的名称和认证方式。
- DSH 和 Vector Agent Harness 用空间会话令牌直接访问 `/v1/models` 和 `/v1/chat/completions`，同一用户在同一工作空间内每分钟最多请求 60 次，跨模型和设备共享。网关在请求时校验成员、设备会话和模型启用状态。旧客户端仍可用 `POST /model-key` 签发绑定单模型的 Key。
- Skill 的 `path` 返回版本内容及其 `digest`。空间会话凭据不能读取其他空间的 Skill。
- 无认证 MCP 使用 `endpoint` 直连。带认证的 MCP 使用 `path` 和插件登录 Bearer，通过 VACP 转发 Streamable HTTP，服务端代填认证 Key。部署者设置 `VACP_MCP_ALLOWED_ORIGINS` 为逗号分隔的精确可信来源。未允许的来源返回 `requires_proxy` 状态，开发环境可显式允许回环 HTTP。

DSH 试验版可从 Desktop 工作台左侧「VACP」或「设置 → VACP 账号」登录、同步模型，并按工作空间浏览「Skill 仓库」和「MCP 仓库」。在普通会话的原生模型选择器中，从「VACP · 工作空间名」分组选择模型。每个有模型的工作空间注册一个 Provider，按工作空间 ID 区分。账号令牌由 DSH Host 的凭据服务保存，模型调用所用的空间会话令牌留在 Host 内存里。首版按文本 Chat Completions 接入。资源仓库目前用于只读浏览，Skill 与 MCP 的宿主注册仍待实现。旧版连接码接口继续服务已有客户端。

宿主的独立开发环境、并行运行与清理步骤见 [插件联调与隔离测试](plugin-development-sandbox.md)。

「登录设备」显示客户端上报的主机名和可复制的实例识别号。DSH 使用独立的运行实例标识，同一账号在多个沙箱或同一主机的多份进程可以分别出现在 Chat 客户端列表。实例号在进程内及重连时保持一致，重启进程会生成新号。旧插件仍可使用，设备名等上报后显示。

## MCP 服务

在工作空间的「MCP 服务」登记 Streamable HTTP 地址。Owner / Admin 可以增删、启停、选择无认证或保存 Bearer Token / API Key Header。接口只返回密钥配置状态。编辑时留空保留原密钥，变更地址或认证字段需要重新填写。切换到无认证会清除密钥。

服务端用 AES-256-GCM 加密密钥，再写入 PostgreSQL。开发默认在项目根目录生成被 Git 忽略的 `.mcp-key`，生产通过密钥存储配置 `VACP_MCP_ENCRYPTION_KEY`（32 随机字节的 64 位十六进制）。使用既有密钥恢复备份，避免直接替换该密钥。当前提供服务目录与认证配置。连接测试、工具发现、OAuth 授权与 Agent 绑定是后续能力。

## 技能仓库与市场

自有技能从「技能仓库」提交固定版本，在「版本审核」查看 Cisco Skill Scanner 的异步结果。只有扫描完成且未阻断的版本可以批准。默认由另一位 Owner/Admin 查看内容、SHA-256 和脱敏扫描结果，再填写理由批准或驳回。撤销后市场隐藏该版本，已有安装记录标记为已撤销。此前未扫描的已发布版本进入复审。开发环境可显式设置 `VACP_ALLOW_SKILL_SELF_REVIEW=1` 用于单账号演示。

Docker Compose 包含断网的 `skill-scanner` 容器，首次启动需构建镜像。Server 与容器通过项目下被 Git 忽略的 `.skill-scanner-exchange` 交换文件，扫描状态写入 PostgreSQL。扫描容器不可用时，管理员可在审核页重试暂时失败的任务。无效元数据需修正后提交新版本。

「技能市场」默认浏览 SkillHub，也可切换 ClawHub。Owner / Admin 可选择「导入到仓库」，先预览固定上游版本的 `SKILL.md`，再确认保存。「技能仓库 → 上传 ZIP」也可预览并导入，接受不超过 512 KiB、根目录或一级子目录仅有一个 `SKILL.md` 的 ZIP。两种导入只保留文档，其余文件会在预览中明确列为未导入。

导入后在技能仓库提交版本。通过 Cisco 扫描和管理员审核后，点击「查看可安装版本」，打开详情并安装到当前工作空间。导入技能只在本空间可见。

从顶部选择工作空间，再进入「Skill 技能」。Owner 和 Admin 可以在「技能仓库」编辑自有技能的名称、描述和 `SKILL.md`，并发布只读版本。发布后进入「技能市场」查看版本详情。其他工作空间也可以搜索、预览并选择安装。安装和卸载只调整当前空间的技能清单，内容可在「已安装」中查看。草稿留在原工作空间。

## 愿景 PoC

完整演示、阶段顺序和验收条件见 [愿景 PoC 实施计划](spec/vision-poc-plan.md)。

## Web 通用聊天组件

`apps/web/src/components/chat` 导出 `ChatPanel`、`ChatTranscript` 和 `ChatComposer`。完整工作台可用 `ChatPanel`，已有页面也可分别复用消息列表和输入框。页面负责会话权限、流式连接、发送和存储，并通过消息状态与回调驱动组件。

通过消息字段启用执行步骤、运行摘要、来源、文件和操作按钮，通过输入配置启用提示词、输入建议、附件、语音或停止生成。在 **Chat** 先选 Agent 客户端，再从左侧打开该客户端的已授权会话。

在 Web、内嵌控制台和 App 的「会话」中，可组合搜索别名、主机、成员、标签、实例 ID 或 DSH 工作区。例如输入 `Laptop bot` 查找主机和工作区同时匹配的 Agent。勾选 **仅可用** 只看已连接并共享工作区的 Agent。星标按服务、账号、工作空间和「我的 / 空间」分别记在本地。默认顺序优先显示本机和可用的收藏，也可按名称或加入日期排序。

DSH 内嵌控制台用 **本机** 标出当前实例。同一实例有多条可用登录时，按登录短号和共享工作区区分。**控制台登录** 指打开内嵌控制台的登录，**已选** 指当前会话使用的登录。点会话标题下的 Agent 名称可查看详情并复制完整实例 ID。**Chat 离线** 表示会话通道未连接，即使设备刚访问过控制台也可能显示此状态。

桌面端点击左上方 Agent 名称切换。在搜索框用方向键定位并按回车选择，只有一个结果时可直接按回车。预览另一范围后取消，原会话和草稿保持不变。移动端默认列出两条最近会话，点「查看更多」展开，搜索或筛选时直接显示匹配的 Agent。

使用 DSH 插件 `0.4.8` 或支持附件的后续版本时，可以发送文件到原会话。超管可在 **平台管理 → 全局设置 → 团队与附件** 管理附件中转，默认开启，每条最多 3 个、合计不超过 256 KiB，同时最多中转 4 条带附件的消息。

## AgentTeams 会话

选择工作空间后进入「AgentTeams」，创建群聊并选择空间成员和 Mock Agent，或和其中一位成员或 Agent 发起私聊。群聊可发送普通消息，或指定群内的一个 Agent 回复；与 Agent 私聊时自动选择该 Agent。Agent 在线依赖下文的 Mock Connector。只有该空间的会话参与者可以读取消息。普通空间角色规则仍适用，Viewer 只读。

## AgentTeams 开发联调

AgentTeams 的模拟回复仍通过 Mock Connector 执行。联调时，工作空间管理员可调用 `POST /api/v1/workspaces/:id/mock-nodes` 注册节点，请求体包含 `name`。在独立 PowerShell 终端使用返回的节点凭据：

```powershell
$env:VACP_NODE_TOKEN = Read-Host '节点凭据' -MaskInput
try { node connectors/mock/worker.mjs } finally { Remove-Item Env:VACP_NODE_TOKEN }
```

节点在线后，在 AgentTeams 中向它发送消息即可验证任务投递和回显。节点用 HTTP 轮询领取任务，超出租约可再次领取。DSH 续聊采用独立的 WebSocket 连接。

### 移动端连接与在线设备

APK 通过当前服务的加密连接每 20 秒确认一次健康状态。已登录时心跳校验移动端会话。Web 控制台「App → 已连接的 App」每 15 秒刷新，显示最近 65 秒有身份验证心跳且授权仍有效的设备。列表以设备登录会话区分实例，普通账号仅能读取本人，平台超管可读取全部。旧版 APK 没有持续心跳，仅登录记录无法证明设备仍然在线。

Android 遇到短时网络错误会先静默探测。已验证的连接在探测失败后保留当前工作台，并显示重连提示，连续三次重连失败后暂停，点击「重新连接」重新开始。断线恢复重新订阅会话快照，不重发消息或其他写入操作。APK 连续处于后台或熄屏 10 分钟后关闭网络连接；若系统冻结进程，则在恢复执行时核对实际经过的时间。回到前台后重新验证连接，证书校验失败需要先核对服务配置。

### Team 附件缓存

新上传的 Team 附件写入 PostgreSQL 独立缓存表，沿用房间下载权限。默认有效期 72 小时，可用 `VACP_TEAM_FILE_CACHE_HOURS` 配置。每个工作空间独立计量，新空间默认额度由 `VACP_TEAM_FILE_CACHE_MIB` 指定，默认 256 MiB，每个文件至少按 4 KiB 计费。超管可在「平台管理 → 文件缓存」查看各工作空间的用量、文件数并单独调整额度及新附件有效期。降低额度不提前删除旧文件。这个额度计算缓存内容，数据库索引、消息元数据和 WAL 另占空间。

服务启动时及每 15 分钟清理过期内容，写入前也会回收过期项。额度不足时附件消息整笔拒绝，可以仅发送文字。附件过期后保留文件名和大小，下载返回 HTTP 410。升级前已有的附件仍按原方式读取。
