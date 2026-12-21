import type { Subagent } from './dsh-subagents'

export const lanes = [
  {id:'turn',label:'整轮'},
  {id:'input',label:'输入'},
  {id:'model',label:'模型'},
  {id:'tool',label:'工具'},
  {id:'wait',label:'等待消息'},
  {id:'subagent',label:'子 Agent'},
  {id:'context',label:'上下文'},
] as const
export type Lane = typeof lanes[number]['id']
const kinds = {
  'user/message':['input','用户消息'], 'turn/start':['turn','开始回复'], 'turn/end':['turn','回复结束'],
  'step/start':['model','开始步骤'], 'step/end':['model','步骤结束'], 'request/header':['model','请求模型'],
  'assistant/message':['model','助手回复'],
  'tool/call':['tool','调用工具'], 'tool/result':['tool','工具返回'],
  'command/run':['tool','执行命令'], 'command/done':['tool','命令结束'],
  'context/update':['context','上下文更新'], 'compaction/start':['context','开始压缩'],
  'compaction/end':['context','压缩结束'],
} as const satisfies Record<string,readonly [Lane,string]>
export type TraceEntry = {
  seq:number;time:number;type:keyof typeof kinds;turn?:number;step?:number;name?:string;result?:string;detail?:string;callId?:string;compactionId?:string
}
export type TraceMessage = {seq:number;text:string}

function sameStep(start:TraceEntry,turn?:number,step?:number) {
  return (start.turn===undefined || turn===undefined || start.turn===turn) &&
    (start.step===undefined || step===undefined || start.step===step)
}

export function toTraceRows(trace:TraceEntry[],messages:TraceMessage[]) {
  const messageText=new Map(messages.map(message=>[message.seq,message.text]))
  const calls=new Map<string,TraceEntry>()
  const compactions=new Map<string,TraceEntry>()
  const commands:TraceEntry[]=[]
  const turns=new Map<number,TraceEntry>()
  let turn:number|undefined, step:TraceEntry|undefined, request:TraceEntry|undefined, modelName:string|undefined
  return [...trace].sort((a,b)=>a.seq-b.seq).map(entry=>{
    if (entry.turn!==undefined) turn=entry.turn
    const [kind,title]=kinds[entry.type]
    let start:TraceEntry|undefined
    let name=entry.name
    switch (entry.type) {
      case 'turn/start':
        if (turn!==undefined) turns.set(turn,entry)
        step=request=undefined
        break
      case 'turn/end':
        if (turn!==undefined) {
          start=turns.get(turn)
          turns.delete(turn)
        }
        step=request=undefined
        break
      case 'step/start':
        step=entry
        request=undefined
        break
      case 'step/end':
        step=request=undefined
        break
      case 'request/header':
        request={...entry,turn,step:entry.step??step?.step}
        modelName=entry.name
        break
      case 'assistant/message': {
        // DSH writes a request header only when starting or changing a request
        // series. Later steps still have a model phase, ending before tool calls.
        const candidate=request??step
        if (candidate && sameStep(candidate,turn,entry.step)) {
          start=candidate
          name??=modelName
        }
        step=request=undefined
        break
      }
      case 'tool/call':
        if (entry.callId) calls.set(entry.callId,{...entry,turn})
        break
      case 'tool/result': {
        const call=entry.callId && calls.get(entry.callId)
        if (call && entry.callId && sameStep(call,turn,entry.step)) {
          start=call
          name=call.name??name
          calls.delete(entry.callId)
        }
        break
      }
      case 'command/run':
        commands.push({...entry,turn})
        break
      case 'command/done': {
        // DSH can omit the command name on completion.
        const run=[...commands].reverse().find(item=>(!name || item.name===name) && sameStep(item,turn,entry.step))
        if (run) {
          start=run
          name??=run.name
          commands.splice(commands.indexOf(run),1)
        }
        break
      }
      case 'compaction/start':
        if (entry.compactionId) compactions.set(entry.compactionId,entry)
        break
      case 'compaction/end':
        if (entry.compactionId) {
          start=compactions.get(entry.compactionId)
          compactions.delete(entry.compactionId)
        }
        break
    }
    const duration=start && entry.time>=start.time ? entry.time-start.time : undefined
    const wait=kind==='tool' && name==='wait_agent' && (entry.type==='tool/call' || entry.type==='tool/result')
    const row={...entry,turn,lane:(wait?'wait':kind) as Lane,label:wait?(entry.type==='tool/call'?'等待消息':'等待结束'):title,
      name,duration,startSeq:duration!==undefined?start?.seq:undefined,
      text:messageText.get(entry.seq)?.replace(/\s+/g,' ').trim().slice(0,500)}
    if (entry.type==='turn/end') turn=undefined
    return row
  })
}

type NativeRow=ReturnType<typeof toTraceRows>[number]
export type TraceRow=Omit<NativeRow,'type'> & {
  type:TraceEntry['type']|'subagent/start'|'subagent/end'
  live?:boolean
  through?:number
}

const spanNames:Partial<Record<TraceRow['type'],string>>={
  'turn/end':'整轮回复','assistant/message':'模型生成','tool/result':'工具调用',
  'command/done':'执行命令','compaction/end':'上下文压缩','subagent/end':'子 Agent',
}

// Keep the parent log untouched. Child turn numbers are local to a different
// session, so use actual timestamps to place them against the parent's turns.
export function agentEvents(rows:NativeRow[],agents:Subagent[],now?:number,round?:number):TraceRow[] {
  const windows=new Map<number,{start:number;end:number}>()
  for (const row of rows) if (row.turn!==undefined) {
    const previous=windows.get(row.turn)
    windows.set(row.turn,{start:previous?.start??row.time,end:row.time})
  }
  const last=rows.at(-1)
  if (last?.turn!==undefined && last.type!=='turn/end' && now!==undefined)
    windows.get(last.turn)!.end=Math.max(last.time,now)
  const periods=[...windows].filter(([turn])=>round===undefined || turn===round)
  const events:TraceRow[]=[]
  agents.forEach((agent,index)=>{
    if (agent.status==='external' || agent.status==='unavailable') return
    agent.runs?.forEach((run,part)=>{
      const {start}=run
      const end=run.live && now!==undefined ? Math.max(run.end,now) : run.end
      if (end<start || end<(rows[0]?.time??0)) return
      const turn=periods.find(([,range])=>range.start<=end && range.end>=start)?.[0]
      if (round!==undefined && turn===undefined) return
      // Native seqs are nonnegative; reserve a separate pair of keys per run.
      const seq=-(index*16+part)*2-1
      const name=agent.name || agent.label || agent.id
      const detail=[agent.label!==name && agent.label,run.turn!=null && '子会话第 '+run.turn+' 轮'].filter(Boolean).join(' · ')
      const shared={turn,name,detail,lane:'subagent' as const,text:undefined}
      events.push({...shared,seq,type:'subagent/start',label:'子 Agent 开始',time:start,
        startSeq:undefined,duration:undefined,live:run.live,through:run.live?end:undefined})
      if (!run.live) events.push({...shared,seq:seq-1,type:'subagent/end',label:'子 Agent 结束',time:end,
        startSeq:seq,duration:end-start})
    })
  })
  return events
}

// Retain both sides for search and detail. Missing, inverted and point-only
// events belong to the event view, never to a made-up duration.
export function timedRows(rows:TraceRow[],now?:number,parentRunning=false) {
  const bySeq=new Map(rows.map(row=>[row.seq,row]))
  const paired=new Set(rows.map(row=>row.startSeq))
  return rows.flatMap(row=>{
    const waiting=parentRunning && row.lane==='wait' && row.type==='tool/call' && row.callId &&
      !paired.has(row.seq) && !rows.some(next=>next.seq>row.seq && ['turn/end','step/end','turn/start'].includes(next.type))
    const live=!!(row.live || waiting)
    const start=live ? row : row.startSeq!==undefined && bySeq.get(row.startSeq)
    const end=live ? row.through??now : row.time
    if (!start || end===undefined || end<start.time || (!live && row.duration===undefined)) return []
    return [{...row,time:end,live,duration:end-start.time,startTime:start.time,
      label:row.lane==='wait'?'等待消息':row.lane==='subagent'?'子 Agent':spanNames[row.type]??row.label,
      detail:row.detail??start.detail,includesPreparation:start.type==='step/start',
      eventNames:start.label+' '+row.label}]
  }).sort((a,b)=>b.duration-a.duration || a.startTime-b.startTime || a.seq-b.seq)
}

export type TimedRow=ReturnType<typeof timedRows>[number]
