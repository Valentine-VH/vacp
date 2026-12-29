// Shared by the web navigation and the admin directory. Keep this module data-only.
export const workspaceSections = [
  { key: 'chat', label: 'Chat', group: '协作', access: '登录用户', description: '选择 VAH 或 DSH，新建或继续已授权的 Agent 会话。', keywords: '聊天 对话 消息 VAH DSH' },
  { key: 'agent-teams', label: 'Team', group: '协作', access: '工作空间成员', description: '与成员和 Agent 群聊、私聊，分派任务。', keywords: '团队 聊天室 并行协作 重新派发' },
  { key: 'workspace', label: '当前空间', group: '空间与资源', access: '登录用户', description: '查看成员角色，管理当前工作空间。', keywords: '权限 所有权 交接 新建 重命名 工作空间设置' },
  { key: 'skills', label: 'Skill 技能', group: '空间与资源', access: '工作空间成员', description: '浏览技能库，审核版本并配置空间可用的技能。', keywords: '工具 上传' },
  { key: 'mcp', label: 'MCP 服务', group: '空间与资源', access: '工作空间成员', description: '管理 MCP 服务地址、认证和访问权限。', keywords: '工具 授权' },
  { key: 'models', label: '模型网关', group: '空间与资源', access: '空间所有者或管理员', description: '管理模型和平台 Key，查看网关 Key 与用量统计。', keywords: 'API Key 令牌 限流 TPS' },
  { key: 'agent', label: 'Agent 设备', group: '设备与接入', access: '工作空间成员', description: '管理客户端登录、Team 执行设备和 DSH 默认资源。', keywords: '授权 标签' },
  { key: 'va-harness', label: 'Vector Agent Harness', group: '设备与接入', access: '工作空间成员', description: '下载 VAH 桌面版，在本机工作区使用 VACP 模型分析代码。', keywords: 'VAH Windows 桌面 客户端 下载 多目录 只读 编程 助手 TUI' },
  { key: 'plugin-market', label: '插件中心', group: '设备与接入', access: '工作空间成员', description: '下载并安装 DeepSeek Harness 或 OpenCode 插件。', keywords: 'DSH 配对 发布 版本' },
  { key: 'apps', label: '移动 App', group: '设备与接入', access: '登录用户', description: '查看已连接的设备，下载 Android 工作台。', keywords: '手机 安卓 APK 配对' },
] as const

export const systemSections = [
  { key: 'system-status', label: '全局设置', description: '查看服务状态，配置注册、客户端接入和协作规则。', keywords: '系统设置 注册与接入 注册邮箱域白名单 域名 客户端上限 Android 更新 团队与附件 Team 建群上限 聊天室 DSH 附件中转' },
  { key: 'system-workspaces', label: '全部空间', description: '查看平台上的所有工作空间、所有者和成员数。', keywords: '工作空间管理' },
  { key: 'system-teams', label: 'Team 管理', description: '查看各空间的群聊、成员数量和任务数。', keywords: '团队 解散 聊天室' },
  { key: 'system-users', label: '用户管理', description: '管理平台账号和用户角色。', keywords: '账户 昵称' },
  { key: 'system-roles', label: '角色权限', description: '对照平台角色和工作空间角色的权限范围。', keywords: '所有者 管理员 维护 只读' },
  { key: 'system-menus', label: '功能目录', description: '查看各功能的访问条件，点击名称进入对应页面。', keywords: '菜单 导航 权限' },
  { key: 'system-file-cache', label: '文件缓存', description: '查看各工作空间的附件用量，设置配额和有效期。', keywords: 'Team 存储 容量 DSH 单文件下载上限' },
  { key: 'system-certificates', label: '证书管理', description: '管理客户端配对证书，核对服务地址、指纹和有效期。', keywords: '安全 TLS PEM DSH 换证' },
] as const

export const consoleDirectory = [
  ...workspaceSections,
  ...systemSections.map(item => ({ ...item, group: '平台管理', access: '超管' } as const)),
]
export type ConsolePage = typeof consoleDirectory[number]
