import { useState } from 'react'
import { Segmented } from 'antd'
import AgentConversations from './AgentConversations'
import { InsightLibrary } from './ConversationInsights'
import { AgentTeams } from './mobile/secondary-pages'
import { DesktopChatWorkbench } from './components/chat/ChatPanel'
import { useWorkbench, type Api, type User } from './mobile/transport'
import type { TeamRoomFeed } from './mobile/team-room-feed'
import type { AgentDeviceView } from './AgentPluginLogins'

export default function ChatWorkbench({workspace,user,api,initialDevice,initialDeviceView,initialSession,feed}:{
  initialSession?:{id:string;group:string}
  workspace?:{id:string;role:string}|null; user:User; api:Api; initialDevice?:string; initialDeviceView?:AgentDeviceView; feed?:TeamRoomFeed
}) {
  const [mode,setMode]=useState<'agent'|'members'>('agent')
  const {compact}=useWorkbench()
  const channelSwitch=<>{workspace && <Segmented className="chat-channel-switch" aria-label="Chat 会话类型" value={mode} onChange={setMode}
    options={[{label:'Agent 会话',value:'agent'},{label:'成员私聊',value:'members'}]}/>}
    <InsightLibrary key={workspace?.id} api={api} workspace={workspace?.id}/></>
  const conversations=workspace && mode==='members'
      ? <AgentTeams key={workspace.id} workspaceId={workspace.id} userId={user.id} userName={user.nickname??user.email}
          memberChatsOnly writable={workspace.role!=='viewer'} canManage={false} api={api} feed={feed}/>
      : <AgentConversations key={workspace?.id} workspaceId={workspace?.id} api={api} user={user}
          initialDevice={initialDevice} initialDeviceView={initialDeviceView} initialSession={initialSession}/>
  return compact ? <>
    <header className="mw-heading mw-chat-heading"><h1>会话</h1>{channelSwitch}</header>
    {conversations}
  </> :
    <DesktopChatWorkbench title="Chat" controls={channelSwitch}>{conversations}</DesktopChatWorkbench>
}
