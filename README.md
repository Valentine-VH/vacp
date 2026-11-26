# VACP · Vector Agent Control Plane

VACP 是面向 DeepSeek Harness（DSH）和 OpenCode 的智能体控制平面。团队可以在工作空间中管理成员与权限，分发插件和技能，并通过统一入口配置模型与 MCP 服务。DSH 和 OpenCode 继续承担各自的宿主运行职责。

VACP **v0.0.1** 包含服务端和 Web 控制台，以及 DSH 插件 **0.4.34** 和 OpenCode 插件 **0.1.2**。下表列出当前仓库提供的功能。跨宿主任务委派、OpenViking 接入和移动端任务查看见 [愿景 PoC 计划](docs/spec/vision-poc-plan.md)。

## 当前能力

| 模块 | 当前支持 |
| --- | --- |
| 身份与工作空间 | 注册登录、成员与角色、工作空间所有权交接，以及超管的系统管理入口 |
| Agent 与插件市场 | 分发 DSH、OpenCode 版本包及 SHA-256 校验值，管理 GitHub 插件来源，按工作空间查看和撤销设备会话 |
| Chat 与 AgentTeams | Web 端打开获授权的 DSH 会话。工作空间内支持群聊与私聊，AgentTeams 的 Agent 回复由 Mock Connector 提供 |
| 模型网关 | OpenAI 兼容的模型列表与对话接口，支持工作空间级线路、流式响应、按凭据限流和用量记录 |
| 技能仓库与市场 | 从 SkillHub、ClawHub 或 ZIP 导入 `SKILL.md`，经 Cisco Skill Scanner 异步扫描和管理员审核后安装，支持版本撤销 |
| MCP 服务 | 登记 Streamable HTTP 服务，配置 Bearer Token 或 API Key，按工作空间授权并由服务端转发认证 |
| 移动端 | uni-app H5 首页 |

## 快速启动

需要 **Node.js 26.13.1**、**pnpm 11.28.5** 和 **Docker Compose v2**。以下步骤使用 PowerShell 7，在仓库根目录运行。使用本机已有的 PostgreSQL 数据卷时，输入初始化该卷时使用的数据库密码。

```powershell
$env:POSTGRES_PASSWORD = Read-Host 'PostgreSQL password' -MaskInput
$vacpDatabasePassword = [uri]::EscapeDataString($env:POSTGRES_PASSWORD)
$env:DATABASE_URL = "postgres://vacp:${vacpDatabasePassword}@127.0.0.1:55439/vacp"

npm exec --yes --package=pnpm@11.28.5 -- pnpm install --frozen-lockfile
npm exec --yes --package=pnpm@11.28.5 -- pnpm infra:up
npm exec --yes --package=pnpm@11.28.5 -- pnpm dev
```

`infra:up` 启动 PostgreSQL 和技能扫描容器，首次运行会构建扫描镜像。

| 服务 | 本地地址 |
| --- | --- |
| Web 控制台 | [127.0.0.1:5176](http://127.0.0.1:5176) |
| 移动端 H5 | [127.0.0.1:5177](http://127.0.0.1:5177) |
| API | `http://127.0.0.1:3320` |
| API 健康检查 | [存活](http://127.0.0.1:3320/health/live) · [就绪及数据库连接](http://127.0.0.1:3320/health/ready) |

打开 Web 控制台注册账号。空数据库中第一个注册的账号将成为超管，后续注册账号默认为普通用户。创建工作空间后，可从侧栏配置模型、技能、MCP 服务和插件。

### 开发检查

```powershell
npm exec --yes --package=pnpm@11.28.5 -- pnpm typecheck
npm exec --yes --package=pnpm@11.28.5 -- pnpm build
```

## Agent 插件账号登录

在「插件市场 → VACP 发布」下载与宿主对应的版本包。安装包由部署环境提供，从源码启动的实例可以按发布说明打包和放置文件。[插件打包、安装与下载](plugins/releases/README.md)

在插件中填写 VACP 服务地址，使用现有 VACP 账号登录。插件会为选中的工作空间建立独立会话。同一用户可以同时登录多个宿主或设备，管理员可在「Agent → 已登录设备」查看当前工作空间的会话。账号兑换、空间会话和资源 API 见 [插件认证与资源接口](docs/operations.md#agent-插件账号登录)。

## 部署配置

| 配置 | 用途 |
| --- | --- |
| `DATABASE_URL` | Server 的 PostgreSQL 连接地址 |
| `POSTGRES_PASSWORD` | 本地 Docker Compose 的 PostgreSQL 初始化密码 |
| `WEB_ORIGIN` | 控制台的实际 Origin，开发默认为 `http://127.0.0.1:5176` |
| `VACP_SERVER_PORT` / `VACP_DEV_API_PORT` | API 监听端口与 Vite 的开发代理目标，默认均为 `3320` |
| `VACP_GATEWAY_ENCRYPTION_KEY` / `VACP_MCP_ENCRYPTION_KEY` | 生产环境的模型网关及 MCP 加密密钥 |
| `VACP_AGENT_PLUGIN_DIR` | 可选，插件安装包目录，默认是仓库下的 `plugins/releases` |

部署时可由反向代理同源提供 Web，转发 `/api`、`/v1` 和 `/health`。DSH 连接需要转发 WebSocket，模型流式响应需要关闭代理缓冲。HTTPS 部署时设置 `NODE_ENV=production` 以启用 Secure 会话 Cookie。数据库凭据和生产加密密钥由部署环境注入。上游模型和 MCP 的凭据在工作空间中配置，由服务端加密存储。备份时请单独保管加密密钥。[配置和联调手册](docs/operations.md)

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| `apps/server` | NestJS + Fastify API、工作空间权限和资源管理 |
| `apps/web` | React + Vite 控制台，使用 Ant Design 和 Ant Design X |
| `apps/mobile` | uni-app H5 |
| `plugins/dsh`、`plugins/opencode` | 独立构建和发布的宿主插件 |
| `connectors/mock` | 模拟节点、任务领取和回复回写 |
| `packages` | 共享协议、Connector SDK 和 API Client 的包目录 |
| `infra/compose` | PostgreSQL 和技能扫描容器 |
| `docs/spec` | 产品与技术规格 |
| `poc/identity` | 独立的早期身份 PoC |

## 文档

- [项目启动规格](VACP_Codex_Kickoff.md) · [愿景 PoC 实施计划](docs/spec/vision-poc-plan.md)
- [身份与系统架构](docs/spec/identity-architecture.md) · [工作空间治理](docs/spec/workspace-governance.md)
- [技能审核与分发](docs/spec/skill-review-and-distribution.md) · [扫描器选型与验收](docs/spec/skill-scanner-selection.md)
- [DSH 插件规格](docs/spec/dsh-plugin.md) · [OpenCode 插件说明](plugins/opencode/README.md) · [插件隔离联调](docs/plugin-development-sandbox.md)
