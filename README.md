# <img src="packages/mobile-ui/brand/whale.svg" width="48" alt=""> VACP

[![License MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-blue.svg)](LICENSE)

**Vector Agent Control Plane · 可自托管的 Agent 协作与资源管理平台**

在浏览器或 Android 的 Chat 中选择 Vector Agent Harness（VAH）或 DeepSeek Harness（DSH），新建或继续原会话。Team 房间支持成员与多个 Agent 协作。工作空间统一配置模型、Skill 和 MCP。Agent 在接入的宿主上执行，VACP 管理身份、授权、资源分发和消息转发。

**0.0.1** · React / Ant Design X · NestJS / PostgreSQL · Capacitor Android

[B98 更新说明](docs/releases/b98.md) · [快速启动](#快速启动) · [功能介绍](#功能介绍) · [部署配置](#部署配置) · [Android 安装与构建](apps/mobile-android/README.md)

## 源码范围

本仓库按 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE) 发布可见源码，包含 VACP 服务端、Web、Android、[DSH 插件](plugins/dsh)和 [VAH 对接插件](plugins/va-harness)。VAH 桌面端、TUI、CLI 和本地运行时在私有仓库独立维护。构建和部署 VACP 无需客户端源码或私有仓库访问权限。

## 功能介绍

### Chat 与 Team

- **DSH 内置 Web 控制台。** 在支持内置浏览器的 DSH 桌面版中打开「VACP → 本机配置 → VACP-Console」（默认关闭）。插件构建 41 起，配套服务端和 Web 更新后，在插件登录一次即可从侧栏免密进入控制台，沿用当前账号的权限。旧登录需要退出插件后重新登录一次。页面与 API 通过插件的加密连接加载。文件下载等能力受 DSH 内置浏览器限制。
- **远程续聊。** 在 Chat 中按 VAH 或 DSH 筛选设备，再选择已授权的工作区。VAH 只展示本人主动同步的会话，DSH 支持按工作区向成员共享。附件、排队、模型选择、权限审批等功能按当前连接和会话权限显示。[接入方式与能力差异](docs/spec/chat-agents.md)
- **从历史会话提炼技能。** 在 VAH 或 DSH 会话顶部点「提炼」，勾选消息或选择同一项目的多条会话，生成技能草稿、项目经验或任务总结。也可开启「发现重复经验」，查看常见任务、故障和技能更新建议。保存到「我的提炼记录」后仅本人可见，支持导出 `SKILL.md`。[范围、模型与分享](docs/spec/chat-agents.md#提炼历史会话)
- **团队协作。** 房间成员可以点名 Agent，也可按房间设置由 Leader 响应。Leader 能向同房间的 DSH 成员分派子任务并汇总结果。同一个 DSH 实例可以加入多个会话成员，各成员的 Team 上下文独立于个人 Chat。房间创建者与有权限的管理者可以改名、调整成员和 Agent 角色。[Team 多会话成员](docs/spec/team-session-membership.md) · [协作规则](docs/spec/team-collaboration.md)
- **任务协作。** 在 Team 对话中分派任务、查看执行进度和失败原因。需要并行开发时，设备所有者可使用独立 Git 工作树。
- **移动工作台。** 在服务地址后加 `/m/`，或点击桌面控制台左下角的「移动工作台」。手机浏览器和 Android APK 共用会话、团队、设备和更多页面。横屏或在平板上打开 `/m/` 也会保持移动布局。APK 另支持多服务配对、会话完成通知和版本检查。[访问与部署](docs/spec/mobile-web-and-android.md#访问移动工作台) · [Android 安装](apps/mobile-android/README.md)

### 模型、工具与宿主插件

| 功能 | 用法 |
| --- | --- |
| 模型网关 | 保存平台 URL 与 API Key，拉取并批量添加模型。多个模型可共用同一平台 Key，各自设置别名、上下文窗口、输出上限与推理等级。支持默认模型、OpenAI 兼容接口、流式请求、按网关 Key 限频及用量统计。 |
| Skill 仓库 | 从 SkillHub、ClawHub 或 ZIP 导入。Cisco Skill Scanner 异步扫描，无需人工复核的版本按策略通过，待复核版本进入审核队列。支持查看扫描结果、检测更新和撤销版本。 |
| MCP | 管理服务地址和认证凭据，按工作空间分配资源。VACP 可代填上游凭据，客户端通过代理调用。 |
| VACP 宿主插件 | DSH 支持账号密码或一次性授权码登录、按 DSH 工作区配置默认 Skill 和 MCP，也可以通过 `/vacp` 或 CLI 查询和使用资源。OpenCode 插件提供仓库查询与下载工具。[OpenCode 使用说明](plugins/opencode/README.md) |
| [Vector Agent Harness (VAH)](plugins/va-harness/README.md) | 独立的多目录编程助手，桌面、TUI 和 CLI 共用本机会话。[VACP 模型插件](plugins/va-harness/README.md)的 `/login` 支持下载默认源或自选地址、邮箱密码和网页授权码登录。选择空间和模型即可使用。 |
| ACP 规划 | 在 DSH 技能仓库启用 `acp-plan`，对 DSH 说「用 acp-plan 规划并施工」。选择模型，检测通过后决定是否终审。优先使用[配置的 ACP Agent](docs/spec/dsh-plugin.md#acp-规划)，未配置时使用本机已登录的 Codex CLI。每次最多等待 1 小时，收到完整回复、报错或断连时立即结束。需要 Node.js 20+。 |
| 插件仓库 | 提供内置插件安装包、SHA-256 校验值和安装指南，支持按工作空间管理 GitHub 插件来源。DSH 可从插件仓库检查并安装兼容的更新。 |
| VA-Workspace+ | 在同一 DSH 宿主上查看 ACP 会话、模型和用量。勾选历史会话即可加入左侧「ACP 会话」分组，点击打开原会话。[VA-Workspace+ 说明](apps/plugin/vacp-workspace-plus/README.md) |

### 工作空间与客户端治理

- **角色与设备。** 平台超管管理全局设置，工作空间管理者按授权维护本空间。Agent 页可查看设备名、实例识别号、登录和在线状态，也可撤销客户端访问。超管可以管理 Team 房间、客户端登录上限，以及各工作空间的附件缓存额度和有效期。
- **配对与传输。** 控制台签发配对配置和下载链接。DSH 与 Android 可在 HTTP 接入点通过 WebSocket 内的 TLS 1.3 建立加密通道，并验证配置中的服务器证书指纹。[部署与换证](docs/operations.md#dsh-加密直连)

跨协议 A2A 与 OpenViking 知识库接入属于后续阶段。[愿景 PoC 计划](docs/spec/vision-poc-plan.md)

## 接入 VAH

已安装 VAH 的用户可从「设备与接入 → Vector Agent Harness」下载并安装本站插件。若管理员另行提供已配对的 Windows x64 桌面包，也可直接下载并登录。详见[插件安装与对话同步](plugins/va-harness/README.md)和[可选桌面包发布流程](plugins/releases/README.md#vah-桌面版下载)。

## 快速启动

使用仓库指定的 **Node.js 26.13.1**、**pnpm 11.28.5** 和 **Docker Compose v2**。在当前终端选择 Node 版本即可。以下命令从仓库根目录运行，使用 PowerShell 7.1 或更高版本。

```powershell
$env:POSTGRES_PASSWORD = Read-Host '本地 PostgreSQL 密码' -MaskInput
$vacpDatabasePassword = [uri]::EscapeDataString($env:POSTGRES_PASSWORD)
$env:DATABASE_URL = "postgres://vacp:${vacpDatabasePassword}@127.0.0.1:55439/vacp"

pnpm install --frozen-lockfile
pnpm infra:up
pnpm dev
```

已有数据库卷时，填写创建该卷时使用的密码。`infra:up` 启动 PostgreSQL 和技能扫描容器，首次启动会构建扫描镜像。`pnpm dev` 启动开发服务。需要临时使用指定版本的 pnpm 时，可将命令开头的 `pnpm` 替换为 `npm exec --yes --package=pnpm@11.28.5 -- pnpm`。

| 本地入口 | 地址 |
| --- | --- |
| Web 控制台 | [打开控制台](http://127.0.0.1:5176) |
| 移动 Web | [打开移动工作台](http://127.0.0.1:5176/m/#chat) |
| 移动端本地演示 | [免登录体验](http://127.0.0.1:5176/mobile-demo/)，使用示例数据，仅开发模式可用 |
| API | [存活检查](http://127.0.0.1:3320/health/live) · [就绪及数据库连接](http://127.0.0.1:3320/health/ready) |

### 选择 Chat Agent

可以单独使用任一种 Agent，也可以同时接入。若使用 VAH，在客户端登录 VACP 后打开「VACP 账号 → 对话同步」，选择工作区和访问范围。若使用 DSH，请按下方步骤接入。设备上线后，在 Chat 的「全部 / VAH / DSH」中选择来源，再打开对应设备。已打开会话时可在顶部切换 Agent。

### 第一次连通 DSH

1. 在本地控制台点「创建账户」。空开发数据库的首个注册用户成为超管，后续用户默认是普通用户。登录后创建一个工作空间。
2. 从登录提示或「平台管理 → 证书管理」创建配对证书。确认客户端能访问的公开地址，预览 SHA-256 指纹和有效期，再启用。API 会发布预置此地址与指纹的 DSH 安装包。签发环境需要 npm、OpenSSL 和仓库中的 `plugins/dsh`。
3. 在「插件中心 → VACP 发布」打开 DSH 安装指南，将十分钟有效的下载链接粘贴到 DSH 的「添加插件」。启用后打开 DSH 左侧的 VACP，用账号密码或网页一次性授权码登录。连接其他 VACP 地址时，从目标实例核对并填写指纹。
4. 在 DSH 的「Chat / Team 授权」开启所需工作区。回到 VACP 的「Chat」，选择在线设备和 DSH 工作区，打开或新建会话。要用手机体验，在「移动 App」下载已发布的 APK 并导入配对配置。

## 部署配置

仓库根目录的 `.env` 可配置对外地址，例如 `VACP_PUBLIC_ORIGIN=https://vacp.example.org`。API 在缺少配对证书时仍可启动，超管登录后会收到提示。换证时，先准备好匹配的插件包再切换握手证书。固定旧指纹的 DSH 和共用证书的 Android 客户端需更新指纹。[部署示例](.env.example) · [配对、存储与换证](docs/operations.md#dsh-加密直连)

| 配置 | 作用 |
| --- | --- |
| `DATABASE_URL`、`POSTGRES_PASSWORD` | API 的数据库连接串、本地 Compose 初始化数据库所用的密码 |
| `VACP_PUBLIC_ORIGIN`、`WEB_ORIGIN` | 客户端下载和连接的公开地址，以及可单独指定的控制台来源 |
| `VITE_VACP_MOBILE_HTTPS_ORIGIN` | 可选，在构建 Web 时指定浏览器信任的 HTTPS 入口（只填来源）。HTTP 移动入口会显示跳转按钮，服务端的 `WEB_ORIGIN` 需与该 HTTPS 来源一致 |
| `VACP_SERVER_PORT`、`VACP_DEV_API_PORT` | 开发 API 监听端口与 Web 代理目标端口，默认均为 `3320` |
| `VACP_BOOTSTRAP_TOKEN_SHA256` | 生产环境或启用首次注册保护时，用于创建首位超管的令牌摘要 |
| `VACP_OPENSSL_BIN` | 可选，指定 API 用于签发配对证书的 OpenSSL 可执行文件路径 |
| `VACP_GATEWAY_ENCRYPTION_KEY`、`VACP_MCP_ENCRYPTION_KEY` | 生产环境分别用于加密上游模型与 MCP 凭据的密钥 |
| `VACP_DEPLOY_DIR`、`VACP_AGENT_PLUGIN_DIR` | 需要持久化的配对目录，以及存放 APK 和其他插件包的发布目录。默认分别为 `.vacp-deploy`、`plugins/releases`。 |

生产控制台使用 HTTPS 和 `NODE_ENV=production`。首次注册需使用一次性超管链接。反向代理需转发 `/api`、`/v1`、`/health`，并为客户端加密通道启用 WebSocket Upgrade。在仅有 HTTP 的接入点，DSH 和 Android 可在 WebSocket 内建立固定证书指纹的 TLS 1.3 通道。[生产首位超管](docs/operations.md#首次创建生产超管) · [配置与联调手册](docs/operations.md)

### 开发检查

提交前运行 `pnpm check:public` 检查暂存文件。CI 还会对当前分支的完整历史执行检查。请将 VAH 客户端、配对文件、部署凭据和本机构建包保存在仓库之外。


```powershell
pnpm typecheck
pnpm build
$env:VACP_TEST_DATABASE_URL = $env:DATABASE_URL
node --test "apps/server/test/*.test.mjs"
```

用开发或测试数据库运行最后两行。数据库角色需要能够创建临时 schema。服务端测试从 `apps/server/dist` 加载构建产物，证书用例还需要 npm 和 OpenSSL。Android 原生 APK 的组装步骤见[移动端构建说明](apps/mobile-android/README.md#构建与安装)。

## 仓库导航

| 目录 | 内容 |
| --- | --- |
| `apps/server`、`apps/web` | API 与 Web 控制台 |
| `packages/mobile-workbench`、`packages/mobile-ui` | 移动 Web 与 APK 共用的登录界面、导航、页面缓存、连接接口和外观组件 |
| `apps/web/src/mobile` | 两端共用的业务页面和会话状态，以及 Web 的入口和同源连接实现 |
| `apps/mobile-android` | Capacitor Android 工程，负责原生能力和 APK 构建 |
| `apps/plugin/vacp-workspace-plus` | DSH 内置 ACP 看板与侧栏插件 |
| `plugins/dsh`、`plugins/opencode`、`plugins/va-harness`、`plugins/releases` | 宿主插件源码和[发布目录说明](plugins/releases/README.md) |
| `infra/compose` | 本地 PostgreSQL、Cisco 技能扫描器及任务交换目录配置 |
| `connectors/mock`、`poc/identity` | 模拟节点和身份 PoC |
| `docs/spec` | [身份架构](docs/spec/identity-architecture.md)、[工作空间治理](docs/spec/workspace-governance.md)、[技能审核](docs/spec/skill-review-and-distribution.md)、[移动端设计](docs/spec/mobile-web-and-android.md) |

## Agent 插件账号登录

DSH、Android 和 Vector Agent Harness 支持邮箱密码和网页授权码。使用授权码时，在客户端打开授权页，核对八位识别码，在网页确认后将一次性授权码粘回客户端。同一账号可登录多个设备，工作空间访问仍按成员角色校验。[插件认证与资源接口](docs/operations.md#agent-插件账号登录) · [DSH 隔离联调](docs/plugin-development-sandbox.md)

## 许可证

VACP 自有代码和文档采用 [MIT + NO CLAUDE 许可协议（MITNC-1.0）](LICENSE)，协议来自 [the-shop/mitnc](https://github.com/the-shop/mitnc)。

这是带有主体限制的源码可见许可。除第 2 条列明的 Anthropic 等被排除主体外，使用者可在遵守条款的前提下使用、修改和商用。分发时须保留版权和许可声明，衍生作品及再授权仍须遵守第 2 条。

第三方依赖、素材和商标的权利归各自权利人所有，适用其各自的许可或使用条款。
