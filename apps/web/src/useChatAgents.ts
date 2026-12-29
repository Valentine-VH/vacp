import {useState} from 'react'
import {BackendPausedError} from './backendConnection'
import {loginDevices,type PluginLogin} from './agent-devices'
import type {AgentDeviceView} from './AgentPluginLogins'
import {agentChatPath,chatAgents,type ChatAgent} from './chat-agents'
import {isAccessDenied} from './mobile/access-denied'
import {useWorkbench,type Api} from './mobile/transport'
import {usePageVisible} from './usePageVisible'
import {usePolling} from './usePolling'

type Snapshot={devices:ChatAgent[];single?:string;error?:string;denied?:boolean}
type Sources=Partial<Record<AgentDeviceView,Snapshot>>

// Keep polling the current chat while the picker previews another scope.
// A failed/closed preview must never clear or redirect the active conversation.
export function useChatAgents({api,user,workspaceId,view,preview,pullRefresh}:{
  api:Api;user:{id:string;email:string};workspaceId?:string;view:AgentDeviceView;preview?:AgentDeviceView;pullRefresh?:number
}) {
  const [sources,setSources]=useState<Sources>({})
  const {invalidateDevices}=useWorkbench()
  const [refreshId,setRefreshId]=useState(0)
  const [refreshing,setRefreshing]=useState(false)
  const both=!!workspaceId && !!preview && preview!==view
  const visible=usePageVisible()
  const path=(mode:AgentDeviceView)=>agentChatPath(mode==='space'?workspaceId:undefined)
  usePolling(async signal=>{
    const embedded=new URLSearchParams(location.search).get('view')==='dsh-console'
    const inventory=workspaceId ? api<PluginLogin[]>('workspaces/'+workspaceId+'/agent-plugin-sessions'+(embedded?'?inventory=members':''))
      .then(loginDevices).catch(()=>[]) : []
    const modes:AgentDeviceView[]=both?['mine','space']:[view]
    await Promise.all(modes.map(async mode=>{
      try {
        const [available,logins]=await Promise.all([api<ChatAgent[]>(path(mode)+'/devices'),inventory])
        if(signal.aborted)return
        const result=chatAgents(available,logins,user,mode==='space')
        setSources(previous=>{
          const old=new Map(previous[mode]?.devices.map(item=>[item.id,item]))
          const devices=result.devices.map(item=>{
            const cached=old.get(item.id)
            return item.online===false && cached && (item.plugin??'dsh')===(cached.plugin??'dsh') && !item.groups.length
              ? {...item,groups:cached.groups,catalogueBatch:cached.catalogueBatch} : item
          })
          return {...previous,[mode]:{devices,single:result.single}}
        })
      } catch(cause) {
        if(signal.aborted || cause instanceof BackendPausedError)return
        const denied=isAccessDenied(cause)
        const error=cause instanceof Error?cause.message:'客户端列表加载失败'
        setSources(previous=>({...previous,[mode]:{devices:denied?[]:previous[mode]?.devices??[],error,denied}}))
      }
    }))
    if(!signal.aborted)setRefreshing(false)
  },{interval:10000,enabled:visible,restartKey:JSON.stringify([workspaceId,user.id,both?'both':view,refreshId,pullRefresh])})

  return {
    source:path(view),active:sources[view],directory:sources[preview??view],refreshing,
    refresh:()=>{invalidateDevices?.();setRefreshing(true);setRefreshId(n=>n+1)},
    // A future visit to an inactive scope must confirm access before rendering any rows.
    keepOnly:(mode:AgentDeviceView)=>setSources(previous=>({[mode]:previous[mode]})),
  }
}
