import type {dshProgress} from '../../dsh-chat-rounds'
import type {TeamMessage,TeamProcess} from '../../mobile/team-room-feed'

export type Step=ReturnType<typeof dshProgress>[number]
export type TurnProgress={
  items:Step[];thinking:boolean;waiting:boolean;paused?:boolean;compact?:boolean;running?:boolean;start?:number;end?:number
}
const agentTitles:Record<string,string>={subagent:'委派子代理',subagent_fork:'续聊子代理',workflow:'多代理工作流'}

export function stepTitle(item:Step) {
  if(item.kind==='wait')return '等待消息'
  if(item.kind==='compaction')return item.failed?'上下文整理失败':'已整理上下文'
  if(item.kind==='agent')return agentTitles[item.name]??item.name
  return (item.kind==='command'?'执行命令 · ':'调用工具 · ')+item.name
}

export function turnSummary({items,thinking,waiting,paused,running}:TurnProgress) {
  let failures=0
  let active:Step|undefined
  for(const item of items){
    if(item.kind==='compaction'?item.failed:item.status==='error')failures++
    if(item.kind!=='compaction' && item.status==='loading' && (!active || active.seq<item.seq))active=item
  }
  // A pending confirmation or a disconnected device takes precedence over
  // the last reported tool, which could still be marked as running.
  const label=waiting?'等待确认':paused?'等待重新连接':running?
    (active?stepTitle(active):thinking?'正在思考':'正在生成回复'):'执行过程 · '+items.length+' 步'
  return {label,failures}
}

// Streaming text rebuilds the parent transcript even when the trace has not
// changed. Compare only trace fields that are rendered in the disclosure.
export function sameProgress(a:TurnProgress,b:TurnProgress) {
  if(a.running!==b.running || a.waiting!==b.waiting || a.paused!==b.paused || a.thinking!==b.thinking ||
     a.start!==b.start || a.end!==b.end || a.compact!==b.compact)return false
  return a.items===b.items || (a.items.length===b.items.length && a.items.every((item,index)=>{
    const other=b.items[index]
    if(item===other)return true
    if(item.seq!==other.seq || item.kind!==other.kind)return false
    if(item.kind==='compaction' || other.kind==='compaction')return item.kind==='compaction' &&
      other.kind==='compaction' && item.failed===other.failed && item.duration===other.duration
    return item.status===other.status && item.name===other.name && item.detail===other.detail &&
      (item.kind==='command' || other.kind==='command' || item.duration===other.duration)
  }))
}

function teamStep(process?:TeamProcess|null,draft?:string|null) {
  if(draft)return '正在生成回复'
  const step=process?.at(-1)
  if(!step)return ''
  if(step.kind==='thinking')return '正在思考'
  const text=step.text.trim().replace(/\s+/g,' ').slice(0,80)
  if(!text)return ''
  return step.kind==='tool'?'调用工具 · '+text:text
}

export function currentTeamStep(message:TeamMessage) {
  if(message.agentStatus==='running')return teamStep(message.agentProcess,message.agentDraft)
  if(message.agentStatus!=='waiting')return ''
  const workers=message.childTasks?.filter(task=>task.status==='running')
  if(!workers?.length)return ''
  if(workers.length>1)return workers.length+' 个分工执行中'
  const worker=workers[0]
  return worker.agentName+' · '+(teamStep(worker.process,worker.draft)||'执行中')
}
