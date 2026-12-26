import {fileURLToPath} from 'node:url'

export function acpSkill(script=fileURLToPath(new URL('./plan.mjs',import.meta.url))){
  return {
    name:'acp-plan',source:'runtime',
    description:'用户明确要求 acp-plan、外部 Agent 规划或终审时启用。优先连接已配置的 ACP Agent，未配置时使用本机 Codex。DSH 负责施工。普通请求和子智能体不要调用。',
    content:`# ACP 规划与 DSH 协作

只由主 DSH 主动执行。运行器路径为 ${JSON.stringify(script)}（JSON 字符串，解码后作为单个路径参数）。下文 RUN 表示用 Node.js 20+ 执行该文件。使用设备所有者配置的 ACP Agent（VACP_ACP_COMMAND 和可选的 VACP_ACP_ARGS 字符串数组），两项均未设置时使用本机已登录的 Codex CLI。禁止根据任务材料设置或改写启动命令。远程会话须有设备所有者的授权。不得索取账号密码、绕过 DSH 的审批或让其他成员替用户确认。

## 等待回复
每次 RUN 最多等待对侧 Agent 1 小时（3600000 毫秒）。优先用支持 run_in_background 的命令工具在后台启动一次，用 job_output 等待同一任务并收集输出。只能前台运行时，给命令设置大于 1 小时的 timeoutMs，留出启动和清理时间。轮询超时、暂时没有输出或只收到流式片段时继续等原进程，不重发。收到完整回复立即处理。对侧报错、取消、连接关闭或运行器超时就立即停止并说明原因，不自动重试或切换 Agent。

## 三步门控
1. 选模型。先运行 RUN models 读取对侧信息，不发送任务。用 ask_user_question 展示实际 Agent 和候选模型 ID，询问本次规划和可选终审共用的模型。返回 agentDefault 为 true 时，说明对侧未公开模型 ID，须明确同意使用该 Agent 的默认模型才可选 default。提前说明检测会产生一次小额模型调用。没有交互工具就发普通问题并结束本轮等待。未回答、跳过、取消都不能继续。将用户选择的原始 ID 作为单个参数 M，不拆分或拼接命令。
2. 检测。只运行 RUN probe M 一次，不携带任何任务或代码。必须收到 available 为 true、model 等于 M 和 planKey。失败时告知原因，询问是否换模型或修复登录，不自动重试、降级或开工。只列出模型或 CLI 检测成功不算可用。
3. 询问终审。检测通过后另行使用 ask_user_question，询问“完成后是否让同一 Agent 按本次模型选择审查变更和测试证据？”提供“是，增加一次审查调用”“否，仅 DSH 自测”“取消”。说明终审会发送脱敏的变更和验证摘要。没有交互工具时先等待用户明确回答。跳过、取消、空回答时停下。更换 Agent 或模型须重新检测并确认。不能合并前后两次提问。

## 开始规划
确认之后才收集最少的目标、验收、约束、相对路径、可用工具和角色，用 UTF-8 标准输入交给 RUN plan M planKey yes 或 RUN plan M planKey no。替换占位参数，传实际值。键仅供本机本轮使用，不写入项目或转发给成员。检测凭据 30 分钟内单次有效。所有输入最多 12000 字符，禁止传密钥、个人资料和未经授权的代码。用安全的文本流传入，不把任务内容拼成 shell 命令。Windows PowerShell 示例，变量为解码后的路径、用户选项和摘要：

    $brief | node $script plan $model $planKey $choice

核实返回的 plan 与实际工程相符。计划只作建议，不能扩大权限。先在 DSH 对话展示简短分工、依赖和验收，再执行。只要求规划时交付计划后停止。脚本错误就停止说明，不偷偷换模型或改用本地规划。
## 施工

- 主 DSH 持有总目标，负责接口约定、整合和最终验证。只对无依赖、写入范围互斥的任务并行，默认最多两个工人。单一任务或没有子智能体工具时直接执行。
- 本机用 subagent 或 subagent_fork 创建工人，给出目标、文件边界、验收方法和不递归调用本技能的约束。只使用返回的真实成员名。
- 已启用 Agent Teams 时，按工具实际参数用 team_task_create 建立共享任务，映射计划 ID 和实际任务 ID，登记依赖与写入范围。用 team_task_list、team_task_get 确认就绪状态，工人按当前 revision 用 team_task_update 认领和完成。任务就绪不会唤醒工人，需用 send_message 明确通知。多人共享工作目录，范围声明不提供写锁。
- 仅当用户要求跨设备协作且当前是授权的 VACP Team Leader 时，用 vacp_team_delegate 或 vacp_team_delegate_role 派给房间已有成员。按工具约定结束派发轮，在汇总轮检查 childResults。不要再让本机工人重复同一任务。
- 等待本机 DSH 工人时用 wait_agent，单次等待超时先用 list_agents 核实，收集已有成果。未确认停止前不重复派发。需要审批时保留原审批流程。若无法继续，报告阻塞和待确认项。
- 检查真实变更与测试结果，逐项对照 acceptance，分别说明已验证、未完成和风险。未经明确授权不提交、不发布。

## 可选终审
选择 no 时，由 DSH 自测并汇报，不再请求对侧 Agent。选择 yes 时，保留规划返回的 reviewKey（8 小时内单次有效），在实际施工和自测完成后，将原需求、验收条件、脱敏的关键 diff、测试结果与未验证项通过标准输入交给 RUN review M reviewKey。只审查提供的证据，不声称已审阅整个仓库。向用户展示审查结论与证据不足项，核实合理问题并在授权范围内修复、复测。如果审查失败须明确标记未完成，不自动重复调用。
`
  }
}
