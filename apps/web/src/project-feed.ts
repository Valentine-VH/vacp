import { useRef, useState } from 'react'
import type { Api } from './mobile/transport'
import { httpStatus, isAccessDenied } from './mobile/access-denied'
import { usePolling } from './usePolling'

// The mobile tab bar needs counts before any board UI, editors or reports are opened.
export type PendingChat={id:string;group:string;deviceId:string;deviceName:string;title:string}
export type Project={id:string;name:string;personal:boolean}
export type Status='todo'|'running'|'review'|'accepted'|'failed'|'expired'|'unknown'
export type Task={id:string;title:string;projectId:string|null;status:Status;agentId:string;agentName:string|null
  roomName:string|null;roomId:string;revision:number;updatedAt:string;acceptedAt:string|null;closedAt?:string|null}
type Board={projects:Project[];tasks:Task[]}

export const problem=(status:Status)=>['failed','expired','unknown'].includes(status)
const pending=(task:Task)=>!task.closedAt && (task.status==='review'||problem(task.status))
export const projectErrorMessage=(error:unknown)=>error instanceof Error?error.message:'请求失败，请刷新后重试'

export function useProjectFeed(workspaceId:string,api:Api,writable:boolean,active=true,pullRefresh=0) {
  const root='workspaces/'+workspaceId
  const key=root+'/'+writable
  type Counts={review:number;issues:number}
  const [state,setState]=useState<{key:string;board?:Board;inbox?:Task[];counts?:Counts;error?:string;denied?:boolean}>()
  const legacy=useRef<{api:Api;root:string;until:number}|null>(null)
  const [pendingChats,setPendingChats]=useState<{key:string;rows:PendingChat[];warning?:string}>()
  const [version,refresh]=useState(0)
  const reload=()=>refresh(v=>v+1)
  const enabled=!!workspaceId && (active || writable)
  const restartKey=[key,version,pullRefresh].join(':')
  usePolling(async signal=>{
    const path=root+'/agent-teams/board'
    const summary=!active && !(legacy.current?.api===api && legacy.current.root===root && legacy.current.until>Date.now())
    let result:Board|Counts
    try {
      result=await api<Board|Counts>(path+(summary?'?summary=counts':''))
    } catch (error) {
      if (signal.aborted) return
      const status=httpStatus(error)
      // Older mobile gateways reject unknown query strings before routing the request.
      if (!summary || (status!==400 && status!==404)) throw error
      result=await api<Board>(path)
      if (!signal.aborted) legacy.current={api,root,until:Date.now()+5*60_000}
    }
    if (signal.aborted) return
    if ('tasks' in result) {
      // Older web servers ignore summary. Keep only the counters off the projects tab.
      const inbox=result.tasks.filter(pending)
      const review=inbox.filter(t=>t.status==='review').length
      const counts={review,issues:inbox.length-review}
      if (active) return setState({key,board:result,inbox,counts})
      result=counts
    }
    const {review,issues}=result
    if (active || ![review,issues].every(n=>Number.isSafeInteger(n) && n>=0)) throw new Error('项目计数无效')
    setState(previous=>previous?.key===key && !previous.board && previous.counts?.review===review &&
      previous.counts.issues===issues ? previous : {key,counts:{review,issues}})
  },{interval:active?10000:30000,pauseWhenHidden:true,restartKey,enabled,backoff:2,
    onError:e=>setState({key,error:projectErrorMessage(e),denied:isAccessDenied(e)})})
  usePolling(async signal=>{
    const rows=await api<PendingChat[]>(root+'/dsh-conversations/pending')
    if (signal.aborted)return
    // This poll also runs while reading a chat. Identical questions should
    // leave the entire workbench alone, even when the API returns new objects.
    setPendingChats(previous=>{
      if (!previous || previous.key!==key || previous.warning || previous.rows.length!==rows.length)return {key,rows}
      const same=rows.every((row,i)=>{
        const old=previous.rows[i]
        return row.id===old.id && row.deviceId===old.deviceId && row.group===old.group &&
          row.deviceName===old.deviceName && row.title===old.title
      })
      return same?previous:{key,rows}
    })
  },{interval:active?15000:30000,pauseWhenHidden:true,restartKey,enabled:enabled && writable,backoff:2,
    onError:e=>setPendingChats({key,rows:[],warning:'DSH 待确认列表加载失败 · '+projectErrorMessage(e)})})
  const current=state?.key===key?state:undefined
  const questions=pendingChats?.key===key?pendingChats.rows:[]
  const {review,issues}=current?.counts??{review:0,issues:0}
  return {board:current?.board,questions,inbox:current?.inbox??[],reload,error:current?.error,denied:current?.denied,
    warning:pendingChats?.key===key?pendingChats.warning:undefined,
    counts:{total:questions.length+review+issues,approval:questions.length,review,issues}}
}
