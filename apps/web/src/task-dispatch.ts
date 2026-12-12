import type { TeamMessage } from './mobile/team-room-feed'

type Agent={id:string;name:string;nodeId:string;dsh:boolean;ownDevice:boolean;online:boolean;duty:string}
type Model={alias:string;isDefault:boolean}
type Change={name:string;status:'added'|'deleted'|'modified';diff?:string}
export type GitReport={base:string;head?:string;branch?:string;files:Change[];skipped:number;truncated:boolean;incomplete:boolean}
type GitSummary=Omit<GitReport,'files'> & {fileCount:number;files?:never}
export type Report={id:string;agentId:string;mode?:'worktree'|'diff'|null;parallel:boolean;report:GitReport|GitSummary|null}
export type ExecutionInfo={agents:Agent[];models:Model[];reports:Report[];requestedModel?:string|null}
export type HistoryInfo=ExecutionInfo & {loadReport:(id:string)=>Promise<GitReport>}
export type DispatchTask=ExecutionInfo & {agentId:string;status:string;messages:TeamMessage[]}

export function parallelChoices(agents:Agent[],primary?:Agent) {
  if (!primary?.ownDevice || primary.duty==='reviewer') return []
  return agents.filter(a=>a.nodeId===primary.nodeId && a.ownDevice && a.duty!=='reviewer' && a.id!==primary.id)
}

// Only the latest round can supply defaults. A branch belongs to a task and
// member together, even when the member used to be one of several workers.
export function previousDispatch(task:DispatchTask) {
  const last=task.messages.at(-1)
  const root=task.reports.find(r=>r.id===last?.taskId)
  const isolated=root?.parallel || root?.mode==='worktree'
  const primary=task.agents.find(a=>a.id===task.agentId)
  const choices=parallelChoices(task.agents,primary)
  const peers:string[]=[]
  const instructions:Record<string,string>={}
  const workers:{name:string;branch?:string}[]=[]
  if (root?.parallel && last) {
    const prefix=last.body+'\n\n你的分工\n'
    for (const child of last.childTasks) {
      const report=task.reports.find(r=>r.id===child.id)
      workers.push({name:child.agentName,branch:report?.report?.branch})
      if (!report?.agentId) continue
      if (choices.some(a=>a.id===report.agentId)) peers.push(report.agentId)
      if (child.input?.startsWith(prefix)) instructions[report.agentId]=child.input.slice(prefix.length)
    }
  } else if (last && isolated) {
    workers.push({name:last.agentName||'原执行者',branch:root?.report?.branch})
  }
  const mode=!primary?.ownDevice?'off':peers.length?'parallel':isolated?'worktree':root?.mode??'off'
  // Keep implicit defaults implicit. An explicit alias starts a separate DSH session.
  const model=task.models.find(m=>m.alias===task.requestedModel)?.alias
  return {mode,model,peers,instructions,workers,isolated,last,missingPeers:!!root?.parallel && peers.length+1<workers.length}
}
