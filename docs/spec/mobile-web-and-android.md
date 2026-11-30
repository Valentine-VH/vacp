# VACP 移动 Web 与 Android 首版

移动 Web 与 Android 调试包已接入同一个 React 工作台。两个入口都能登录并使用真实的 Chat、Team 和 Agent。Android 增加服务配对、原生传输、可撤销的设备登录和系统文件保存。构建、部署参数及模拟器联调见 [Android 移动工作台](../../apps/android/README.md)。

## 项目结构与构建

| 位置 | 职责 |
|---|---|
| `apps/web` | React + Vite + TypeScript，提供桌面与移动 Web。移动界面采用手机导航和单栏会话，复用消息渲染、操作状态及 API 契约 |
| `apps/android` | 同一 monorepo 内独立的 Capacitor Android 子项目，负责 Gradle、Android 资源、Java 原生插件、签名和 APK 构建 |
| `apps/server` | 提供共同的工作空间、身份、Chat、Team 和 Agent 接口及事件协议，统一校验权限 |

Android 构建使用同一源码版本产出的 React 静态资源，随 APK 分发。调试可使用 Capacitor Live Reload，发布包使用本地打包的页面与受信任的服务端入口。移动 Web 可直接从手机浏览器访问，添加到桌面的 PWA 能力可单独交付。Android 签名密钥和密码由本地密钥存储或 CI 密钥提供。记录 APK 对应的 Web 源码版本与 API 兼容范围。

早期 uni-app H5 原型保存在 `apps/mobile`。移动工作台组件由 `apps/web/src/mobile` 提供，`packages/mobile-ui` 提供跨入口外观与角色设置。

参考 [Capacitor Android](https://capacitorjs.com/docs/android) 和 [Live Reload](https://capacitorjs.com/docs/guides/live-reload)。

## 两端首版功能

| 功能 | 移动 Web 与 APK 共同范围 |
|---|---|
| 登录 | 使用 VACP 账号登录、恢复与退出会话、切换有权限的工作空间。会话失效时返回登录页 |
| Chat | 先选在线 DSH 客户端，再选已授权的 DSH 工作区或未分组。每组首屏显示五条近期会话，可继续加载或新建会话。查看历史、发送消息、接收增量回复与运行状态。附件沿用服务端的启用开关、类型和大小限制 |
| Team | 查看和打开有权限的群聊、私聊，发起会话并收发消息。沿用姓名、参与者、Agent 状态及工作空间授权 |
| Agent | 查看当前空间可见的已登录设备，展示设备名、客户端版本、实例识别号、最近活跃与状态。实例号支持复制 |

登录后底部提供 Chat、Team、Agent 和更多，顶部可切换 VACP 工作空间。Chat 使用 DSH 自身的工作区授权，Team 在本空间为每个房间保留独立上下文。进入 Chat 或 Team 会话后使用单栏消息页，返回列表保留当前空间和选择上下文。模型网关、技能与系统管理以及任务工作台继续由桌面 Web 提供。

## 移动外观与角色

移动端首次打开使用白纸（日间），也可选择夜航（夜间）或跟随系统。切换时保留当前会话和输入草稿。移动 Web 的「更多 → 外观与角色」、Android 连接页和本地演示共用这套设置。设备已保存的主题会在下次打开时恢复。

「显示鲸娘」默认关闭。开启后按 dsh-Go 原版 `whale-girl/pack.json` 的图集、逐帧时长及循环定义播放。Chat 按当前 DSH 会话、Team 按当前房间显示运行状态。在 `/mobile-demo/` 可以预览鲸娘的全部动作。系统要求减少动态效果时显示静帧，关闭角色时释放视图、定时器和加载请求。Deepy 暂停使用。曾启用 Deepy 的设备升级后关闭角色，曾手动启用鲸娘的设备保留其选择。

本地开发可将仓库根目录的 `.local-mobile-pets` 链接到 dsh-Go 的 `app/assets/pets`。构建私有测试包时，把 `VACP_PET_PACKS_DIR` 指向该目录，Vite 只带入鲸娘清单及其引用的 PNG。普通发布构建按显式配置纳入美术资源。对外发布含原角色的 VACP Web 或 APK 需取得权利人相应授权。[dsh-Go 素材说明](https://github.com/ccch1mneyyy/dsh-Go/blob/main/ASSETS.md)

## 传输与证书

支持没有公网受信任证书的部署。Android APK 按发布流程签名，服务端连接按下表选择。用户在首次配对时明确选择连接模式，客户端验证失败时停止连接。

| 部署条件 | 移动 Web | Android APK |
|---|---|---|
| 入口有公网受信证书 | 同源 HTTPS API 与 SSE | 使用系统信任校验 HTTPS |
| 能提供 TLS，但没有公网受信证书 | 管理员在设备上安装私有 CA，或在受管网络提供浏览器信任的 HTTPS 入口 | 配对时固定该 HTTPS 入口的叶证书 SHA-256 指纹并核对主机名，走 HTTPS |
| 现有公网入口只提供 HTTP，能透传 WebSocket Upgrade | 由独立的受信 HTTPS 网关承载 Web 页面及 API，对接 VACP 的后半段也需加密或位于同主机回环 | 配对时固定服务端证书指纹，由原生连接在 `ws://` 上承载 TLS 1.3，再通过加密通道访问 API 和事件流 |

Android 的加密中继借鉴已有 DSH 加密直连，设计独立的移动端入口和设备鉴权。外层 WebSocket 只承载 TLS 记录，外层路径、参数和头部均不携带账号、令牌或会话数据。配对材料通过已核验的管理端、管理员线下二维码或其他独立可信渠道交付，绑定连接模式、具体服务地址和证书指纹。校验服务身份和证书有效期后才提交登录或续期。指纹不符、证书过期、代理丢弃 Upgrade 时停止连接，无自动明文回退。证书更换通过重新配对或已认证通道下发新的信任材料。首版联调需要一条可用的 WebSocket Upgrade 路径，或可直接连接的 TLS 入口。

浏览器的首个页面、JavaScript 和登录凭据使用浏览器信任的 HTTPS 保护。私有 CA 需由管理员配置到手机系统的信任设置，保持主机名校验。公共明文 HTTP 不提供登录。DSH 插件可使用 WSS 或现有的固定证书 TLS 直连。模型上游的传输与手机、DSH 链路独立配置。

参考 [Android 网络安全配置](https://developer.android.com/privacy-and-security/security-config) 和 [浏览器安全上下文](https://www.w3.org/TR/secure-contexts/)。

## 登录与会话

- 移动 Web 复用同源登录会话，配合 `Secure`、`HttpOnly`、`SameSite` Cookie 和写操作来源校验。浏览器端沿用同源 SSE。安装版通过独立的用户级、可撤销会话访问相同业务接口与权限规则。短期访问凭据和续期凭据由 Android 原生侧管理，续期凭据以 Android Keystore 支持的加密存储保存。
- APK 访问令牌有效期为 15 分钟，续期会原子轮换两个令牌。设备登录自签发起最长 30 天，改密和设备撤权均能使旧凭据失效。服务端保存令牌摘要，原生侧按服务、指纹和账号隔离续期凭据。
- React 通过共享的请求和事件接口访问两端传输。Android 由 Java 原生桥提供受限的 VACP API 和事件流，原生侧进行鉴权、续期及 TLS 校验，向 React 交付业务数据与事件。桥只接受预定义操作及参数，连接已配对的服务端。凭据保存在原生侧，URL、日志和 WebView 持久化存储中都不包含凭据。明文 WebSocket 载体的例外限制在专用原生连接器内。
- 各端发送消息遵循原接口的确认语义。Chat 断线后从授权快照恢复，需要重试时沿用原请求 ID，避免自动重复发送。Team 沿用现有列表和消息更新机制，回到前台时刷新。切换空间、退出或权限被撤销时清理对应数据及订阅，服务端对成员关系和会话授权持续校验。APK 退出时清除本机凭据并撤销该设备会话。

## Android 扩展方式

在 `apps/android` 中用 Capacitor 插件封装 Android 原生能力，优先以小范围的 TypeScript 接口暴露给 React。适合按需扩展的能力包括系统文件选择、分享入口、通知和厂商 SDK。Android 专属入口按能力检测显示，移动 Web 继续提供 Web 可用的选取、上传和消息操作。原生插件统一处理权限请求、用户拒绝、取消和失败返回。外部链接由系统浏览器打开，第三方页面不获得原生桥访问。

任务继续在服务端或已授权 Agent 上执行。将来需要 Android 后台能力时，按具体场景单独定义生命周期、系统权限及恢复策略。

参考 [Capacitor 原生插件](https://capacitorjs.com/docs/plugins)。

## 首版验收

| 验收项 | 通过条件 |
|---|---|
| 两种入口 | 手机浏览器可以打开 HTTPS 入口，另有可安装的签名 APK，并至少在一台 Android 真机上安装、启动 |
| 登录和授权 | 两端均用实际账号登录、切换空间和退出。隔离账号无法通过 API 访问其他空间的会话、Team 消息或 Agent 设备。退出、过期或撤权后旧会话访问被拒绝 |
| Chat 与附件 | 两端连接同一个 DSH 实例和会话，发送一次后能看到逐段回复及最终结果。测试键盘遮挡、上传限制、切后台和弱网重连，恢复后原消息不重复发送 |
| Team 与 Agent | 两端可以打开群聊和私聊、收发消息，并查看同一个 Agent 的设备名和实例识别号。离线状态和权限变化刷新后正确显示 |
| 传输安全 | 验证公网 HTTPS、私有 CA HTTPS，以及 Android 经 HTTP/WS 入口完成指纹校验、登录和流式回复。抓包确认外层没有业务明文。错误指纹、证书过期、降级和中止 Upgrade 均应使连接失败，且不发送凭据 |
