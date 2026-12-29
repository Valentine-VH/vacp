# VACP Android 移动工作台

[B100 更新说明与安装包校验值](../../docs/releases/b100.md)

VACP 0.0.1 支持 Android 10 及以上。APK 与 [移动 Web](../../docs/spec/mobile-web-and-android.md#访问移动工作台) 共用 React 工作台。用浏览器访问服务的 `/m/` 即可查看同一套会话、团队、设备和更多页面。

在支持 Android Intent 的手机浏览器中，HTTP 移动入口的「打开 VACP App」会唤起已安装的工作台。首次使用该功能需要安装包含新启动入口的 APK。网页不会自动添加服务或传入账号，已配对的用户请核对 App 当前连接的服务。

## 第一次使用

1. 在 APK 的连接页点「添加服务」，输入服务名称和地址。也可用「导入配对配置」粘贴管理员提供的 JSON。
2. 对于 HTTP 地址，通过可信渠道核对服务端证书的 SHA-256 指纹。对于 HTTPS 地址，默认使用 Android 系统信任，也可固定该服务的叶证书指纹。
3. 保存后点「验证加密连接」，再点「进入工作台」。可以输入邮箱密码，也可以选「授权码登录 → 打开授权页」。在浏览器登录 VACP，核对 App 显示的八位识别码，点「同意授权并生成授权码」，复制回 App 登录。以后打开 App 会恢复所选服务和有效登录。
4. 在 **Chat** 先选 Agent 客户端，再选 DSH 或 VAH 工作区，打开近期会话或新建会话。VAH 需先在本机[开启对话同步](../../plugins/va-harness/README.md#同步到-web-和-android)并保持在线。**Team** 按 VACP 工作空间和房间收发消息。**Agent** 显示设备、实例和连接状态。点 **更多** 可切换外观、管理服务、退出或撤销同一账号的其他移动端登录。

首次打开使用白纸，可切换夜航或跟随系统。在「更多 → 外观与角色」启用形象后，可以选择 星澜（领航员）或蓝汐（工程师），并单独开启点击音效。

Web、移动 Web 和 APK 统一从 `packages/mobile-ui/pets` 构建角色资源，不依赖外部素材目录。打开「外观与角色 → 动作预览」可检查每个动作，预览不触发真实任务。

超管启用或更换证书后，在控制台「App」复制当前 Android 配对配置，通过可信渠道交给用户导入。HTTP 部署默认与 DSH 共用隧道证书，单独设置 `VACP_MOBILE_TLS_CERT` 和 `VACP_MOBILE_TLS_KEY` 时取移动入口自己的指纹。HTTPS 部署的配对文件使用 Android 系统信任。[部署配对配置](../../docs/operations.md#dsh-加密直连)

## 服务端连接

也可以在另一台已登录的电脑上授权。展开 App 的「在其他设备授权」，复制授权请求，在同一 VACP 服务的网页打开「Agent → 客户端授权」并粘贴。HTTPS 或本机回环控制台支持在授权页登录。HTTP 网页可以使用已有的网页登录状态，在可信网络下核对客户端识别码并确认。授权码有效五分钟，限本次请求兑换一次。App 通过已配对的加密通道兑换。

| 入口 | APK 配置 | 服务端配置 |
| --- | --- | --- |
| HTTPS | 填写 HTTPS 地址。自签证书可填写该服务的叶证书指纹，证书须在有效期内且覆盖所填主机名 | 同机 HTTPS 反代到 API 时设置 `VACP_MOBILE_HTTPS_ORIGIN` 为完整的外部 HTTPS Origin（包括非标准端口）。反代到 API 的连接使用回环地址，覆盖而非追加客户端的 `X-Forwarded-Proto` 和 `Host` |
| HTTP + WebSocket | 填写 HTTP 地址与指纹。原生客户端在 WebSocket 内建立 TLS 1.3，再发送账号、附件和事件流 | 默认共用已启用的 DSH 配对证书。使用独立移动证书时设置 `VACP_MOBILE_TLS_CERT` 与 `VACP_MOBILE_TLS_KEY`。反向代理将 `/api/v1/mobile/secure` 的 WebSocket Upgrade 透传给 API |

HTTPS 反代可用 `proxy_set_header X-Forwarded-Proto $scheme` 和 `proxy_set_header Host $http_host`。两种部署都应允许长连接，直连 HTTPS 的事件流需关闭反向代理缓冲。普通远程 HTTP 移动网页在核对地址后可点「使用 HTTP 继续」。网页通过明文 HTTP 传输，请在可信网络中使用。APK 使用 HTTP 地址配对时仍会校验证书指纹。

配对配置支持 `v: 1` 和 `v: 2`。例如采用系统信任的 HTTPS 服务：

```json
{"v":2,"name":"团队工作台","origin":"https://vacp.example.com","fingerprint":""}
```

仅用于本地联调的证书与指纹可按下列方式生成。把私钥留在服务器，通过独立可信渠道提供指纹。证书轮换后，请在连接页重新核对并保存指纹。

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
  -keyout mobile-test.key.pem -out mobile-test.crt.pem
openssl x509 -in mobile-test.crt.pem -noout -fingerprint -sha256
```

## 构建与安装

使用项目指定的 Node.js 和 pnpm、JDK 21、Android SDK 36、Build Tools 35.0.0 和 Platform Tools。在仓库根目录运行：

```sh
pnpm install --frozen-lockfile
pnpm --filter @vacp/mobile-android typecheck
pnpm --filter @vacp/mobile-android build
pnpm --filter @vacp/mobile-android sync:android
cd apps/mobile-android/android
bash gradlew :app:assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

Windows PowerShell 可在当前终端指定 `ANDROID_HOME`、`JAVA_HOME`，在同一 Gradle 目录运行 `.\gradlew.bat :app:assembleDebug`。相同包名和签名可用 `adb install -r` 覆盖升级并保留服务与外观。GitHub Actions 的 **Android mobile workbench** 工作流生成 `vacp-android-0.0.1-debug`。

### 在控制台提供 APK 下载

将构建完成的 APK 放在服务端的 `plugins/releases/`，或 `VACP_AGENT_PLUGIN_DIR` 指定的发布目录。从临时文件重命名为 `vacp-android-0.0.1-debug.apk`（开发包）或 `vacp-android-0.0.1.apk`（已签名的发布包）。工作空间成员从侧栏的「App」下载，手机浏览器也可从「更多 → 下载 Android App」进入。页面读取当前最高版本，同一版本优先展示发布包。

### 启用 App 自动检查更新

超管在「系统 → 系统 → 全局设置 · Android 更新」开启「启用 App 自动检查更新」。默认关闭。开启后，支持此功能的 App 启动时通过配对连接检查，同一服务每台设备在前台每半小时自动检查一次，返回前台时若已到期则立即检查。更新包可以在登录前下载。用户确认后，App 校验 SHA-256、包名、签名及版本，然后交给系统安装器。

用与当前安装包相同的发布证书签名，每次发布传入递增的 Gradle 参数 `-PvacpVersionCode=2`。在可访问发布目录的环境中设置 `ANDROID_HOME`，再从仓库根目录运行：

```sh
pnpm publish:android --apk /path/to/signed.apk --notes "本次更新说明"
```

命令校验安装包、签名和构建号，生成 SHA-256 和更新清单，发布到 `VACP_AGENT_PLUGIN_DIR`。网页优先显示此发布。「更多 → App 更新」可看当前构建和上次结果，也可每分钟手动检查一次。关闭开关后，多进程部署最多需等待 30 秒停用更新接口。控制台的「App」网页下载可继续使用。

## 本地联调

启动测试 API、PostgreSQL 和独立的 DSH 开发实例，在插件中登录并授权 DSH 工作区。模拟器可用 `adb reverse tcp:3320 tcp:3320` 将电脑的测试 API 映射到模拟器，在 APK 配对中填写 `http://127.0.0.1:3320` 和测试证书指纹。端口随测试实例调整。

要在 APK 中打开已有 DSH 开发实例的会话，请连接该实例正在使用的 VACP 后端。若 APK 已固定该后端的 DSH 开发证书指纹，在启动该后端的 PowerShell 环境中复用同一对 PEM 文件：

```powershell
$env:VACP_MOBILE_TLS_CERT = $env:VACP_DSH_TLS_CERT
$env:VACP_MOBILE_TLS_KEY = $env:VACP_DSH_TLS_KEY
```

两个 DSH 变量应已指向现有文件。用原数据库和端口启动更新后的 API，使移动入口生效。若 APK 配对地址使用 Web 开发端口 `5176`，运行 `adb reverse tcp:5176 tcp:5176`。在 APK 的连接页点「验证加密连接」，即可在登录前检查 WebSocket、证书指纹和服务就绪状态。若网页可用但 APK 报握手失败，请检查该后端是否启用了 `/api/v1/mobile/secure`，以及 Web 代理是否将该路径的 Upgrade 转发到同一后端。

本轮在 Android API 36 模拟器验证了覆盖安装、证书校验、设备登录与撤销、DSH 会话流式回复、断线恢复与去重，以及 Team 房间附件的系统文件保存。DSH 开发实例使用本地可重复的流式模型。真机和公网受信证书入口仍需部署环境验收。[移动 Web 与 Android 规格](../../docs/spec/mobile-web-and-android.md)


### 资源热更新与 APK 回退

首次升级到支持资源热更新的客户端需要覆盖安装 APK。之后管理员继续发布带递增构建号、由同一证书签名的 APK。客户端检查当前连接的服务，用户确认后下载完整签名包并校验摘要、包名、版本及签名。只有原生内容兼容时才提取内置 Web 资源并刷新工作台。此机制节省安装步骤，下载量仍是完整 APK 的大小。

新界面首次加载成功后保存资源构建号。启动失败会退回内置页面，再更新同一失败版本时使用 Android 安装器。涉及原生代码、权限或资源变动的版本也走安装器。全局更新开关同时控制两种方式。
