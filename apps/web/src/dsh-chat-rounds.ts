export type RoundMessage = {seq:number;role:'user'|'assistant';text:string;turn?:number;tools?:boolean;thinking?:boolean;outputLimited?:boolean}
type RoundEvent = {seq:number;type:string;turn?:number}
type ProgressEvent = RoundEvent & {callId?:string;name?:string;duration?:number;result?:string}
type ProgressItem = {kind:'note';seq:number;text:string} |
  {kind:'tool';seq:number;name:string;duration?:number;status?:'loading'|'error'|'success'} |
  {kind:'compaction';seq:number;duration?:number;failed:boolean}

export function dshProgress(notes:readonly RoundMessage[],rows:readonly ProgressEvent[],active:boolean) {
  const calls=new Map(rows.filter(row=>row.type==='tool/call' && row.callId).map(row=>[row.callId,row]))
  const completed=new Set(rows.filter(row=>row.type==='tool/result' && row.callId).map(row=>row.callId))
  const items:ProgressItem[]=notes.map(({seq,text})=>({kind:'note',seq,text}))
  for (const row of rows) {
    if (row.type==='compaction/end') {
      items.push({kind:'compaction',seq:row.seq,duration:row.duration,failed:row.result==='error'})
    }
    if (row.type==='tool/result') {
      const call=row.callId && calls.get(row.callId)
      items.push({kind:'tool',seq:call ? call.seq : row.seq,name:row.name || (call && call.name) || '工具',
        duration:row.duration,status:row.result==='error'?'error':'success'})
    }
    if (row.type==='tool/call' && !completed.has(row.callId)) {
      items.push({kind:'tool',seq:row.seq,name:row.name??'工具',status:active?'loading':undefined})
    }
  }
  return items.sort((left,right)=>left.seq-right.seq)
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
    return {...group,replies,answer,outputLimited,progress:replies.filter(message=>message!==answer && message.text.trim())}
  })
}
