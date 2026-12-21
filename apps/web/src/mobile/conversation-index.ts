import type { Draft } from './transport'

export type ChatTarget={kind:'chat';deviceId:string;group:string;id:string;view:'mine'|'space'}
export type MobileTarget=ChatTarget|{kind:'room'|'task';id:string}
export type NotificationTarget={origin:string;userId:string;workspaceId:string;target:MobileTarget}

// A legacy task ID cannot identify a Team room.
export function notificationDestination(target:MobileTarget) {
  if(target.kind==='chat')return {page:'chat',session:target} as const
  return {page:'agent-teams',roomId:target.kind==='room'?target.id:undefined} as const
}
export type RoomTail={id:string;sequence:number;reply:boolean;preview:string;senderId:string
  recent?:{sequence:number;mine:boolean;reply:boolean}[]}
export type DshTail={preview?:string;replySeqs?:number[];lastSeq?:number}
export type Mark={seq:number;reply?:boolean;awaiting?:number[]}
type Bookmark={key:string;at:number;pin?:number;seen?:Mark}
type Store={get:(key:string)=>string|undefined;set:(key:string,value:string)=>void}
const maxEntries=300
const validSequence=(seq:unknown):seq is number=>typeof seq==='number' && Number.isSafeInteger(seq) && seq>=0
const priority=(a:Bookmark,b:Bookmark)=>(b.pin??0)-(a.pin??0) || b.at-a.at
function cleanMark(mark?:Mark):Mark|undefined {
  if(!mark || !validSequence(mark.seq))return
  const cursor:Mark={seq:mark.seq}
  if(typeof mark.reply==='boolean')cursor.reply=mark.reply
  if(Array.isArray(mark.awaiting))cursor.awaiting=[...new Set(mark.awaiting.slice(0,8)
    .filter(seq=>validSequence(seq) && seq>0 && seq<mark.seq))].sort((a,b)=>b-a)
  return cursor
}

// Several Agents may finish out of order. Store only the numbers of recent
// prompts still missing an answer when the user saw this room.
export function roomMark(tail?:RoomTail):Mark {
  if(!tail)return {seq:0}
  const mark:Mark={seq:tail.sequence,reply:tail.reply}
  if(Array.isArray(tail.recent))mark.awaiting=tail.recent.flatMap(row=>row?.reply===false && row.sequence<tail.sequence?[row.sequence]:[])
  return mark
}

export function messageMark(messages:readonly {sequence?:string|null;agentReply:string|null;taskId?:string}[]):Mark|undefined {
  const last=messages.at(-1)
  if(!last)return {seq:0}
  if(last.sequence==null)return
  return {seq:Number(last.sequence),reply:last.agentReply!=null,
    awaiting:messages.slice(-8,-1).flatMap(m=>m.taskId && m.agentReply==null && m.sequence!=null?[Number(m.sequence)]:[])}
}

export function hasDraft(draft?:Draft) {
  return Boolean(draft?.text?.trim() || draft?.files?.length || draft?.quote)
}
export function sessionKey(scope:string,device:string,id:string) {
  return (scope==='default'?'':'workspaces/'+encodeURIComponent(scope)+'/')+'dsh-conversations/'+encodeURIComponent(device)+'/'+encodeURIComponent(id)
}
export const roomKey=(workspace:string,id:string)=>'workspaces/'+workspace+'/agent-teams/rooms/'+id

// Only per-account routing keys and read cursors go to storage. Labels and
// previews must come from a freshly authorized catalogue, including for pins.
export function conversationIndex(storage:Store) {
  const name='conversation-index-v1'
  let entries:Bookmark[]=[]
  try {
    const data=JSON.parse(storage.get(name)??'[]')
    if(Array.isArray(data)){
      const keys=new Set<string>()
      for(const row of data){
        if(typeof row?.key!=='string' || !row.key || keys.has(row.key) || !validSequence(row.at))continue
        keys.add(row.key)
        const entry:Bookmark={key:row.key,at:row.at}
        if(validSequence(row.pin) && row.pin>0)entry.pin=row.pin
        const seen=cleanMark(row.seen)
        if(seen)entry.seen=seen
        entries.push(entry)
        if(entries.length===maxEntries)break
      }
      entries.sort(priority)
    }
  } catch { /* Discard an invalid local index. */ }
  const listeners=new Set<()=>void>()
  let indexed=new Map(entries.map(row=>[row.key,row]))
  const get=(key:string)=>indexed.get(key)
  function update(next:Bookmark[]) {
    const ordered=next.sort(priority).slice(0,maxEntries)
    if(entries.length===ordered.length && ordered.every((row,i)=>row===entries[i]))return
    entries=ordered
    indexed=new Map(entries.map(row=>[row.key,row]))
    try{storage.set(name,JSON.stringify(entries))}catch{ /* Continue in memory when storage is full. */ }
    listeners.forEach(f=>f())
  }
  function change(key:string,fields:Partial<Bookmark>) {
    update([{key,at:0,...get(key),...fields},...entries.filter(row=>row.key!==key)])
  }
  return {
    get,
    snapshot:()=>entries,
    subscribe(listener:()=>void){listeners.add(listener);return ()=>{listeners.delete(listener)}},
    toggle(key:string) {
      const row=get(key)
      change(key,{pin:row?.pin ? undefined : Math.max(Date.now(),(entries[0]?.pin??0)+1)})
    },
    visit(key:string) {change(key,{at:Date.now()})},
    // The first authorized snapshot establishes a baseline; opening the
    // thread is what advances an existing cursor.
    observe(rows:{key:string;seen:Mark}[]) {
      const active=new Map<string,Bookmark>()
      let changed=false
      for(const {key,seen} of rows) {
        if(active.has(key))continue
        const row=get(key)
        // A saved pin or visit can be much further down a large catalogue.
        // Give it an initial cursor even when the discovery budget is full.
        if(active.size>=maxEntries && (!row || row.seen))continue
        if(row?.seen)active.set(key,row)
        else {
          const mark=cleanMark(seen)
          if(!mark)continue
          active.set(key,{key,at:0,...row,seen:mark})
          changed=true
        }
      }
      // Fresh catalogue rows displace obsolete baselines, never a saved
      // pin or visit. Keep established positions on unchanged rows.
      if(changed)update([...active.values(),...entries.filter(row=>!active.has(row.key))])
    },
    seen(key:string,reading:Mark) {
      const mark=cleanMark(reading)
      if (!mark) return
      const last=get(key)?.seen
      if (last && last.seq>mark.seq)return
      if (last && last.seq===mark.seq) {
        if(last.reply)mark.reply=true
        const awaiting=mark.awaiting
        if(!awaiting)mark.awaiting=last.awaiting
        else if(last.awaiting)mark.awaiting=last.awaiting.filter(seq=>awaiting.includes(seq))
        if(!!last.reply===!!mark.reply && last.awaiting?.length===mark.awaiting?.length)return
      }
      change(key,{seen:mark})
    },
    forget(key:string) {if(get(key))update(entries.filter(row=>row.key!==key))},
  }
}
export type ConversationIndex=ReturnType<typeof conversationIndex>

// Count only visible assistant replies, never the difference between DSH
// event numbers (tools and telemetry also advance those numbers).
export function unreadChat(tail:DshTail,mark?:Mark) {
  if(!validSequence(mark?.seq) || !Array.isArray(tail.replySeqs))return 0
  const count=new Set(tail.replySeqs.filter(seq=>validSequence(seq) && seq>mark.seq &&
    (tail.lastSeq===undefined || seq<=tail.lastSeq))).size
  return count>=8 ? '8+' : count
}
export function unreadRoom(tail:RoomTail|undefined,mark:Mark|undefined,user:string) {
  if(!tail || !validSequence(mark?.seq) || !validSequence(tail.sequence) || tail.sequence<mark.seq)return 0
  if(Array.isArray(tail.recent) && tail.recent.length) {
    const covered=new Set<number>()
    let count=0,newer=0
    for(const row of tail.recent) {
      if(!validSequence(row?.sequence) || row.sequence>tail.sequence ||
        typeof row.mine!=='boolean' || typeof row.reply!=='boolean' || covered.has(row.sequence))continue
      covered.add(row.sequence)
      // An Agent reply updates the original message in place. The user may
      // already have read the prompt and still be waiting for the result.
      if(row.sequence<mark.seq) {
        if(row.reply && mark.awaiting?.includes(row.sequence))count++
      }else if(row.sequence===mark.seq)count+=Number(row.reply && !mark.reply)
      else {newer++;count+=Number(!row.mine)+Number(row.reply)}
    }
    if(covered.has(tail.sequence)){
      const missing=tail.sequence-mark.seq>newer
      return count && missing ? count+'+' : count
    }
  }
  // Compatibility with servers that only provide the final row.
  if(tail.sequence===mark.seq)return Number(tail.reply===true && !mark.reply)
  return Math.max(0,tail.sequence-mark.seq-Number(tail.senderId===user))+Number(tail.reply===true)
}
export function pinFirst<T>(items:T[],key:(item:T)=>string,index?:ConversationIndex,limit=items.length) {
  if(!index?.snapshot()[0]?.pin)return items.length>limit?items.slice(0,limit):items
  // Resolve each channel once and only sort pins. Ordinary rows already
  // arrive in recency order and only the first page needs to be retained.
  const pinned:{item:T;at:number}[]=[],ordinary:T[]=[]
  for(const item of items){
    const at=index.get(key(item))?.pin
    if(at)pinned.push({item,at})
    else if(ordinary.length<limit)ordinary.push(item)
  }
  if(!pinned.length)return ordinary
  const first=pinned.sort((a,b)=>b.at-a.at).slice(0,limit).map(row=>row.item)
  return first.concat(ordinary.slice(0,limit-first.length))
}
