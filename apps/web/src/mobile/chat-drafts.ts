import type { Draft, Drafts } from './transport'

export type ChatReceipt = {id:string; key:string; mode:'queue'|'steer'; version:number; label:string}
const storageKey=(service:string,user:string)=>'vacp:drafts:'+JSON.stringify([service,user])
const scopes=new WeakMap<Drafts,string>()
const active=new Map<string,Drafts>()
const chatChannel=/^(?:workspaces\/[^/]+\/)?dsh-conversations\/[^/]+\/[^/]+$/

function storedDraft(draft:Draft):Draft {
  return {
    text:typeof draft.text==='string'?draft.text:undefined,
    version:Number.isSafeInteger(draft.version)?draft.version:undefined,
    files:Array.isArray(draft.files)?draft.files.filter(f=>f && typeof f.uid==='string' && typeof f.name==='string')
      .map(({uid,name,type,size})=>({uid,name,type:typeof type==='string'?type:undefined,size:Number.isSafeInteger(size)?size:undefined})):undefined,
    receipts:Array.isArray(draft.receipts)?draft.receipts.filter(r=>r && typeof r.id==='string' && typeof r.key==='string'
      && typeof r.label==='string' && Number.isSafeInteger(r.version) && (r.mode==='queue' || r.mode==='steer'))
      .map(({id,key,mode,version,label})=>({id,key,mode,version,label})):undefined,
  }
}

function entries(key:string):[string,Draft][] {
  try {
    const rows:unknown=JSON.parse(localStorage.getItem(key)??'[]')
    if (!Array.isArray(rows)) return []
    return rows.slice(-16).flatMap(row=>Array.isArray(row) && typeof row[0]==='string' && chatChannel.test(row[0]) &&
      row[1] && typeof row[1]==='object' ? [[row[0],storedDraft(row[1])] as [string,Draft]] : [])
  } catch {return []}
}

export function openChatDrafts(service:string,user:string):Drafts {
  const key=storageKey(service,user)
  const existing=active.get(key)
  if(existing) return existing
  const drafts=new Map(entries(key))
  scopes.set(drafts,key)
  active.set(key,drafts)
  return drafts
}

export function forgetChatDrafts(service:string,user:string) {
  const key=storageKey(service,user)
  const drafts=active.get(key)
  if(drafts){drafts.clear();scopes.delete(drafts);active.delete(key)}
  try {localStorage.removeItem(key)} catch { /* storage unavailable */ }
}

export function persistChatDraft(drafts:Drafts,channel:string) {
  const scope=scopes.get(drafts)
  if(!scope || !chatChannel.test(channel)) return
  const draft=drafts.get(channel)
  try {
    const rows=entries(scope).filter(([key])=>key!==channel)
    if(draft && (draft.text || draft.files?.length || draft.receipts?.length)) {
      rows.push([channel,storedDraft(draft)])
    }
    localStorage.setItem(scope,JSON.stringify(rows.slice(-16)))
  } catch { /* Keep the in-memory draft when storage is unavailable. */ }
}
