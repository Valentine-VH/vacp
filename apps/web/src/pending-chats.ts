import { recentAgentLabels, type ChatAgentOption } from './chat-agents.ts'
import { dshSessionTitle } from './dsh-catalogue.ts'

export type PendingChat = {
  deviceId:string; group:string; id:string; title:string; updatedAt:number
  // Older workspace endpoints only return the device, group and session.
  scope?:string
}

export function pendingChatRows(items:PendingChat[],agents:ChatAgentOption[],workspace?:string) {
  const options=new Map(agents.map(agent=>[agent.value,agent]))
  const labels=recentAgentLabels(agents)
  const seen=new Set<string>()
  return items.flatMap(item=>{
    const option=options.get(item.deviceId)
    if(!option?.ready || !option.capabilities.questions || option.readOnly) return []
    const group=option.agent.groups.find(g=>g.id===item.group)
    const scope=item.scope??workspace
    if(!group || !scope || (workspace && scope!==workspace))return []
    if(option.agent.plugin==='va-harness' && scope!=='default')return []
    if(option.agent.own===false && (!workspace || group.memberAccess==='read'))return []
    const key=JSON.stringify([item.deviceId,scope,item.id])
    if(seen.has(key))return []
    seen.add(key)
    return [{key,option,session:{scope,id:item.id,group:item.group},
      title:dshSessionTitle({...item,question:true}),device:labels.get(item.deviceId),group:group.name}]
  })
}
