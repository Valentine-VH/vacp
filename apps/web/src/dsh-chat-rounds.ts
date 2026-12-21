export type TokenUsage = {inputTokens?:number;outputTokens?:number;reasoningTokens?:number;cacheReadTokens?:number;cacheWriteTokens?:number}
export type DshCommand = {name:string;description:string;hint?:string}
export type RoundMessage = {seq:number;role:'user'|'assistant';text:string;turn?:number;tools?:boolean;thinking?:boolean;outputLimited?:boolean
  reasoning?:string;toolCalls?:{name:string;detail?:string}[];usage?:TokenUsage}
type RoundEvent = {seq:number;type:string;turn?:number}
type ProgressEvent = RoundEvent & {callId?:string;name?:string;detail?:string;duration?:number;result?:string}
type ProgressItem = {kind:'tool';seq:number;name:string;detail?:string;duration?:number;status?:'loading'|'error'|'success'} |
  {kind:'wait';seq:number;name:string;detail?:string;duration?:number;status?:'loading'|'error'|'success'} |
  {kind:'agent';seq:number;name:string;detail?:string;duration?:number;status?:'loading'|'error'|'success'} |
  {kind:'command';seq:number;name:string;detail?:string;status?:'loading'|'error'|'success'} |
  {kind:'compaction';seq:number;duration?:number;failed:boolean}

/** 子代理类工具：DSH 的 subagent / subagent_fork / workflow，展示上与普通工具区分。 */
const agentTools=new Set(['subagent','subagent_fork','workflow'])
export function progressKind(name:string):'wait'|'agent'|'tool' {
  return name==='wait_agent'?'wait':agentTools.has(name)?'agent':'tool'
}

// 已开始输出正文时，同一轮保留的推理片段和快照中的 thinking 标记不再代表当前阶段。
export function dshThinking(active:boolean,reported:boolean,draft:string,reasoning:string) {
  return active && !draft && (reported || Boolean(reasoning))
}

function fillToolDetails(items:ProgressItem[],replies:readonly RoundMessage[],rows:readonly ProgressEvent[]) {
  // 轨迹只保留最近 80 条。若回复与窗口之间有空档，无法断定同名工具已执行几次。
  // 恰好紧邻窗口的回复仍可用，序号之间不可能再有一次调用。
  let first=Infinity
  const sources=new Map<number,RoundMessage['toolCalls']>()
  const calls=new Set<number>()
  for (const row of rows) {
    first=Math.min(first,row.seq)
    if (row.type==='tool/call') calls.add(row.seq)
    if (row.type==='assistant/message') sources.set(row.seq,undefined)
  }
  for (const reply of replies) if (reply.seq>=first-1) sources.set(reply.seq,reply.toolCalls)
  const ordered=[...sources].sort(([a],[b])=>a-b)
  let next=0
  const details=new Map<string,{next:number;values:(string|undefined)[]}>()
  for (const item of items) {
    if ((item.kind!=='tool' && item.kind!=='agent') || !calls.has(item.seq)) continue
    // 每条助手消息独立配对。消息未到、参数缺失、trace 已给出详情都要保留对应位置。
    while (next<ordered.length && ordered[next][0]<item.seq) {
      details.clear()
      for (const call of ordered[next++][1]??[]) {
        const queue=details.get(call.name)
        if (queue) queue.values.push(call.detail)
        else details.set(call.name,{next:0,values:[call.detail]})
      }
    }
    const queue=details.get(item.name)
    if (queue) {
      const detail=queue.values[queue.next++]
      item.detail??=detail
    }
  }
}

export function dshProgress(replies:readonly RoundMessage[],rows:readonly ProgressEvent[],active:boolean) {
  const items:ProgressItem[]=[]
  if (!rows.length) return items
  const calls=new Map(rows.filter(row=>row.type==='tool/call' && row.callId).map(row=>[row.callId,row]))
  const completed=new Set(rows.filter(row=>row.type==='tool/result' && row.callId).map(row=>row.callId))
  const commandRuns:{item:Extract<ProgressItem,{kind:'command'}>;name:string}[]=[]
  for (const row of rows) {
    if (row.type==='compaction/end') {
      items.push({kind:'compaction',seq:row.seq,duration:row.duration,failed:row.result==='error'})
    }
    if (row.type==='tool/result') {
      const call=row.callId ? calls.get(row.callId) : undefined
      const name=call?.name || row.name || '工具'
      items.push({kind:progressKind(name),seq:call ? call.seq : row.seq,name,
        detail:row.detail ?? call?.detail,
        duration:row.duration,status:row.result==='error'?'error':'success'})
    }
    if (row.type==='tool/call' && !completed.has(row.callId)) {
      items.push({kind:progressKind(row.name??''),seq:row.seq,name:row.name??'工具',
        detail:row.detail,status:active?'loading':undefined})
    }
    if (row.type==='command/run') {
      const item:Extract<ProgressItem,{kind:'command'}>={kind:'command',seq:row.seq,name:row.name??'命令',
        detail:row.detail,status:active?'loading':undefined}
      items.push(item)
      commandRuns.push({item,name:item.name})
    }
    if (row.type==='command/done') {
      // 按命令名配对最近的 run（done 可能不带 name，取最后一个未完成项）。
      let index=commandRuns.map(entry=>entry.name).lastIndexOf(row.name??'\0')
      if (row.name===undefined) index=commandRuns.length-1
      if (index>=0) {
        commandRuns[index].item.status=row.result==='error'?'error':'success'
        commandRuns.splice(index,1)
      } else items.push({kind:'command',seq:row.seq,name:row.name??'命令',status:row.result==='error'?'error':'success'})
    }
  }
  items.sort((left,right)=>left.seq-right.seq)
  if (replies.length && items.some(item=>(item.kind==='tool' || item.kind==='agent') && item.detail==null)) {
    fillToolDetails(items,replies,rows)
  }
  return items
}

export function groupDshRounds<T extends RoundMessage>(messages:readonly T[], trace:readonly RoundEvent[], running:boolean) {
  const rounds=new Map<string,{id:string;turn?:number;after:number;replies:T[];active:boolean;position:number}>()
  const boundaries=trace.filter(event=>event.type==='turn/start'||event.type==='turn/end').sort((a,b)=>a.seq-b.seq)
  const observed=new Map(trace.filter(event=>event.turn!==undefined).map(event=>[event.seq,event.turn]))
  let boundary=0
  let activeTurn:number|undefined
  let lastUser=-1
  function advance(seq:number) {
    while (boundary<boundaries.length && boundaries[boundary].seq<=seq) {
      const event=boundaries[boundary++]
      activeTurn=event.type==='turn/start'?event.turn:undefined
    }
  }
  function round(turn:number|undefined) {
    // 回合键由回合号和最近一条用户消息共同构成：执行中的引导（steer）会在同一回合内
    // 切分出新的一组气泡，让引导消息和其后的处理过程独立成一段对话。
    const id=turn===undefined?'after-'+lastUser:'turn-'+turn+'@'+lastUser
    const existing=rounds.get(id)
    if (existing) return existing
    const next={id,turn,after:lastUser,replies:[] as T[],active:false,position:0}
    rounds.set(id,next)
    return next
  }
  for (const message of [...messages].sort((a,b)=>a.seq-b.seq)) {
    advance(message.seq)
    if (message.role==='user') {lastUser=message.seq;continue}
    const result=round(message.turn??observed.get(message.seq)??activeTurn)
    result.replies.push(message)
    result.position=message.seq
  }
  if (running) {
    advance(Infinity)
    const latest=[...rounds.values()].at(-1)
    const current=activeTurn===undefined && latest && (latest.position>lastUser || latest.turn!==undefined && !boundaries.length)
      ? latest : round(activeTurn)
    current.active=true
    current.position=Infinity
  }
  return [...rounds.values()].map(({replies,...group})=>{
    const candidate=replies.filter(message=>message.text.trim()).at(-1)
    const outputLimited=replies.some(message=>message.outputLimited)
    const answer=candidate && (!candidate.tools || outputLimited) ? candidate : undefined
    const text=replies.map(message=>message.text).filter(text=>text.trim()).join('\n\n')
    return {...group,replies,answer,outputLimited,text}
  })
}

/** 数字缩写：<10000 原数，之后按 1.2万 / 1.2亿 风格。 */
export function formatTokens(value:number) {
  if (!Number.isFinite(value)) return String(value)
  if (value<10000) return String(value)
  const scale=value>=100000000 ? 100000000 : 10000
  const unit=value>=100000000 ? '亿' : '万'
  const rounded=(value/scale).toFixed(value/scale<100?1:0)
  return (rounded.endsWith('.0')?rounded.slice(0,-2):rounded)+unit
}

/** 汇总一组 usage（多步求和）；全部缺失时返回 undefined。 */
export function sumUsage(usages:readonly (TokenUsage|undefined)[]):TokenUsage|undefined {
  const total:Required<TokenUsage>={inputTokens:0,outputTokens:0,reasoningTokens:0,cacheReadTokens:0,cacheWriteTokens:0}
  let present=false
  for (const usage of usages) {
    if (!usage) continue
    present=true
    for (const key of Object.keys(total) as (keyof typeof total)[]) total[key]+=usage[key]??0
  }
  return present?total:undefined
}

/** 逐回合用量标签：输入/输出必有则显示，思考/缓存读/缓存写有则附加；compact 只显 输入/输出。 */
export function formatUsage(usage:TokenUsage|undefined,compact=false) {
  if (!usage || usage.inputTokens===undefined || usage.outputTokens===undefined) return ''
  const input=formatTokens(usage.inputTokens),output=formatTokens(usage.outputTokens)
  if (compact) return input+'/'+output
  const extra=[usage.reasoningTokens!==undefined && '思考 '+formatTokens(usage.reasoningTokens),
    usage.cacheReadTokens!==undefined && '缓存读 '+formatTokens(usage.cacheReadTokens),
    usage.cacheWriteTokens!==undefined && '缓存写 '+formatTokens(usage.cacheWriteTokens)].filter(Boolean).join(' · ')
  return '输入 '+input+' · 输出 '+output+(extra?' · '+extra:'')
}

/** 输入以 '/' 开头且首 token 仍在输入中（无空白）时，按前缀过滤命令目录。 */
export function slashMenuMatches(text:string,commands:readonly DshCommand[]) {
  if (!commands.length || !text.startsWith('/')) return []
  const body=text.slice(1)
  if (/\s/.test(body)) return []
  const token=body.toLowerCase()
  return commands.filter(command=>!token || command.name.startsWith(token))
}

/** 整行 trim 后以 '/' 开头且首 token 匹配某命令名 → 返回该行（走 command 端点），否则 undefined。 */
export function slashCommandTarget(line:string,commands:readonly DshCommand[]) {
  const trimmed=line.trim()
  if (!commands.length || !trimmed.startsWith('/')) return undefined
  const name=trimmed.slice(1).split(/\s+/,1)[0]
  return commands.some(command=>command.name===name) ? trimmed : undefined
}
