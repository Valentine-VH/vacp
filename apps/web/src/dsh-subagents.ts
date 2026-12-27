import type { RoundMessage } from './dsh-chat-rounds'
import type { TraceEntry } from './DshTrajectory'

export type Subagent = {
  id:string; mode:'one-shot'|'continuable'|'external'|'unknown'; name?:string; label?:string
  status:'running'|'completed'|'stopped'|'inactive'|'external'|'unavailable'
  tokens?:number; duration?:number
  runs?:{turn?:number;start:number;end:number;live?:boolean}[]
}
export type SubagentCatalog = {type:'subagents';items:Subagent[];current?:Subagent;total?:number;receivedAt?:number;measuredAt?:number}
export type ChildFrame = SubagentCatalog | {type:'subagent-unavailable'}
  | {type:'snapshot';messages:RoundMessage[];before?:number;draft:string;running?:boolean;thinking?:boolean;result?:string}
  | {type:'message';message:RoundMessage}
  | {type:'draft';reset?:boolean;text?:string;reasoning?:string;thinking?:boolean}
  | {type:'activity'} | {type:'state';result:string}
  | {type:'telemetry';trace?:TraceEntry[]} | {type:'trace';entry:TraceEntry}
export type ChildState = {
  ready:boolean; unavailable:boolean; messages:RoundMessage[]; trace:TraceEntry[]; before?:number
  items:Subagent[]; current?:Subagent; total?:number; receivedAt?:number; measuredAt?:number
  running:boolean; thinking:boolean; draft:string; reasoning:string; result?:string
}
export const emptyChild:ChildState={ready:false,unavailable:false,messages:[],trace:[],items:[],
  running:false,thinking:false,draft:'',reasoning:''}

export function mergeChildMessages(earlier:RoundMessage[],later:RoundMessage[]) {
  const messages=new Map<number,RoundMessage>()
  for (const entry of [...earlier,...later]) messages.set(entry.seq,entry)
  return [...messages.values()].sort((a,b)=>a.seq-b.seq)
}

// Isolated from the writable conversation's draft, receipts, notifications and history cache.
export function childFrame(state:ChildState,frame:ChildFrame):ChildState {
  switch(frame.type) {
    case 'subagent-unavailable': return {...emptyChild,unavailable:true}
    case 'snapshot': return {...emptyChild,ready:true,messages:frame.messages,before:frame.before,
      draft:frame.draft,running:!!frame.running,thinking:!!frame.thinking,result:frame.result}
    case 'subagents': return {...state,items:frame.items,current:frame.current,total:frame.total,receivedAt:frame.receivedAt,measuredAt:frame.measuredAt}
    case 'telemetry': return frame.trace ? {...state,trace:frame.trace} : state
    case 'trace': return {...state,trace:[...state.trace.filter(row=>row.seq!==frame.entry.seq),frame.entry].slice(-80)}
    case 'message': return {...state,messages:mergeChildMessages(state.messages,[frame.message]),
      ...(frame.message.role==='assistant'?{draft:'',reasoning:'',thinking:false}:{})}
    case 'draft': return frame.reset ? {...state,draft:'',reasoning:'',thinking:false} :
      {...state,draft:(state.draft+(frame.text??'')).slice(0,384*1024),
        reasoning:(state.reasoning+(frame.reasoning??'')).slice(0,48000),
        thinking:frame.text ? false : frame.thinking ?? state.thinking}
    case 'activity': return {...state,running:true,result:undefined}
    case 'state': return {...state,running:false,result:frame.result,draft:'',reasoning:'',thinking:false}
    default: return state
  }
}

export function agentTime(ms:number,elapsed=0) {
  const seconds=Math.floor((ms+Math.max(0,elapsed))/1000)
  if (seconds<60) return seconds+'秒'
  if (seconds<3600) return Math.floor(seconds/60)+'分'+(seconds%60)+'秒'
  return Math.floor(seconds/3600)+'小时'+(Math.floor(seconds/60)%60)+'分'
}

export function agentTokens(n:number) {
  if (n<1000) return n+' tok'
  const unit=n>=1_000_000?1_000_000:1000
  return Number((n/unit).toFixed(n/unit<100?1:0))+(unit===1000?'K':'M')+' tok'
}
