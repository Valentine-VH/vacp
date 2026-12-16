# VA-Workspace+

Workspace+ — 一个 DeepSeek Harness 插件：在侧栏加一个独立入口，里面是 **ACP 状态看板** 和 **ACP 接入说明**。

## 它解决什么

DSH 可以用 ACP（Agent Client Protocol）把会话交给外部客户端（例如 Codex）驱动。那时会话跑在无头的 host 进程里，人在 GUI 里既看不见状态，也不知道 token 烧了多少。

看板支持同一 DSH 数据目录下的独立 ACP 宿主，也支持用 `acpweb` 在同一宿主同时提供 ACP 和 Web 界面。

## 安装

在 DSH 打开「VACP → 插件仓库」，选择工作空间，找到 **VA-Workspace+** 并点击「安装并启用」。安装后从 DSH 侧栏打开 VA-Workspace+。

手动安装可从 VACP 网页「插件 → 内置插件」下载安装包，在 DSH「插件 → 添加插件」选择该文件。也可以打开网页安装指南，复制临时安装链接。

本地开发时，可将源码作为 bundle 装进带 `dsh-web-app` 的 profile：

```json
{
  "dependencies": { "@vacp/dsh-va-workspace-plus": "link:C:/Users/Valha/Workspace/vacp/apps/plugin/vacp-workspace-plus" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@deepseek-ai/dsh-acp-app", "@vacp/dsh-va-workspace-plus"] } }
}
```

本地开发时把仓库 junction 进 profile 的 `node_modules` 即可，无需 `pnpm install`。

## 连接独立 ACP 进程

看板会自动检测本机通过 `acp` 或 `acpweb` profile 启动的 DSH 进程，显示「本机 ACP 进程运行中」。如果同一 DSH_HOME 已有会话在活动，看板还会根据会话写锁和落盘事件显示其状态。客户端名称和连接确认由下述启动器提供。

安装或更新插件后，从「ACP → ACP 介绍」取得 `acp-launcher.js` 的本机路径。在 ACP 客户端的 Agent 启动配置中，以 `node` 为启动命令，把启动器路径、`--`、原 DSH 可执行文件和原参数依次放入参数列表。例如原来使用 `dsh --profile acp` 时：

```text
node "/path/to/acp-launcher.js" -- /path/to/dsh --profile acp
```

客户端和看板需要使用同一 DSH_HOME。Windows 的 DSH Desktop 如果通过 `dsh.cmd` 启动，在 ACP 客户端的环境变量内设置 `ELECTRON_RUN_AS_NODE=1`，并将 `dsh.cmd` 展开为它调用的 `DeepSeek Harness.exe` 和后面的参数（包括 `--expose-internals` 及 `app.asar` 内的 CLI 路径）。源码构建或 npm 安装则可使用对应的 `node.exe` 和 DSH CLI 脚本路径。

改好后，从 ACP 客户端重新连接。客户端初始化成功即显示连接，发起请求时会话显示运行中，回复或取消完成后显示空闲。进程异常退出后，超过 12 秒未更新的状态会被忽略。

启动器原样转发 ACP 标准输入和输出，只在同一 DSH 数据目录内保存连接名称、版本、会话 ID 和运行状态，不保存请求正文或凭据。未使用启动器的独立进程仍可通过会话写锁与落盘事件观察会话活动。

## 看板读什么

| 列 | 来源 |
|---|---|
| 状态（运行中 / 空闲 / 离线） | 当前宿主的内存状态，或独立宿主的会话写锁和已持久化的回合事件 |
| 会话标题 | 当前宿主的 `sessionProjections`、已持久化事件的只读投影，或投影缓存 |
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

当前宿主提供 `ctx.acp` 时，看板按它的会话 ID 识别 ACP 来源，并显示该宿主的客户端信息。对其他宿主的持久化会话，仍用 `agentPreset == null` 推断来源，早期无 preset 的会话也可能出现在 ACP 列表中。

## 已知限制

- DSH 的 JSONL 会话只有一个写入宿主。看板可跨进程观察状态和已落盘的用量，但写入宿主仍由 DSH 管理。
- 独立宿主尚未落盘的会话和事件要等写入后才能显示。会话锁无法读取时，看板显示「状态未知」。
- ACP 的 `session/new` 不经过 Web 的 agent preset，因此 profile 里需要把基础工具行（`tool-fs`、`tool-fs-search`、`tool-todo`、`tool-skill`、`tool-web`）重新打开，否则模型只有 `working_directory`。
- ACP 会话不调 `attachSession`，所以它们落在「未分组」，不会自动进项目。
