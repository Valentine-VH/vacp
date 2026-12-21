import { ClockCircleOutlined, DisconnectOutlined, DownOutlined, LoadingOutlined, RobotOutlined, ToolOutlined } from '@ant-design/icons'
import { ThoughtChain } from '@ant-design/x'
import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { StepClock } from './components/chat/StepClock'
import { elapsed } from './DshTrajectory'
import { sameProgress, stepTitle, turnSummary, type Step as Item, type TurnProgress as Progress } from './components/chat/execution-steps'
import './components/chat/execution-steps.css'

type Tool=Extract<Item,{kind:'tool'}>
type Agent=Extract<Item,{kind:'agent'}>

/** 桌面流式推理自动展开并滚到尾部，移动端默认折叠。 */
export function DshReasoning({text,streaming,compact}:{text:string;streaming:boolean;compact:boolean}) {
  const [open,setOpen]=useState(false)
  const body=useRef<HTMLPreElement>(null)
  const seen=useRef('')
  useEffect(()=>{
    if (!compact && streaming && !seen.current && text) setOpen(true)
    seen.current=text
  },[text,streaming,compact])
  useEffect(()=>{
    if (open && streaming && body.current) body.current.scrollTop=body.current.scrollHeight
  },[text,open,streaming])
  return <details className="dsh-reasoning" data-compact={compact || undefined} open={open}
    onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><span>思考过程</span>{streaming && <em role="status">生成中</em>}</summary>
    {open && <pre ref={body}>{text}</pre>}
  </details>
}

// Native details alone hides its contents visually but still mounts every
// ThoughtChain. Only build the selected part of the trace when opened.
function Fold({className,children,summary,running,compact}:{
  className?:string;children:()=>ReactNode;summary:ReactNode;running?:boolean;compact?:boolean
}) {
  const [open,setOpen]=useState(false)
  return <details open={open} onToggle={event=>setOpen(event.currentTarget.open)}
    className={'dsh-progress-tools'+(className?' '+className:'')} data-running={running || undefined}>
    <summary className={compact?'mw-step-head':undefined}>{summary}<DownOutlined className="dsh-progress-chevron" aria-hidden/></summary>
    {open && children()}
  </details>
}

function CompactProgress(props:Progress) {
  const {items,waiting,paused,running=false,start,end}=props
  const {label,failures}=turnSummary(props)
  const live=running && !waiting && !paused
  const summary=<>
    {waiting?<ClockCircleOutlined aria-hidden/>:paused?<DisconnectOutlined aria-hidden/>:
      live?<LoadingOutlined aria-hidden/>:<ToolOutlined aria-hidden/>}
    <span className="mw-step-label" title={label} role={running || paused?'status':undefined}>{label}</span>
    {failures>0 && <span className="mw-step-errors">{failures} 次失败</span>}
    {!paused && <StepClock start={start} end={end} running={running}/>}
  </>
  if(!items.length)return <div className="mw-step-head">{summary}</div>
  return <Fold className="mw-step" compact summary={summary}>{()=><ThoughtChain items={items.map(item=>{
    const status=item.kind==='compaction'?(item.failed?'error':'success'):item.status==='loading' && !live?undefined:item.status
    const state=status==='error'?'失败':!status?(waiting || paused?label:'未收到结果'):undefined
    const detail='detail' in item?item.detail:undefined
    const time='duration' in item && item.duration!=null?elapsed(item.duration):undefined
    return {key:item.kind+'-'+item.seq,title:stepTitle(item),status,description:[state,detail,time].filter(Boolean).join(' · ')||undefined}
  })}/>}</Fold>
}

export const DshTurnProgress=memo(function DshTurnProgress(props:Progress) {
  const {items,thinking,waiting}=props
  if(props.compact)return <CompactProgress {...props}/>
  const blocks:(Item | Tool[])[]=[]
  for (const item of items) {
    const last=blocks.at(-1)
    if (item.kind==='agent') continue
    if (item.kind==='tool' && Array.isArray(last)) last.push(item)
    else blocks.push(item.kind==='tool'?[item]:item)
  }
  function show(block:Item|Tool[]|Agent[]) {
    if (!Array.isArray(block)) {
      if (block.kind==='wait') return <span key={block.seq} className="dsh-progress-meta" data-status={block.status}>
        {block.status==='loading'?<LoadingOutlined/>:<ClockCircleOutlined/>} 等待消息
        {block.duration!==undefined && ' · '+elapsed(block.duration)}{block.status==='error' && ' · 失败'}
      </span>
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
      return <Fold key={agents[0].seq} className="dsh-progress-agents" running={running>0} summary={<>
          {running>0?<LoadingOutlined/>:<RobotOutlined/>}
          <span>子代理 · {agents.length} 次调用{running>0 && ' · '+running+' 次执行中'}{failed>0 && ' · '+failed+' 次失败'}</span>
        </>}>
        {()=><ThoughtChain items={agents.map(agent=>({
          key:String(agent.seq),title:stepTitle(agent),status:agent.status,
          description:[agent.status==='loading'?'执行中':agent.status==='error'?'失败':agent.status==='success'?'已完成':'未收到结果',
            agent.detail,agent.duration===undefined?undefined:elapsed(agent.duration)].filter(Boolean).join(' · '),
        }))}/>}
      </Fold>
    }
    const failed=block.filter(tool=>tool.status==='error').length
    const pending=block.some(tool=>tool.status==='loading')
    return <Fold key={block[0].seq} summary={<>
        {pending?<LoadingOutlined/>:<ToolOutlined/>}
        <span>{pending?'正在使用工具':'工具调用'} · {block.length} 次{failed>0 && ' · '+failed+' 次失败'}</span>
      </>}>
      {()=><ThoughtChain items={block.map(tool=>({
        key:String(tool.seq),title:tool.name,status:tool.status,
        description:[tool.detail,tool.duration===undefined?undefined:elapsed(tool.duration)].filter(Boolean).join(' · ') || undefined,
      }))}/>}
    </Fold>
  }
  const agents=items.filter((item):item is Agent=>item.kind==='agent')
  const tools=items.filter(item=>item.kind==='tool').length
  const commands=items.filter(item=>item.kind==='command').length
  const awaitingMessage=props.running && !waiting && !props.paused &&
    items.some(item=>item.kind==='wait' && item.status==='loading')
  const failed=items.filter(item=>item.kind==='compaction' && item.failed).length
  return <div className="dsh-turn-progress">
    {agents.length>0 && show(agents)}
    {blocks.length>0 && <Fold className="dsh-progress-group" summary={<>
      {awaitingMessage?<ClockCircleOutlined/>:<ToolOutlined/>}
      <span>{awaitingMessage?'等待消息':'执行过程'}{tools>0 && ' · 工具 '+tools+' 次'}{commands>0 && ' · 命令 '+commands+' 次'}{failed>0 && ' · 整理失败 '+failed+' 次'}</span>
    </>}>{()=>blocks.map(show)}</Fold>}
    {thinking && !waiting && <span className="dsh-progress-meta" role="status"><LoadingOutlined/> 模型正在思考</span>}
    {waiting && <span className="dsh-progress-meta" role="status">等待确认</span>}
  </div>
},sameProgress)
