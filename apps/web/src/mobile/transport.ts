import { ServerLinkContext, type WorkbenchTransport } from '@vacp/mobile-workbench/transport'
export { ServerLinkContext, type Api, type ServerLink, type Subscribe, type User, type WorkbenchTransport } from '@vacp/mobile-workbench/transport'
import { createContext, useContext, useEffect, useMemo, useRef } from 'react'
import type { ChatReceipt } from './chat-drafts'
export { saveDraft } from './chat-drafts'

export function chatRequestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2,'0')).join('')
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
}

export type Draft = { version?:number; receipts?:ChatReceipt[]; text?: string; files?: import('antd').UploadFile[]; attempt?: { key: string; id: string; mode?:'steer'|'queue' }; target?: string;
  quote?: {id:string;sender:string;body:string} }
export type Drafts = Map<string,Draft>
type WorkbenchValue = {transport: WorkbenchTransport; compact: boolean; drafts?: Drafts; navigation?: Map<string,string>;
  conversations?: import('./conversation-index').ConversationIndex
  openRoom?: (id:string)=>void
  returnToSource?: ()=>void
  pullRefresh?: number
  invalidateDevices?: ()=>void
  chatStream?: import('./chat-completion-stream').ChatCompletionStream}
export const WorkbenchContext = createContext<WorkbenchValue | null>(null)
export function useWorkbench() {
  const workbench = useContext(WorkbenchContext)
  if (!workbench) throw new Error('缺少工作台连接配置')
  return workbench
}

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
    const hash=location.hash
    const pop=(event:PopStateEvent)=>{if(location.hash===hash && event.state?.vacpThread!==key)onBack.current()}
    window.addEventListener('popstate',pop)
    return ()=>window.removeEventListener('popstate',pop)
  },[compact,open,key])
  const close=()=>{if(compact && history.state?.vacpThread===key) history.back();else onBack.current()}
  useNativeBack(layer,compact && open,close)
  return close
}
