import { sha256 } from 'js-sha256'

type SequencedMessage = {seq:number}
export type HistoryPage = {id:string;first:number;last:number;count:number}
export type HistoryGap = {after:number;before:number}
type CacheEntry = {messages:SequencedMessage[];pages?:HistoryPage[];gaps?:HistoryGap[];hasMore:boolean;before?:number;cursorVersion?:1}
export const historyPageSize=24
const maxMessages=300
const maxChannels=12
const prefix='vacp:chat-history:'
const channelKey=(user:string,channel:string)=>prefix+'v2:'+JSON.stringify([user,channel])
const indexKey=(user:string)=>prefix+'index:'+user

function read<T>(key:string):T|undefined {
  const raw=localStorage.getItem(key)
  return raw?JSON.parse(raw):undefined
}

export function readHistoryPage(user:string,channel:string,page:HistoryPage):SequencedMessage[]|undefined {
  try {
    const items=read<SequencedMessage[]>(channelKey(user,channel)+':'+page.id)
    if (Array.isArray(items) && items.length===page.count && items[0]?.seq===page.first && items.at(-1)?.seq===page.last) return items
  } catch { /* An evicted page can be requested from the host. */ }
}

function removeEntry(user:string,channel:string) {
  const key=channelKey(user,channel)
  const entry=read<CacheEntry>(key)
  localStorage.removeItem(key)
  for (const page of entry?.pages??[]) localStorage.removeItem(key+':'+page.id)
}

export function writeHistoryCache(user:string,channel:string,messages:readonly SequencedMessage[],
  hasMore:boolean,before?:number,olderPages:readonly HistoryPage[]=[],gaps:readonly HistoryGap[]=[]) {
  const key=channelKey(user,channel)
  const added:string[]=[]
  try {
    const previous=read<CacheEntry>(key)
    const pages=[...olderPages]
    const sorted=[...messages].sort((a,b)=>a.seq-b.seq)
    const retained=sorted.slice(-maxMessages)
    let count=retained.length+pages.reduce((sum,page)=>sum+page.count,0)
    let trimmed=sorted.length>retained.length
    while (count>maxMessages && pages.length) {
      count-=pages.shift()!.count
      trimmed=true
    }
    const firstVisible=Math.max(0,retained.length-historyPageSize)
    for (let offset=0;offset<firstVisible;) {
      const length=offset===0 ? firstVisible%historyPageSize || historyPageSize : historyPageSize
      const items=retained.slice(offset,offset+length)
      const body=JSON.stringify(items)
      const id=sha256(body).slice(0,24)
      if (!previous?.pages?.some(page=>page.id===id)) {
        localStorage.setItem(key+':'+id,body)
        added.push(id)
      }
      pages.push({id,first:items[0].seq,last:items[items.length-1].seq,count:items.length})
      offset+=length
    }
    const oldest=pages[0]?.first??retained[0]?.seq
    const entry:CacheEntry={messages:retained.slice(firstVisible),pages,hasMore:trimmed || hasMore,
      gaps:gaps.filter(gap=>oldest!==undefined && gap.after>=oldest),
      before:trimmed ? oldest : before,cursorVersion:1}
    localStorage.setItem(key,JSON.stringify(entry))
    added.length=0
    for (const page of previous?.pages??[]) {
      if (!pages.some(current=>current.id===page.id)) localStorage.removeItem(key+':'+page.id)
    }
    const channels=(read<string[]>(indexKey(user))??[]).filter(name=>name!==channel)
    channels.push(channel)
    while (channels.length>maxChannels) removeEntry(user,channels.shift()!)
    localStorage.setItem(indexKey(user),JSON.stringify(channels))
    return entry
  } catch {
    try {for (const id of added) localStorage.removeItem(key+':'+id)} catch { /* Storage disabled. */ }
  }
}

export function readHistoryCache(user:string,channel:string,legacyChannel:string|null=channel):CacheEntry|undefined {
  try {
    const current=read<CacheEntry>(channelKey(user,channel))
    if (current && Array.isArray(current.pages) && Array.isArray(current.messages)) return current
    const legacy=legacyChannel===null?undefined:read<Record<string,CacheEntry>>(prefix+user)
    const entry=current??(legacyChannel===null?undefined:legacy?.[legacyChannel])
    if (!Array.isArray(entry?.messages)) return
    const messages=entry.messages.filter(m=>Number.isSafeInteger(m?.seq) && m.seq>=0).sort((a,b)=>a.seq-b.seq)
    const capped=entry.cursorVersion!==1 && messages.length>=maxMessages
    const retained=messages.slice(-maxMessages)
    const hasMore=entry.hasMore || capped || messages.length>retained.length
    const before=capped || messages.length>retained.length ? retained[0]?.seq : entry.before
    const saved=writeHistoryCache(user,channel,retained,hasMore,before)
    if (saved && legacyChannel!==null && legacy?.[legacyChannel]) {
      delete legacy[legacyChannel]
      localStorage.setItem(prefix+user,JSON.stringify(legacy))
    }
    return saved??{messages:retained,hasMore,before}
  } catch { return undefined }
}

export function dropHistoryCache(user:string,channel:string,legacyChannel:string|null=channel) {
  try {
    removeEntry(user,channel)
    if (legacyChannel===null) return
    const legacy=read<Record<string,CacheEntry>>(prefix+user)
    if (legacy?.[legacyChannel]) {
      delete legacy[legacyChannel]
      localStorage.setItem(prefix+user,JSON.stringify(legacy))
    }
  } catch { /* No persistent storage. */ }
}
