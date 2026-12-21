import type { RoundMessage } from '../../dsh-chat-rounds'
import type { Step } from './execution-steps'
import type { TeamProcess } from '../../mobile/team-room-feed'

export type Activity = {
  seq:number
  kind:'read'|'search'|'edit'|'command'|'agent'|'thinking'|'progress'|'tool'|'wait'|'compaction'
  title:string
  detail?:string
  status?:'loading'|'error'|'success'
  duration?:number
}

function tool(seq:number,name:string,detail?:string):Activity {
  const key=name.trim().toLowerCase().replaceAll('-','_')
  const match=(kind:Activity['kind'],title:string)=>({seq,kind,title,detail})
  switch(key){
    case 'read':case 'read_file':case 'read_files':return match('read','读取文件')
    case 'grep':case 'rg':case 'search':case 'search_content':return match('search','搜索文件内容')
    case 'glob':case 'find':case 'list':case 'ls':return match('search','查找文件')
    case 'edit':case 'apply_patch':case 'edit_file':case 'replace':return match('edit','编辑文件')
    case 'write':case 'write_file':return match('edit','写入文件')
    case 'shell':case 'exec':case 'bash':case 'run_command':case 'powershell':return match('command','运行命令')
    case 'subagent':case 'subagent_fork':case 'workflow':return match('agent','委派任务')
    case 'wait_agent':return match('wait','等待子任务')
    default:return match('tool',key.startsWith('mcp')?'MCP · '+name:'调用工具 · '+name)
  }
}

export function chatTimeline(replies:RoundMessage[],steps:Step[],active:boolean,firstTrace?:number) {
  const events:Activity[]=steps.map(step=>{
    if(step.kind==='compaction')return {seq:step.seq,kind:step.kind,title:'整理上下文',status:step.failed?'error':'success',duration:step.duration}
    const action=step.kind==='command'?{seq:step.seq,kind:'command' as const,title:'运行命令',detail:[step.name,step.detail].filter(Boolean).join(' ')}
      :tool(step.seq,step.name,step.detail)
    return {...action,status:step.status,duration:'duration' in step?step.duration:undefined}
  })
  const body:string[]=[]
  const last=replies.filter(reply=>reply.text.trim()).at(-1)
  for(const reply of replies){
    if(reply.reasoning?.trim() || reply.thinking)events.push({seq:reply.seq,kind:'thinking',title:'思考',detail:reply.reasoning})
    // Older pages can predate the live trace. Never duplicate a call in the overlapping window.
    if(reply.seq<(firstTrace??(steps.length?-Infinity:Infinity))-1){
      reply.toolCalls?.forEach((call,index)=>events.push(tool(reply.seq+(index+1)/((reply.toolCalls?.length??0)+1),call.name,call.detail)))
    }
    if(!reply.text.trim())continue
    // Keep partial output and the last readable reply after an interruption.
    const shortUpdate=reply.text.length<=180 && !/[\r\n]|\]\(|```/.test(reply.text)
    if(shortUpdate && reply.tools && !reply.outputLimited && (active || reply!==last))
      events.push({seq:reply.seq,kind:'progress',title:'进度',detail:reply.text})
    else body.push(reply.text)
  }
  events.sort((a,b)=>a.seq-b.seq)
  return {events,body:body.join('\n\n')}
}

export function teamTimeline(steps:TeamProcess):Activity[] {
  return steps.map(({kind,text},seq)=>kind==='tool'?tool(seq,text):kind==='thinking'
    ? {kind,seq,title:'思考'} : {kind,seq,title:'进度',detail:text})
}

export function groupActivities(items:Activity[]) {
  const groups:Activity[][]=[]
  for(const item of items){
    const last=groups.at(-1)
    if(last && (item.kind==='read' || item.kind==='search') && last[0].title===item.title &&
        item.status!=='error' && last[0].status!=='error')last.push(item)
    else groups.push([item])
  }
  return groups
}
