# VACP 移动 Web 与 Android 首版

状态为选型已定，待实施。移动 Web 和 Android APK 并行交付，首版都提供登录、Chat、Team、Agent。

## 项目结构与构建

| 位置 | 职责 |
|---|---|
| `apps/web` | React + Vite + TypeScript，提供桌面与移动 Web。移动界面采用手机导航和单栏会话，复用消息渲染、操作状态及 API 契约 |
| `apps/android` | 同一 monorepo 内独立的 Capacitor Android 子项目，负责 Gradle、Android 资源、Kotlin 插件、签名和 APK 构建 |
| `apps/server` | 提供共同的工作空间、身份、Chat、Team 和 Agent 接口及事件协议，统一校验权限 |

Android 构建使用同一源码版本产出的 React 静态资源，随 APK 分发。调试可使用 Capacitor Live Reload，发布包使用本地打包的页面与受信任的服务端入口。移动 Web 可直接从手机浏览器访问，添加到桌面的 PWA 能力可单独交付。Android 签名密钥和密码由本地密钥存储或 CI 密钥提供。记录 APK 对应的 Web 源码版本与 API 兼容范围。

现有 uni-app 壳作为旧选型记录保留，本规格审批阶段只变更文档。

参考 [Capacitor Android](https://capacitorjs.com/docs/android) 和 [Live Reload](https://capacitorjs.com/docs/guides/live-reload)。

## 两端首版功能

| 功能 | 移动 Web 与 APK 共同范围 |
|---|---|
| 登录 | 使用 VACP 账号登录、恢复与退出会话、切换有权限的工作空间。会话失效时返回登录页 |
| Chat | 先选在线 DSH 客户端，再选该实例上已授权的会话。查看历史、发送消息、接收增量回复与运行状态。附件沿用服务端的启用开关、类型和大小限制 |
| Team | 查看和打开有权限的群聊、私聊，发起会话并收发消息。沿用姓名、参与者、Agent 状态及工作空间授权 |
| Agent | 查看当前空间可见的已登录设备，展示设备名、客户端版本、实例识别号、最近活跃与状态。实例号支持复制 |

登录后底部提供 Chat、Team、Agent 三个入口，工作空间切换放在公共导航。进入 Chat 或 Team 会话后使用单栏消息页，返回列表保留当前空间和选择上下文。模型网关、技能与系统管理以及任务工作台继续由桌面 Web 提供。

## 通信与会话

- 两端正式环境统一使用 VACP 的 HTTPS API。登录、附件和 Chat SSE 都在 HTTPS 上传输。DSH 到 VACP 的实时连接使用 WSS。后续若移动客户端接入 WebSocket，也使用 WSS。模型上游按部署配置使用 HTTPS，代理后的跨主机通信独立校验 TLS。TLS 保护传输链路，VACP、执行宿主和模型上游在各自权限范围内处理明文。
- 移动 Web 复用同源登录会话，配合 `Secure`、`HttpOnly`、`SameSite` Cookie 和写操作来源校验。浏览器端沿用同源 SSE。安装版通过独立的用户级、可撤销会话访问相同业务接口与权限规则。短期访问凭据和续期凭据由 Android 原生侧管理，续期凭据以 Android Keystore 支持的加密存储保存。
- React 通过共享的请求和事件接口访问两端传输。Android 由 Kotlin 桥提供受限的 VACP API 和 SSE 通道，原生侧进行鉴权、续期及 TLS 校验，向 React 交付业务数据与事件。桥只接受预定义操作及参数，只访问已配置的 HTTPS 服务端。凭据不进入 WebView 持久化存储、URL 或日志。发布包禁止明文通信，证书校验失败时停止连接。
- 各端发送消息遵循原接口的确认语义。Chat 断线后从授权快照恢复，需要重试时沿用原请求 ID，避免自动重复发送。Team 沿用现有列表和消息更新机制，回到前台时刷新。切换空间、退出或权限被撤销时清理对应数据及订阅，服务端对成员关系和会话授权持续校验。APK 退出时清除本机凭据并撤销该设备会话。

参考 [Android Network Security Configuration](https://developer.android.com/privacy-and-security/security-config)。

## Android 扩展方式

在 `apps/android` 中用 Capacitor 插件封装 Kotlin 能力，优先以小范围的 TypeScript 接口暴露给 React。适合按需扩展的能力包括系统文件选择、分享入口、通知和厂商 SDK。Android 专属入口按能力检测显示，移动 Web 继续提供 Web 可用的选取、上传和消息操作。原生插件统一处理权限请求、用户拒绝、取消和失败返回。外部链接由系统浏览器打开，第三方页面不获得原生桥访问。

任务继续在服务端或已授权 Agent 上执行。将来需要 Android 后台能力时，按具体场景单独定义生命周期、系统权限及恢复策略。

参考 [Capacitor 原生插件](https://capacitorjs.com/docs/plugins)。

## 首版验收

| 验收项 | 通过条件 |
|---|---|
| 两种入口 | 手机浏览器可以打开 HTTPS 入口，另有可安装的签名 APK，并至少在一台 Android 真机上安装、启动 |
| 登录和授权 | 两端均用实际账号登录、切换空间和退出。隔离账号无法通过 API 访问其他空间的会话、Team 消息或 Agent 设备。退出、过期或撤权后旧会话访问被拒绝 |
| Chat 与附件 | 两端连接同一个 DSH 实例和会话，发送一次后能看到逐段回复及最终结果。测试键盘遮挡、上传限制、切后台和弱网重连，恢复后原消息不重复发送 |
| Team 与 Agent | 两端可以打开群聊和私聊、收发消息，并查看同一个 Agent 的设备名和实例识别号。离线状态和权限变化刷新后正确显示 |
| 传输安全 | 验证 HTTPS API、HTTPS SSE 与 DSH WSS。APK 发布配置拒绝 HTTP 和无效证书，敏感凭据未写入 WebView 存储或日志 |
