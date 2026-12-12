import { useId, useState, type ReactNode } from 'react'
import { DownOutlined } from '@ant-design/icons'
import type { TeamChildTask, TeamMessage } from '../../mobile/team-room-feed'
import { MessageContent, MessageTextActions, type ChatMessage } from './ChatTranscript'
import { teamTaskProgress, teamTaskState } from './team-task-state'
import { useMessageSpeech } from './useMessageSpeech'
import { StepClock } from './StepClock'
import { useWorkbench } from '../../mobile/transport'
import { currentTeamStep } from './execution-steps'
import './execution-steps.css'

type Assignment = { task:TeamChildTask; reply:ChatMessage }

function ProcessDetails({children}:{children:ReactNode}) {
  const [open,setOpen]=useState(false)
  return <details open={open} onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>思考与工具</summary>
    {open && children}
  </details>
}

function Assignments({items}:{items:Assignment[]}) {
  const speech=useMessageSpeech(items.map(item=>item.reply))
  return <ul className="team-task-assignments">{items.map(({task,reply})=>
    <li key={task.id}>
      <div className="team-task-assignee">
        <strong>{task.agentName}</strong>
        {task.requestedRoleName && <span>按角色派单 · {task.requestedRoleName}</span>}
        <span data-state={task.status}>{teamTaskState(task.status,task.waitReason)}</span>
      </div>
      {task.input && <p className="team-task-input">{task.input}</p>}
      <MessageContent message={reply}/>
      {reply.text && reply.status!=='streaming' && reply.status!=='loading' &&
        <div className="vacp-message-actions team-task-actions"><MessageTextActions message={reply} speech={speech}/></div>}
    </li>)}</ul>
}

export function TeamTaskCard({message,items,process}:{
  message:TeamMessage; items:Assignment[]; process?:ReactNode
}) {
  const [open,setOpen]=useState(false)
  const id=useId()
  const {count,blocker}=teamTaskProgress(message.childTasks??[])
  const {compact}=useWorkbench()
  const running=message.agentStatus==='running' || message.agentStatus==='waiting'
  const step=compact && currentTeamStep(message)
  return <div className="team-task-card">
    <button type="button" className="team-task-toggle" onClick={()=>setOpen(!open)}
      aria-expanded={open} aria-controls={id}>
      <span className="team-task-summary">
        <strong>任务进度</strong>
        <span>{message.agentName??'Agent'}</span>
        <span data-state={message.agentStatus}>{teamTaskState(message.agentStatus,message.agentWaitReason)}</span>
        {count && <span>{count}</span>}
        {compact && running && <StepClock start={Date.parse(message.createdAt)} title="自提交任务起" running/>}
        {step && <small className="mw-step-label" title={step}>{step}</small>}
        {blocker && <small className="team-task-blocker">{blocker}</small>}
      </span>
      <DownOutlined aria-hidden/>
    </button>
    <div id={id} hidden={!open} className="team-task-details">
      {open && <>
        {process && <ProcessDetails>{process}</ProcessDetails>}
        {items.length>0 && <Assignments items={items}/>}
        <small className="team-task-id">任务 ID <code>{message.taskId}</code></small>
      </>}
    </div>
  </div>
}
