# <img src="packages/mobile-ui/brand/whale.svg" width="48" alt=""> VACP · Vector Agent Control Plane

VACP 把团队成员、模型和工具放在同一个工作空间里管理。用户可以从浏览器或 Android 手机续聊自己授权的 DeepSeek Harness（DSH）会话，也可以在 Team 房间中与其他成员和 Agent 协作。Agent 在接入的宿主上执行，VACP 负责身份、授权、资源分发和消息转发。

当前版本为 **0.0.1**。Web 控制台采用 React、Ant Design 和 Ant Design X，API 使用 NestJS、Fastify 和 PostgreSQL。

## 当前能力

| 入口 | 可以做什么 |
| --- | --- |
| 工作空间、系统 | 管理成员、角色和工作空间所有权。平台超管可管理用户、全局文件中转限制和客户端配对证书。 |
| Chat | 选择在线 DSH 客户端，再选该设备上的 DSH 工作区。查看近期会话、新建或续聊原会话，使用附件、流式回复和执行轨迹。 |
| Team | 邀请成员和 Agent 进入房间，通过 @ 或 Leader 规则触发回复。每个房间中的 Agent 使用独立会话与上下文。[Team 协作规则](docs/spec/team-collaboration.md) |
| Agent、插件 | 查看登录设备、实例和授权状态。分发 DSH、OpenCode 插件包和校验值，按工作空间浏览 GitHub 插件来源。OpenCode 插件提供仓库查询与下载工具。[OpenCode 使用说明](plugins/opencode/README.md) |
| 工具 | 从 SkillHub、ClawHub 或 ZIP 导入技能。Cisco Skill Scanner 异步扫描，按审核策略自动通过或进入人工复核。可撤销版本，也可配置带 Bearer Token 或 API Key 的 MCP 服务。 |
| 模型 | 配置工作空间上游、默认模型、网关 Key 和请求频率，查看用量。网关提供 `/v1/models` 和支持流式响应的 `/v1/chat/completions`。 |
| App | 下载 Android APK 并复制本实例的配对配置。移动 Web 和 APK 均支持登录、Chat、Team、Agent，以及白纸／夜航外观。[Android 安装与构建](apps/mobile-android/README.md) |

跨宿主任务委派和 OpenViking 知识库接入属于后续阶段。[愿景 PoC 计划](docs/spec/vision-poc-plan.md)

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
| 移动 Web | [在桌面预览移动工作台](http://127.0.0.1:5176/?view=mobile#chat) |
| API | [存活检查](http://127.0.0.1:3320/health/live) · [就绪及数据库连接](http://127.0.0.1:3320/health/ready) |

### 第一次连通 DSH

1. 在本地控制台点「创建账户」。空开发数据库的首个注册用户成为超管，后续用户默认是普通用户。登录后创建一个工作空间。
2. 从登录提示或「系统 → 证书管理」创建配对证书。确认客户端能访问的公开地址，预览 SHA-256 指纹和有效期，再启用。API 会发布预置此地址与指纹的 DSH 安装包。签发环境需要 npm、OpenSSL 和仓库中的 `plugins/dsh`。
3. 在「插件 → VACP 发布」打开 DSH 安装指南，将十分钟有效的下载链接粘贴到 DSH 的「添加插件」。启用后打开 DSH 左侧的 VACP，用账号密码或网页一次性授权码登录。连接其他 VACP 地址时，从目标实例核对并填写指纹。
4. 在 DSH 的「Chat 授权」开启所需工作区。回到 VACP 的「Chat」，选择在线设备和 DSH 工作区，打开或新建会话。要用手机体验，在「App」下载已发布的 APK 并导入配对配置。

## 部署配置

仓库根目录的 `.env` 可配置对外地址，例如 `VACP_PUBLIC_ORIGIN=https://vacp.example.org`。API 在缺少配对证书时仍可启动，超管登录后会收到提示。换证时，先准备好匹配的插件包再切换握手证书。固定旧指纹的 DSH 和共用证书的 Android 客户端需更新指纹。[部署示例](.env.example) · [配对、存储与换证](docs/operations.md#dsh-加密直连)

| 配置 | 作用 |
| --- | --- |
| `DATABASE_URL`、`POSTGRES_PASSWORD` | API 的数据库连接串、本地 Compose 初始化数据库所用的密码 |
| `VACP_PUBLIC_ORIGIN`、`WEB_ORIGIN` | 客户端下载和连接的公开地址，以及可单独指定的控制台来源 |
| `VACP_SERVER_PORT`、`VACP_DEV_API_PORT` | 开发 API 监听端口与 Web 代理目标端口，默认均为 `3320` |
| `VACP_BOOTSTRAP_TOKEN_SHA256` | 生产环境或启用首次注册保护时，用于创建首位超管的令牌摘要 |
| `VACP_OPENSSL_BIN` | 可选，指定 API 用于签发配对证书的 OpenSSL 可执行文件路径 |
| `VACP_GATEWAY_ENCRYPTION_KEY`、`VACP_MCP_ENCRYPTION_KEY` | 生产环境分别用于加密上游模型与 MCP 凭据的密钥 |
| `VACP_DEPLOY_DIR`、`VACP_AGENT_PLUGIN_DIR` | 需要持久化的配对目录，以及存放 APK 和其他插件包的发布目录。默认分别为 `.vacp-deploy`、`plugins/releases`。 |

生产控制台使用 HTTPS 和 `NODE_ENV=production`。首次注册需使用一次性超管链接。反向代理需转发 `/api`、`/v1`、`/health`，并为客户端加密通道启用 WebSocket Upgrade。在仅有 HTTP 的接入点，DSH 和 Android 可在 WebSocket 内建立固定证书指纹的 TLS 1.3 通道。[生产首位超管](docs/operations.md#首次创建生产超管) · [配置与联调手册](docs/operations.md)

### 开发检查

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
| `apps/web/src/mobile`、`packages/mobile-ui` | 手机浏览器与 Android APK 共用的 React 工作台和外观组件 |
| `apps/mobile-android` | Capacitor Android 工程，负责原生能力和 APK 构建 |
| `apps/mobile-uniapp` | 早期 uni-app H5 原型占位，暂无开发和发布计划 |
| `plugins/dsh`、`plugins/opencode`、`plugins/releases` | 宿主插件源码和[发布目录说明](plugins/releases/README.md) |
| `infra/compose` | 本地 PostgreSQL、Cisco 技能扫描器及任务交换目录配置 |
| `connectors/mock`、`poc/identity` | 模拟节点和身份 PoC |
| `docs/spec` | [身份架构](docs/spec/identity-architecture.md)、[工作空间治理](docs/spec/workspace-governance.md)、[技能审核](docs/spec/skill-review-and-distribution.md)、[移动端设计](docs/spec/mobile-web-and-android.md) |

## Agent 插件账号登录

DSH 与 Android 支持邮箱密码和网页授权码。使用授权码时，在客户端打开授权页，核对八位识别码，在网页确认后将一次性授权码粘回客户端。同一账号可登录多个设备，工作空间访问仍按成员角色校验。[插件认证与资源接口](docs/operations.md#agent-插件账号登录) · [DSH 隔离联调](docs/plugin-development-sandbox.md)
