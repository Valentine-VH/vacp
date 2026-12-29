import { useState } from 'react'
import { RightOutlined } from '@ant-design/icons'
import type { Api } from './mobile/transport'
import { agentChatPath, type ChatAgentOption } from './chat-agents'
import { pendingChatRows, type PendingChat } from './pending-chats'
import { usePolling } from './usePolling'
import './pending-chats.css'

export function PendingChats({api,workspace,agents,refreshKey,onOpen}:{
  api:Api;workspace?:string;agents:ChatAgentOption[];refreshKey:string
  onOpen:(option:ChatAgentOption,session:{scope:string;id:string;group:string})=>void
}) {
  const [items,setItems]=useState<PendingChat[]>([])
  const [expanded,setExpanded]=useState(false)
  // Query the authorised directory once, independently of the recent devices cap.
  usePolling(async signal=>{
    const result=await api<PendingChat[]>(agentChatPath(workspace)+'/pending')
    if(!signal.aborted)setItems(Array.isArray(result)?result:[])
  },{pauseWhenHidden:true,interval:10_000,restartKey:refreshKey,onError:()=>setItems([])})
  const rows=pendingChatRows(items,agents,workspace)
  if(!rows.length)return null
  return <section className="chat-pending" aria-label="待我处理">
    <header>
      <h2 title="当前视图下所有设备的提问和审批">待我处理 <span>{rows.length}</span></h2>
      {rows.length>2 && <button type="button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
        {expanded?'收起':'查看全部'}
      </button>}
    </header>
    {(expanded?rows:rows.slice(0,2)).map(row=>
      <button type="button" className="chat-pending-row" key={row.key}
        title={row.title+' · '+row.device+' · '+row.group} onClick={()=>onOpen(row.option,row.session)}>
        <span><strong>{row.title}</strong><small>{row.device} · {row.group}</small></span>
        <RightOutlined aria-hidden/>
      </button>)}
  </section>
}
