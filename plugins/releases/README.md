# Agent 插件发布目录

把准备分发的 VACP 插件包放在本目录。生产环境也可以把 `VACP_AGENT_PLUGIN_DIR` 指向绝对路径。仓库读取文件名中的版本，并为每个包提供大小和 SHA-256。

| 宿主 | 文件名 |
|---|---|
| DeepSeek Harness | `vacp-plugin-dsh-<版本>.tgz` |
| OpenCode | `vacp-plugin-opencode-<版本>.tgz` |

超管在「系统 → 证书管理」启用证书时，API 同时发布本实例的 DSH 包，网页优先提供生效证书对应的版本。已有证书的部署可运行 `pnpm deploy:pairing` 重新打包。包目录中同时包含 `<包名>.tgz.<SHA-256>.pairing.json`，网页用它核对预置地址和指纹。手工运行 `npm pack ./plugins/dsh` 生成通用包，新登录需填写目标地址和指纹。OpenCode 可通过 `npm pack ./plugins/opencode` 打包。旧版不带版本的文件名仍可用于原有下载入口。

已登录的工作空间成员可从 VACP 侧栏的「插件」按版本下载。打开「安装指南」时，VACP 为该工作空间、插件及版本签发十分钟有效的链接。DSH 将下载来源作为默认服务，使用其他地址时，在目标 VACP 同一页面复制服务证书指纹。已安装的 DSH 客户端可用新链接重新安装同版本。[部署与证书轮换](../../docs/operations.md#dsh-加密直连)

客户端使用插件账号令牌访问 `GET /api/v1/agent-plugin-auth/account/workspaces/:workspaceId/plugins` 读取 VACP 安装包版本，通过同一路径下的 `/:id/versions/:version/download` 下载。客户端的「插件仓库」通过 `/sources` 浏览工作空间的第三方插件来源。OpenCode 的安装包包含仓库工具及终端客户端，详见 [OpenCode 插件说明](../opencode/README.md)。

### DSH 启动时报告 VACP 凭据键格式错误

如果崩溃报告包含 `credential key "vacp-remote/desktop/outcomes" must be "<scope>/<id>"`，凭据服务会在插件更新器启动前退出。请先退出使用同一凭据库的 DSH 进程，在原目录备份 `~/.dsh/.credentials.yaml` 并保留其访问权限。在 `records` 下将 `vacp-remote/desktop/outcomes:` 重命名为 `vacp-outcomes/desktop:`，保留缩进、记录值和单独的授权记录 `vacp-remote/desktop:`。其他 profile 使用报告中的实际名称。如果目标键已经存在，请先核对两份记录，避免覆盖。

恢复后使用 DSH 插件管理器安装 B35 或更高构建，再启用 VACP。必要时可暂时禁用旧版 VACP 来完成安装。B35 读写的会话状态键符合 DSH 的两段格式。

### DSH 同版本更新

插件版本保留 `0.0.1`。发布新版代码时递增 `plugins/dsh/package.json` 的正整数 `vacpBuild`，再运行 `pnpm deploy:pairing`。包内构建号和按包 SHA-256 保存的发布记录来自同一份 manifest。重复部署同一构建不会触发客户端更新。

已有旧版插件需用新安装链接覆盖安装一次，获得支持构建号的更新器。从构建 56 起，每个服务的「从此服务自动更新」默认开启。插件只从当前登录的服务检查和下载更新，每 30 分钟检查一次。设备所有者可在「VACP → 版本更新」按服务关闭。切换服务或重启 DSH 后，已关闭的服务仍保持关闭。

更新器使用当前账户权限下载、校验包大小和 SHA-256，并在宿主空闲时调用 DSH 安装接口。安装后核对落盘构建号。宿主需要重启时，面板会显示待生效的构建，用户可自行选择重启时间。源码链接开发方式继续由开发者自行管理。

## 插件登录接口

DSH 登录页提供「账号密码」和「授权码登录」。选择授权码并打开授权页，核对网页中的账号与八位识别码，再把网页生成的一次性授权码粘回 DSH。在另一台设备授权时，可将客户端的授权请求粘贴到同一 VACP 控制台的「Agent → 客户端授权」。网页签发入口为 `POST /api/v1/auth/client-codes`，要求已登录的浏览器会话和相同来源。插件通过既有账号登录接口提交授权码与本次请求的随机校验凭据。两种登录方式使用同一套工作空间权限和退出流程。

当前 DSH 插件使用 [VACP 账号登录接口](../../README.md#agent-插件账号登录)。已有连接码客户端可继续调用 `POST /api/v1/agent-plugin-auth/redeem` 和 `GET /api/v1/agent-plugin-auth/session`。
