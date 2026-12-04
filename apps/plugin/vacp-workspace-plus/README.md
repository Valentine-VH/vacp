# VAWorkspace+

Workspace+ — 一个 DeepSeek Harness 插件：在侧栏加一个独立入口，里面是 **ACP 状态看板** 和 **ACP 接入说明**。

## 它解决什么

DSH 可以用 ACP（Agent Client Protocol）把会话交给外部客户端（例如 Codex）驱动。那时会话跑在无头的 host 进程里，人在 GUI 里既看不见状态，也不知道 token 烧了多少。

这个插件把同一个 host 的 Web 面用起来：`acpweb` profile 同时挂 `web-app` 和 `acp-app`，ACP 走 stdio，浏览器走 HTTP。看板读的就是那条正在被 Codex 驱动的会话。

## 安装

在 DSH 打开「VACP → 插件仓库」，选择工作空间，找到 **VAWorkspace+** 并点击「安装并启用」。安装后从 DSH 侧栏打开 VAWorkspace+。

手动安装可从 VACP 网页「插件 → 内置插件」下载安装包，在 DSH「插件 → 添加插件」选择该文件。也可以打开网页安装指南，复制临时安装链接。

本地开发时，可将源码作为 bundle 装进带 `dsh-web-app` 的 profile：

```json
{
  "dependencies": { "@vacp/dsh-va-workspace-plus": "link:C:/Users/Valha/Workspace/vacp/apps/plugin/vacp-workspace-plus" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-acp-app", "@vacp/dsh-va-workspace-plus"] } }
}
```

本地开发时把仓库 junction 进 profile 的 `node_modules` 即可，无需 `pnpm install`。

## 看板读什么

| 列 | 来源 |
|---|---|
| 状态（运行中 / 空闲 / 离线） | `ctx.agents.get(id).status`、`ctx.sessions.get(id)` |
| 会话标题 | live 走 `sessionProjections`，冷会话走投影缓存 |
| 来源（ACP / Web） | 见下方「来源判定」 |
| 模型 | `modelSelection` 投影 |
| Token 入/出 | `tokenUsage` 投影 |
| 用时（LLM / 工具） | `sessionStats` 投影 |
| 目录 | `SessionHeader.cwd` |

打开「ACP」可展开顶部的「ACP 介绍」，或在下方切换「ACP 会话」和「全部会话」。点一行即可打开原会话。

在「ACP 会话」勾选一条或多条，点「加入左侧」。展开的 DSH 左侧栏底部会出现「ACP 会话」分组，点标题即可打开原会话，包括离线历史会话。重启后仍可使用这些入口。「从左侧移除」只移除快捷入口，保留原会话和工作区归属。

如果更新后「加入左侧」提示重启，请完整退出并重开 DSH Desktop。通过 ACP Web 使用时，重启提供此页面的 ACP 宿主，再刷新浏览器。前端与宿主均加载新版插件后，按钮才可使用。

在「ACP 会话」选中会话并点击「隐藏」，看板和 DSH 左侧工作区列表会同步收起对应行。勾选「显示已隐藏」可在看板找回这些会话，选中后点「取消隐藏」即可恢复原分组中的显示。隐藏设置在重启后继续生效。DSH 搜索和「全部会话」仍可查找原会话。

在「辅助增强」开启「插件菜单排序」后，可以直接拖动左侧菜单，也可以在设置列表里用手柄或上下箭头排序。顺序自动保存，关闭开关后侧栏恢复宿主顺序。

## 来源判定

理想实现是让 `dsh-acp` 暴露 `ctx.acp`（连接信息 + 会话 id 列表）。本插件已经认这个接口：一旦部署里出现 `ctx.acp`，看板自动切换到精确来源，并显示客户端名称、版本与连接时长。

在它出现之前，看板退化为 `agentPreset == null` 推断 —— Web 建会话一定会挂 preset，ACP 建的不会。够用，但会把更早的无 preset 会话也算进来。

## 已知限制

- 一条会话同时只有一个 writer（`session.lock` 的 flock / Windows 命名信号量），所以 ACP 与 Web 必须在同一个 host 进程里，跨进程共享会话不可行。
- ACP 的 `session/new` 不经过 Web 的 agent preset，因此 profile 里需要把基础工具行（`tool-fs`、`tool-fs-search`、`tool-todo`、`tool-skill`、`tool-web`）重新打开，否则模型只有 `working_directory`。
- ACP 会话不调 `attachSession`，所以它们落在「未分组」，不会自动进项目。
