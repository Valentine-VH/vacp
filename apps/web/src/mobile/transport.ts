import { backendFetch } from '../backendConnection'
import { createContext, useContext, useEffect, useMemo, useRef } from 'react'
import { persistChatDraft, type ChatReceipt } from './chat-drafts'

export function chatRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2,'0')).join('')
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
}

export type Api = <T>(path: string, method?: string, body?: object) => Promise<T>
export type User = { id: string; email: string; nickname?:string|null; platformRole: string }
export type Subscribe = (path: string, data: (text: string) => void, disconnected: () => void) => () => void
export type WorkbenchTransport = {
  api: Api
  login: (email: string, password: string) => Promise<User>
  authorization?: {
    request: () => Promise<string>
    open: (challenge: string) => Promise<void>
    redeem: (code: string, challenge: string) => Promise<User>
  }
  logout: () => Promise<void>
  subscribe: Subscribe
  download?: (path: string, name: string) => Promise<void>
}

export const webApi: Api = async (path, method = 'GET', body) => {
  const response = await backendFetch('/api/v1/' + path, {
    method, headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined, cache: 'no-store',
  })
  if (!response.ok) {
    const detail = await response.json().catch(() => null)
    throw Object.assign(new Error([detail?.message ?? '请求失败 · ' + response.status].flat().join(' · ')), { status: response.status })
  }
  return response.status === 204 ? undefined : response.json()
}

export const webTransport: WorkbenchTransport = {
  api: webApi, login: (email, password) => webApi('auth/login','POST',{email,password}),
  logout: () => webApi('auth/logout','POST'),
  subscribe(path, data, disconnected) {
    const source = new EventSource('/api/v1/' + path)
    source.onmessage = event => data(event.data)
    source.onerror = () => { source.close(); disconnected() }
    return () => source.close()
  },
}

export type Draft = { version?:number; receipts?:ChatReceipt[]; text?: string; files?: import('antd').UploadFile[]; attempt?: { key: string; id: string; mode?:'steer'|'queue' }; target?: string;
  quote?: {id:string;sender:string;body:string} }
export type Drafts = Map<string,Draft>
export function saveDraft(drafts: Drafts | undefined, key: string, change: Partial<Draft>) {
  if (!drafts || !key) return
  const previous=drafts.get(key)
  const updated = { ...previous, ...change }
  if (('text' in change && previous?.text!==change.text) || ('files' in change && previous?.files!==change.files)) updated.version=(previous?.version??0)+1
  drafts.delete(key)
  if (updated.text || updated.files?.length || updated.attempt || updated.receipts?.length || updated.target || updated.quote) drafts.set(key,updated)
  if (drafts.size>16) {const oldest=drafts.keys().next().value!;drafts.delete(oldest);persistChatDraft(drafts,oldest)}
  persistChatDraft(drafts,key)
}

export type ServerLink = {name:string;origin:string;security:string;state:string;verifiedAt?:number}
export const ServerLinkContext=createContext<ServerLink|undefined>(undefined)
export const WorkbenchContext = createContext<{transport: WorkbenchTransport; compact: boolean; drafts?: Drafts; navigation?: Map<string,string>;
  chatStream?: import('./chat-completion-stream').ChatCompletionStream}>(
  { transport: webTransport, compact: false })
export const useWorkbench = () => useContext(WorkbenchContext)

export function useWorkbenchSelection(userId:string,workspaceId?:string) {
  const server=useContext(ServerLinkContext)?.origin ?? window.location.origin
  const prefix='vacp-selection:'+JSON.stringify([server,userId,workspaceId??null])+':'
  return useMemo(()=>({
    get(slot:string) {
      try {return localStorage.getItem(prefix+slot)??undefined} catch {return undefined}
    },
    set(slot:string,value:string) {
      try {localStorage.setItem(prefix+slot,value)} catch { /* The current selection remains usable without storage. */ }
    },
    remove(slot:string) {
      try {localStorage.removeItem(prefix+slot)} catch { /* Storage is optional. */ }
    },
  }),[prefix])
}

import { useNativeBack } from '@vacp/mobile-ui'

// Add an actual history entry so the Android back gesture and the in-page arrow agree.
export function useThreadBack(open:boolean, key:string, back:()=>void, layer:'detail'|'list'='detail') {
  const {compact}=useWorkbench()
  const onBack=useRef(back)
  onBack.current=back
  useEffect(()=>{
    if(!compact || !open || !key) return
    if(history.state?.vacpThread!==key) history.pushState({...history.state,vacpThread:key},'')
    const pop=(event:PopStateEvent)=>{if(event.state?.vacpThread!==key)onBack.current()}
    window.addEventListener('popstate',pop)
    return ()=>window.removeEventListener('popstate',pop)
  },[compact,open,key])
  const close=()=>{if(compact && history.state?.vacpThread===key) history.back();else onBack.current()}
  useNativeBack(layer,compact && open,close)
  return close
}

// Each subscription starts with an authoritative snapshot. Resuming a stream never sends a prompt.
export function watch(transport: WorkbenchTransport, path: string, data: (text: string) => void, lost: (attempt:number)=>void = () => {}, keepInBackground = false, requestPath?:()=>string) {
  let stopped = false
  let epoch = 0
  let failures = 0
  let timer: ReturnType<typeof setTimeout>
  let close = () => {}
  function connect() {
    clearTimeout(timer)
    const current = ++epoch
    close()
    if (stopped || (!keepInBackground && document.visibilityState === 'hidden') || navigator.onLine===false) return
    close = transport.subscribe(requestPath?.()??path, text => {
      if (stopped || current!==epoch) return
      failures=0
      data(text)
    }, () => {
      if (stopped || current!==epoch) return
      clearTimeout(timer)
      lost(++failures)
      const backoff = Math.min(1000 * 2 ** (failures-1), 30000)
      timer = setTimeout(connect, backoff)
    })
  }
  const resume = () => { failures=0; lost(0); connect() }
  let networkTimer: ReturnType<typeof setTimeout>
  const restart = () => {
    clearTimeout(networkTimer)
    networkTimer=setTimeout(resume, 750)
  }
  connect()
  if (!keepInBackground) document.addEventListener('visibilitychange', resume)
  window.addEventListener('vacp-reconnected',restart)
  window.addEventListener('online', restart)
  window.addEventListener('offline', restart)
  return () => {
    stopped = true
    clearTimeout(networkTimer)
    clearTimeout(timer)
    close()
    document.removeEventListener('visibilitychange',resume)
    window.removeEventListener('vacp-reconnected',restart)
    window.removeEventListener('online',restart)
    window.removeEventListener('offline',restart)
  }
}
