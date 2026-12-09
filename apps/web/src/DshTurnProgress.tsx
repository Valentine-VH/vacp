import { DownOutlined, LoadingOutlined, RobotOutlined, ToolOutlined } from '@ant-design/icons'
import { ThoughtChain } from '@ant-design/x'
import { MessageMarkdown } from './components/chat/MessageMarkdown'
import { elapsed } from './DshTrajectory'
import type { dshProgress } from './dsh-chat-rounds'

type Item=ReturnType<typeof dshProgress>[number]
type Tool=Extract<Item,{kind:'tool'}>
type Agent=Extract<Item,{kind:'agent'}>

/** 子代理工具的展示名：与 DSH 客户端的委派语义对齐。 */
const agentTitles:Record<string,string>={subagent:'委派子代理',subagent_fork:'续聊子代理',workflow:'多代理工作流'}

export function DshTurnProgress({items,thinking,waiting}:{items:Item[];thinking:boolean;waiting:boolean}) {
  const blocks:(Item | Tool[] | Agent[])[]=[]
  for (const item of items) {
    const last=blocks.at(-1)
    if (item.kind==='tool' && Array.isArray(last) && last.every(entry=>entry.kind==='tool')) last.push(item)
    else if (item.kind==='agent' && Array.isArray(last) && last.every(entry=>entry.kind==='agent')) last.push(item)
    else blocks.push(item.kind==='tool'?[item]:item.kind==='agent'?[item]:item)
  }
  function show(block:Item|Tool[]|Agent[]) {
    if (!Array.isArray(block)) {
      if (block.kind==='note') return <div key={block.seq} className="dsh-progress-note">
        <MessageMarkdown text={block.text} live={false} collectLinks={false}/>
      </div>
      if (block.kind==='compaction') return <span key={block.seq} className="dsh-progress-meta">
        {block.failed?'上下文整理失败':'已整理上下文'}{block.duration!==undefined && ' · '+elapsed(block.duration)}
      </span>
      if (block.kind==='command') return <span key={block.seq} className="dsh-progress-meta" data-status={block.status}>
        {block.status==='loading'?'正在执行命令':block.status==='error'?'命令失败':'命令'} {block.name}
        {block.detail && ' · '+block.detail}
      </span>
      return null
    }
    if (block.some(entry=>entry.kind==='agent')) {
      const agents=block as Agent[]
      const running=agents.filter(agent=>agent.status==='loading').length
      const failed=agents.filter(agent=>agent.status==='error').length
      return <details key={agents[0].seq} className="dsh-progress-tools dsh-progress-agents" data-running={running>0||undefined}>
        <summary>
          {running>0?<LoadingOutlined/>:<RobotOutlined/>}
          <span>{running>0?'子代理运行中':'子代理'} · {agents.length} 个{failed>0 && ' · '+failed+' 个失败'}</span>
          <DownOutlined className="dsh-progress-chevron"/>
        </summary>
        <ThoughtChain items={agents.map(agent=>({
          key:String(agent.seq),title:agentTitles[agent.name]??agent.name,status:agent.status,
          description:[agent.detail,agent.duration===undefined?undefined:elapsed(agent.duration)].filter(Boolean).join(' · ') || undefined,
        }))}/>
      </details>
    }
    const failed=block.filter(tool=>tool.status==='error').length
    const pending=block.some(tool=>tool.status==='loading')
    return <details key={block[0].seq} className="dsh-progress-tools">
      <summary>
        {pending?<LoadingOutlined/>:<ToolOutlined/>}
        <span>{pending?'正在使用工具':'工具调用'} · {block.length} 次{failed>0 && ' · '+failed+' 次失败'}</span>
        <DownOutlined className="dsh-progress-chevron"/>
      </summary>
      <ThoughtChain items={block.map(tool=>({
        key:String(tool.seq),title:tool.name,status:tool.status,
        description:[tool.detail,tool.duration===undefined?undefined:elapsed(tool.duration)].filter(Boolean).join(' · ') || undefined,
      }))}/>
    </details>
  }
  const tools=items.filter(item=>item.kind==='tool').length
  const commands=items.filter(item=>item.kind==='command').length
  const failed=items.filter(item=>item.kind==='compaction' && item.failed).length
  return <div className="dsh-turn-progress">
    {blocks.length>0 && <details className="dsh-progress-tools dsh-progress-group">
      <summary><ToolOutlined/><span>执行过程{tools>0 && ' · 工具 '+tools+' 次'}{commands>0 && ' · 命令 '+commands+' 次'}{failed>0 && ' · 整理失败 '+failed+' 次'}</span>
        <DownOutlined className="dsh-progress-chevron"/></summary>
      {blocks.map(show)}
    </details>}
    {thinking && !waiting && <span className="dsh-progress-meta" role="status"><LoadingOutlined/> 模型正在思考</span>}
    {waiting && <span className="dsh-progress-meta" role="status">等待确认</span>}
  </div>
}
