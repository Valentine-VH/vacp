# VACP 模型与对话同步插件 · Vector Agent Harness (VAH)

把 VACP 工作空间的模型接到本机 Vector Agent Harness。登录后从可用模型中选择别名，用原有 `vah run` 提问。VACP 保管上游平台 Key，负责成员授权、限流和用量统计。本机 Harness 管理工作区、文件工具、模型循环和会话。

## 安装与登录

先更新 VACP API 和 Web。API 启动时执行[兼容迁移](../../apps/server/src/database.ts)，为账号、空间会话和一次性授权码增加 `va-harness` 客户端类型。旧版服务会返回“未知插件”。无需修改已有 DSH 和 OpenCode 配置。

在「设备与接入 → Vector Agent Harness」打开下载页。如果管理员已发布本站桌面包，Windows x64 用户可直接下载桌面 ZIP，核对 SHA-256 后完整解压，双击 `VAH\VAH.exe`。首次启动会安装内置的 VACP 插件，或升级同站点同指纹下已启用且未经修改的官方 B1。自定义插件和停用状态保留。点击「VACP 账号」登录后选择空间和模型。在同一目录运行 `.\bin\vah.cmd tui` 可使用终端。桌面包发布流程见[发布说明](../releases/README.md#vah-桌面版下载)。

已有 VAH 的用户可在同一页选择「下载插件 .tgz」，核对插件包 SHA-256 后解压到空目录。下载包带有该 VACP 实例的公开服务根地址和配对证书指纹。插件无额外 npm 依赖。请使用支持 `deployment` 字段的新版 VAH，在 Windows 安装目录（含 VAH.exe）运行下列命令。日用配置默认保存到 `~/.vector-agent-harness`，也可以在安装前设置自己的 `VAH_HOME`。重开终端时使用同一份配置。

```powershell
.\bin\vah.cmd plugin install 'C:\Downloads\vah\package'
.\bin\vah.cmd vacp source
.\bin\vah.cmd tui
```

在终端输入 `/login`，看到下载默认源后再次按 Enter，或直接输入其他 VACP 根地址。也可以用 `/login https://vacp.example.org` 跳过地址选择。指定其他内网 HTTP 源时，按提示粘贴目标实例的证书指纹。输入 `/models vacp` 可选择空间和模型。切换源前先执行 `/logout`。

如果从本仓库的插件源码安装，使用 `.\bin\vah.cmd plugin install (Join-Path $HOME 'Workspace/vacp/plugins/va-harness')`。源码包没有默认源，首次登录时需填地址。`.\bin\vah.cmd vacp source` 只显示安装包的默认源。查看当前账号绑定的服务请用 `.\bin\vah.cmd vacp status`。更新或重新安装插件不会把旧账号切换到新地址。

### 命令行登录

打开终端显示的网页，核对八位识别码，确认授权对象是 **Vector Agent Harness 模型插件**。将网页生成的五组一次性授权码粘贴回终端，授权码只能使用一次。也可以选择邮箱密码登录，终端输入密码时不回显。

```powershell
# 任选一条。切换已登录的实例前先用 .\bin\vah.cmd vacp logout
.\bin\vah.cmd vacp login --web
.\bin\vah.cmd vacp login --server https://vacp.example.org --web
.\bin\vah.cmd vacp login --server https://vacp.example.org --email me@example.org
```

- 省略 `--server` 时使用下载默认源。指定源时填写 VACP 根地址，如 `http://127.0.0.1:5176`，不要附加 `/api` 或 `/v1`。密码或授权码不接受命令行明文参数。需要通过管道输入时，显式使用 `--password-stdin` 或 `--code-stdin`。
- 仅同协议、主机和端口才沿用下载默认源的证书指纹。其他远程 HTTP 地址须附加 `--fingerprint`，请从目标实例的可信控制台核对配对证书 SHA-256 指纹。配对使用[现有加密入口](../../docs/operations.md#dsh-加密直连)，在 WebSocket 中建立 TLS 1.3 连接。指纹或有效期错误时停止，不回退到明文。换证后核对新指纹并重新登录。此通道只覆盖插件到 VACP 的流量，网页授权请优先使用受信的 HTTPS 控制台。
- Windows 凭据由 Harness 通过 PowerShell 7 和当前用户 DPAPI 保存。其他平台的 v1 宿主以仅用户可读写的文件保存。插件不保存密码或一次性授权码。

## 选择模型

```powershell
.\bin\vah.cmd vacp status
.\bin\vah.cmd models vacp
.\bin\vah.cmd vacp use coding --space '研发'
.\bin\vah.cmd run '从 README.md 概括启动方式并引用行号' --cwd .
.\bin\vah.cmd session list --cwd .
```

`coding` 和 `研发` 请替换为列表中的实际模型别名和 VACP 空间名。只有一个可用模型，或者只有一个含模型的空间且有默认模型时，登录会自动选中。多空间重名时用空间 ID 区分。也可以直接用列表的 `vacp://空间ID/模型别名` 作为 `--model` 临时选择，不会改变默认值。

- `--space` 是模型归属的 VACP 空间。`--workspace` 是你已经登记的本机多目录工作区。模型插件不把目录发布成远程会话。和其他模型一样，提问时模型会收到问题、所选上下文、文件工具结果与历史。请选择可接收相应项目数据的模型。
- `vah run "继续" --cwd . --session ID` 重开原会话，核对服务、用户、空间和模型。改变默认值只影响新会话。成员权限变化或模型停用会阻止继续调用。
- `vah vacp logout` 撤销账号登录并清理本机凭据。服务不可达时可用 `/logout --local` 或 `vah vacp logout --local` 仅清除本机记录，并在「Agent 设备」另行撤销远端登录。移除插件用 `vah plugin remove vacp`。更新时重新执行安装命令。

## 同步到 Web 和 Android

VAH **0.0.1 B6** 配合插件 **B2** 和支持 VAH 会话的 VACP 服务可使用此功能。只有模型接入能力的旧服务仍可用于推理。在电脑端打开 **VACP 账号 → 对话同步** 或输入 `/sync`。选择本地工作区、权限、同步位置和对话来源。保存后，在同一账号的 **Chat → VAH · 设备名** 打开工作区。

| 本机选择 | Web 和 App 可以做什么 |
| --- | --- |
| 关闭（默认） | 不提供该工作区的列表和正文。「普通对话」独立设置 |
| 仅查看 | 阅读所选范围的问答和实时回复，按需向前翻页 |
| 可续聊 | 通过本机 VAH 使用原账号、原模型和原工作区继续对话或停止生成。有默认模型时可新建对话。远程指令会消耗模型额度，模型可调用本机只读工具 |
| 含本机和其他模型的对话 | 同一工作区的非 VACP 会话额外可见，始终只读。不会纳入其他账号或其他 VACP 服务的会话 |

从插件 **B5** 和 VAH **B29** 起，支持远程审批的服务端可将桌面 MCP 调用接入 **Chat → 待我处理**。在桌面版的 **对话同步 → 可续聊 → 个人对话** 为项目勾选 **允许本人远程审批 MCP 调用** 并在本机确认。开启后，工具地址和参数会经 VACP 发送给本人，允许或拒绝仅针对本次调用。旧版本仍在本机确认。

「个人对话」按当前服务和账号核对会话归属，使用插件选定的默认模型新建。「工作空间」还限制到对应的 VACP 空间，可使用该空间的默认模型。两者都仅本人可见。不会开放团队控制、附件传输或远程目录浏览。工作区换根、换账号或重新授权后，需重新核对设置。归档会话不参与同步。

保持 VAH 桌面版或 TUI 在线。VAH 通过 VACP 转发会话目录、问答正文和生成状态，原始记录保存在电脑上。正文可能包含文件内容、代码或路径。工具原始结果、推理块和插件密钥均不作为独立聊天消息发送。查看端可能缓存已读内容。`/sync status` 可查看连接状态，`/sync off` 确认后撤回全部工作区。退出登录会断开连接。

## 接口与授权

| 阶段 | 实现 |
| --- | --- |
| 认证 | `POST /api/v1/agent-plugin-auth/account/login`，传 `plugin=va-harness`。网页授权码绑定当前浏览器会话、用户、客户端和本次随机挑战，无控制台免登录授权 |
| 模型目录 | 账号凭据读取 `GET /api/v1/agent-plugin-auth/account/workspaces`。只返回有权限的空间、已启用模型、默认别名和能力限制。只读成员不可用 |
| 取空间令牌 | `POST /api/v1/agent-plugin-auth/account/workspaces/:id/session`。有效期内复用，避免再次换发撤销旧令牌 |
| 模型推理 | 空间令牌复核 `GET /v1/models`，随后用 `POST /v1/chat/completions`。网关按实际用户、空间和 `Vector Agent Harness` 记录用量 |
| 对话同步 | 使用账号令牌与实例 ID 连接 `/api/v1/dsh-connector/ws`，显式声明 `plugin=va-harness`。VACP 核对插件类型、账号、登录实例和空间权限。浏览器和移动端共用原有会话接口 |
| 权限限制 | 账号令牌不能调用通用资源管理与控制台接口。空间令牌不能使用 Skill、MCP 或额外模型 Key。`DELETE /api/v1/agent-plugin-auth/account/session` 撤销该次登录 |

## 开发验证

该插件的版本固定为 `0.0.1`，从 `B1` 起独立计数。发布新代码时递增 `vah-plugin.json` 的正整数 `build`，在已有配对配置的 VACP 根目录运行 `pnpm deploy:pairing`。打包过程同步生成 npm 元数据 `vacpBuild`、配对记录和下载页的构建号。同一份代码改为其他服务地址或重新配对时保留构建号，按包 SHA-256 区分不同实例的文件。

已安装的版本可用 `.\bin\vah.cmd plugin list` 查看。同版本升级时重新安装已核验的 `package` 目录。可用 `GET /api/v1/pairing/va-harness/releases/0.0.1` 核对线上版本、构建号和包 SHA-256。下载插件仍然需要工作空间权限或有效的临时链接。

从 VACP 根目录运行。独立测试无需网络或账号。联调测试需已构建的 VAH、已安装的 VACP 依赖和可创建临时 schema 的测试 PostgreSQL 数据库，使用 `VACP_TEST_DATABASE_URL` 指定。`VA_HARNESS_NODE` 可指定 Harness 运行所需的 Node.js 可执行文件。设置 `VACP_OPENSSL_BIN` 可同时验证实际配对包的打包、安装、下载默认源授权和错误指纹拒绝。

```powershell
node --test plugins/va-harness/test/plugin.test.mjs
# 可选联调。将路径改为独立构建的 VAH 根目录，需包含 dist/cli.js。
node apps/server/node_modules/typescript/bin/tsc -p apps/server/tsconfig.json
$env:VA_HARNESS_DIR = (Resolve-Path -LiteralPath '..\vah-source').Path
node --test --test-concurrency=1 apps/server/test/va-harness.test.mjs apps/server/test/vah-chat.test.mjs
node --test apps/web/test/va-harness.test.mjs apps/web/test/vah-chat.test.mjs
```

[账号与网关联调测试](../../apps/server/test/va-harness.test.mjs)创建合成账号、空间和临时项目，走实际 NestJS 认证控制器、模型网关及新开的 CLI 进程。默认使用本机脚本化上游。指定 `VA_HARNESS_TEST_LLAMA_PORT` 和 `VA_HARNESS_TEST_LLAMA_KEY` 时，可用本机环回地址上别名为 `qwen3-0.6b` 的 llama.cpp 服务复跑真实模型。两种方式均已验证两根读取、跨进程恢复、模型切换、权限撤销、重新授权及用量归属。
