import { useId, useState, type ReactNode } from 'react'
import { DownOutlined } from '@ant-design/icons'
import type { TeamChildTask, TeamMessage } from '../../mobile/team-room-feed'
import { MessageContent, MessageTextActions, type ChatMessage } from './ChatTranscript'
import { teamTaskProgress, teamTaskState } from './team-task-state'
import { useMessageSpeech } from './useMessageSpeech'

type Assignment = { task:TeamChildTask; reply:ChatMessage }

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
  return <div className="team-task-card">
    <button type="button" className="team-task-toggle" onClick={()=>setOpen(!open)}
      aria-expanded={open} aria-controls={id}>
      <span className="team-task-summary">
        <strong>任务进度</strong>
        <span>{message.agentName??'Agent'}</span>
        <span data-state={message.agentStatus}>{teamTaskState(message.agentStatus,message.agentWaitReason)}</span>
        {count && <span>{count}</span>}
        {blocker && <small>{blocker}</small>}
      </span>
      <DownOutlined aria-hidden/>
    </button>
    <div id={id} hidden={!open} className="team-task-details">
      {open && <>
        {process && <details><summary>思考与工具</summary>{process}</details>}
        {items.length>0 && <Assignments items={items}/>}
        <small className="team-task-id">任务 ID <code>{message.taskId}</code></small>
      </>}
    </div>
  </div>
}
