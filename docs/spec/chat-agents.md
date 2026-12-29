# VACP Chat 的 Agent 接入

在 Web 或移动端打开 Chat，按「全部 / VAH / DSH」筛选，然后选择设备和工作区。相同主机名、别名或会话编号不代表同一条连接。切换设备只改变当前查看的会话，消息和历史保留在原宿主上。

| 能力 | VAH | DSH |
| --- | --- | --- |
| 接入 | 在「VACP 账号 → 对话同步」选择工作区 | 在「VACP → Chat / Team 授权」共享工作区 |
| 可见范围 | 本人主动同步的工作区 | 本人及已授权的空间成员 |
| 新建与续聊 | 分别检查默认模型和会话读写权限 | 检查对应工作区的创建与操作授权 |
| 发送 | 每条最多 16,000 字符，等待当前回复结束 | 每条最多 32,000 字符，生成期间可排队 |
| 附件和子会话 | 当前同步协议不提供 | 取决于插件能力、会话权限和服务端设置 |
| Team 执行 | 无 | 由设备所有者单独授权 |

## 接口与兼容性

- 新客户端使用 `/api/v1/agent-conversations` 和 `/api/v1/workspaces/:workspace/agent-conversations`。移动端在 `/api/v1/mobile/app/` 下访问相同资源。旧的 `dsh-conversations` 路径共用同一控制器、会话标识、授权和去重逻辑。
- `GET …/devices` 返回登录与实例组成的路由 ID、`plugin`、`capabilities` 和已授权的工作区。能力描述用于界面展示。服务端对每个请求独立检查账号、实例、工作区与会话权限。
- 连接入口为 `/api/v1/agent-connector/ws`，原 `/api/v1/dsh-connector/ws` 继续可用。连接通过 hello 中的 `plugin` 区分，缺省值兼容旧 DSH，未知值会被拒绝。VAH 需要专属凭据和实例 ID。
- 部署时先更新 VACP 服务端，再发布 Web 和 Android。VAH 的 VACP 插件 B4 在工作区响应含 `X-VACP-Agent-Connector: 1` 时使用新入口，旧服务仍走原入口。原有配对证书、加密通道、草稿、已读位置和收藏沿用现有设置。
