import { useState } from 'react'
import { Segmented } from 'antd'
import DshConversations from './DshConversations'
import { AgentTeams } from './AgentTeams'
import type { Api, User } from './mobile/transport'
import type { TeamRoomFeed } from './mobile/team-room-feed'
import type { AgentDeviceView } from './AgentPluginLogins'

export default function ChatWorkbench({workspace,user,api,initialDevice,initialDeviceView,feed}:{
  workspace?:{id:string;role:string}|null; user:User; api:Api; initialDevice?:string; initialDeviceView?:AgentDeviceView; feed?:TeamRoomFeed
}) {
  const [mode,setMode]=useState<'dsh'|'members'>('dsh')
  return <>
    {workspace && <Segmented className="chat-channel-switch" aria-label="Chat 会话类型" value={mode} onChange={setMode}
      options={[{label:'DSH 会话',value:'dsh'},{label:'成员私聊',value:'members'}]}/>}
    {workspace && mode==='members'
      ? <AgentTeams key={workspace.id} workspaceId={workspace.id} userId={user.id} userName={user.nickname??user.email}
          memberChatsOnly writable={workspace.role!=='viewer'} canManage={false} api={api} feed={feed}/>
      : <DshConversations key={workspace?.id} workspaceId={workspace?.id} api={api} user={user}
          initialDevice={initialDevice} initialDeviceView={initialDeviceView}/>}
  </>
}
