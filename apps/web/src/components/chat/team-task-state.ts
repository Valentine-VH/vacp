import type { TeamChildTask, TeamMessage } from '../../mobile/team-room-feed'

const labels: Record<string,string> = {
  running:'执行中', queued:'等待派发', offline:'等待设备上线', waiting:'等待分工结果',
  succeeded:'已完成', expired:'等待超时，未执行', failed:'执行失败', unknown:'执行结果待核对',
}

export function teamTaskState(status:string|null, waitReason?:'host_busy'|null) {
  if (status==='queued' && waitReason==='host_busy') return '宿主忙，正在排队'
  return status ? labels[status] ?? status : '等待派发'
}

export function teamTaskProgress(children:readonly TeamChildTask[]) {
  const succeeded=children.filter(task=>task.status==='succeeded').length
  // Put a result requiring attention ahead of a routine wait.
  const blocker=children.find(task=>task.status==='failed') ??
    children.find(task=>['unknown','expired'].includes(task.status)) ??
    children.find(task=>task.status==='offline' || (task.status==='queued' && task.waitReason==='host_busy'))
  return {
    count:children.length ? `分工完成 ${succeeded}/${children.length}` : '',
    blocker:blocker ? `${blocker.agentName} · ${teamTaskState(blocker.status,blocker.waitReason)}` : '',
  }
}

/** 只用任务变化触发列表刷新，状态以服务端为准。流式草稿、普通聊天或加载更早的已结束任务不触发刷新。 */
export function teamActivityRevision(messages: readonly TeamMessage[]) {
  let latest: TeamMessage | undefined
  let running = false
  for (const message of messages) {
    if (message.agentStatus != null || message.childTasks.length) latest = message
    if (message.agentStatus === 'running' || message.childTasks.some(child => child.status === 'running')) running = true
  }
  return JSON.stringify([running, latest?.id, latest?.agentStatus, latest?.childTasks.map(child => child.status)])
}
