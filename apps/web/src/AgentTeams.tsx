import {TeamParallel,type ParallelPlan} from './TeamParallel'
import {MemberName} from './components/MemberName'
import { BackendPausedError } from './backendConnection'
import { useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { serviceOrigin } from './service-origin'
import { Alert, Button, Card, Drawer, Dropdown, Form, Input, List, Modal, Popconfirm, Select, Space, Switch, Tag, Typography } from 'antd'
import { ArrowLeftOutlined, DownOutlined, EllipsisOutlined, InboxOutlined, MessageOutlined, PlusOutlined, TeamOutlined, UsergroupAddOutlined, UserOutlined } from '@ant-design/icons'
import { agentOption, IdentityOptionRow, IdentitySelect, type IdentityOption } from './components/IdentitySelect'
import { ServerLinkContext, chatRequestId, useWorkbench, useWorkbenchSelection, saveDraft, useThreadBack, type Api } from './mobile/transport'
import { settleTeamDraft } from './mobile/chat-drafts'
import { refreshWhenVisible, teamFeed } from './mobile/team-refresh'
import type { TeamRoomFeed, TeamMessage as Message, TeamProcess } from './mobile/team-room-feed'
import { ExecutionTimeline } from './components/chat/ExecutionTimeline'
import { teamTimeline } from './components/chat/execution-timeline'
import { playPetCompletion, useNativeBack, useServiceRecovering, type PetState } from '@vacp/mobile-ui'
import { ChatHeading, ChatPanel, ConversationListButton, type ConversationActivity, RecentConversations, useConversationList, useChatAttachments, type ChatFileLimits, type ChatMessage, type ChatSenderRef } from './components/chat'
import { ConversationActionDialog,type ConversationAction } from './components/chat/ConversationList'
import { AgentDeviceViewSwitch,type AgentDeviceView } from './AgentPluginLogins'
import { MobileSheet } from './mobile/MobileSheet'
import { ChatReconnect, DesktopChatWorkbench } from './components/chat/ChatPanel'
import { ThoughtChain } from '@ant-design/x'
import { deviceLabel } from './components/device-label'
import { useConversationSearch } from './components/chat/ConversationSearch'
import { ChatStarters } from './components/chat/ChatStarters'
import { teamActivityRevision } from './components/chat/team-task-state'
import { TeamTaskCard } from './components/chat/TeamTaskCard'
import {deletionPrefix,visibleMessages} from './components/chat/local-message-deletion'
import {usePageVisible} from './usePageVisible'
import {ListSkeleton,visibleTail} from './mobile/RecentChats'
import {httpStatus,isAccessDenied} from './mobile/access-denied'
import {messageMark,roomMark,type RoomTail} from './mobile/conversation-index'
import './agent-teams.css'

type TeamRole = {id:string;name:string}
type Participant = { id:string; name:string; kind:'human'|'agent'; online:boolean; runtime?:'mock'|'dsh'|null; canInvite?:boolean; canInvoke?:boolean; canParallel?:boolean; roles?:TeamRole[];
  email?:string;nickname?:string|null;instanceId?:string;sharedDevice?:boolean; memberName?:string;
  sessionMembers?:boolean; nodeId?:string; hostName?:string; serviceAlias?:string; duty?:'worker'|'reviewer'; binding?:'fixed'|'task'; instructions?:string; version?:number; configVersion?:number }
type MemberFields = {displayName:string;nodeId:string;duty:'worker'|'reviewer';binding:'fixed'|'task';instructions?:string;roles?:string[]}
type RoomSettings = { dshTeamwork:boolean; name:string|null; createdBy:string|null; replyMode:'mention'|'leader'; leaderId:string|null }
type Room = RoomSettings & { tail?:RoomTail|null; activityStatus?:ConversationActivity|null; messageSync?:boolean; memberChat:boolean; canDissolve?:boolean; canRename?:boolean; personalLabel?:string|null; id:string; kind:'group'|'direct'; updatedAt?:string; participants:Participant[];roles?:TeamRole[] }
type Group = { name:string; userIds?:string[]; agentIds?:string[] }
type Enrollment = { id:string; name:string; token:string }

const taskStatus:Record<string,string> = {running:'正在处理',queued:'等待回复',offline:'等待 Agent 上线',
  expired:'等待超时，未执行',waiting:'等待子任务',succeeded:'已完成',unknown:'执行结果待确认',failed:'执行失败'}

function agentBubble(id:string,author:string,state:string|null,result:string|null,draft?:string|null,process?:TeamProcess|null):ChatMessage {
  const running=state==='running'
  const progress=process?.length ? <ExecutionTimeline events={teamTimeline(process)} running={running} outcome={state??undefined}/> : undefined
  return {id,role:'assistant',author,text:result??draft??(running && progress?'':taskStatus[state??'']??'等待回复'),
    progress,
    status:draft?'streaming':state==='running'?'loading':state==='failed'?'error':
      state==='expired'||state==='unknown'?undefined:'success'}
}

const participantLabel=(item:Participant)=>item.name+(item.kind==='agent'
  ? ' · '+(item.runtime==='dsh'?'DSH':'Mock Agent')+(item.online?' 在线':' 离线') : '')

function participantOption(item:Participant):IdentityOption {
  if (item.kind==='agent') {
    const option=agentOption({...item,client:item.runtime==='dsh'?'DeepSeek Harness':'Mock Agent'})
    return item.canInvite===false ? {...option,disabled:true,detail:option.detail+' · 无邀请权限'} : option
  }
  // The directory already promotes the nickname to name on older servers.
  const name=item.nickname?.trim() || item.name.trim() || item.email || '工作空间成员'
  return {value:item.id,kind:'human',name,label:name,
    detail:item.email && item.email!==name ? item.email : '工作空间成员'}
}

function CreateConversation({compact,title,open,onClose,children}:{
  compact:boolean;title:string;open:boolean;onClose:()=>void;children:React.ReactNode
}) {
  return compact ? <MobileSheet title={title} open={open} onClose={onClose}>{children}</MobileSheet>
    : <Modal title={title} open={open} onCancel={onClose} footer={null} destroyOnHidden>{children}</Modal>
}

function TeamMentions({room,leader,busy,compact,onMention}:{
  room:Room; leader?:Participant; busy:boolean; compact:boolean; onMention:(part?:Participant)=>void
}) {
  const [open,setOpen]=useState(false)
  useNativeBack('popup',compact && open,()=>setOpen(false))
  const shortcut=room.replyMode==='mention' && leader && leader.canInvoke!==false ? leader : undefined
  const members=leader ? [leader,...room.participants.filter(p=>p!==leader)] : room.participants
  return <Space.Compact className="team-mention-tools">
    {shortcut && <Button type="text" size="small" disabled={busy} title={'点名 '+shortcut.name}
      onClick={()=>onMention(shortcut)}>@ Leader</Button>}
    <Dropdown placement="topLeft" trigger={['click']} open={open && !busy} onOpenChange={setOpen}
      menu={{className:'team-mention-menu',items:[
        ...members.map(part=>({
          key:part.kind+':'+part.id,
          label:<IdentityOptionRow option={participantOption(part)} prefix={part===leader?'Leader · ':undefined}
            suffix={part.kind==='agent' && part.canInvoke===false?'未授权':undefined}/>,
          disabled:part.kind==='agent' && part.canInvoke===false,
          onClick:()=>{setOpen(false);onMention(part)},
        })),
        {key:'all',icon:<TeamOutlined/>,label:'@ 全体',onClick:()=>{setOpen(false);onMention()}},
      ]}}>
      <Button type="text" size="small" disabled={busy} aria-label="选择点名成员"
        aria-haspopup="menu" aria-expanded={open && !busy} title="选择点名成员"
        icon={shortcut?<DownOutlined/>:undefined}>{!shortcut && '@ 成员'}</Button>
    </Dropdown>
  </Space.Compact>
}

export function AgentTeams({ workspaceId,userId,userName,writable,canManage,canMaintain,api,feed,memberChatsOnly=false,initialRoom }: {
  initialRoom?:string
  workspaceId:string; userId:string; userName:string; writable:boolean; canManage:boolean; canMaintain?:boolean; api:Api; feed?:TeamRoomFeed; memberChatsOnly?:boolean
}) {
  const base = 'workspaces/' + workspaceId + '/agent-teams'
  const selectionCache=useWorkbenchSelection(userId,workspaceId)
  const selectionSlot=memberChatsOnly?'member-room':'team-room'
  const [view,setView]=useState<AgentDeviceView>(()=>selectionCache.get('team-view')==='space'?'space':'mine')
  const [archived,setArchived]=useState(false)
  const roomList=base+'/rooms'+(memberChatsOnly?archived?'?kind=member&archived=1':'?kind=member':archived?'?archived=1':'')
  const [listRevision,refreshList]=useState(0)
  const listEpoch=useRef(0)
  const [roomAction,setRoomAction]=useState<{room:Room;action:ConversationAction}>()
  const restoreSelection=useRef(true)
  const [rooms,setRooms] = useState<Room[]>([])
  const [listReady,setListReady]=useState(false)
  const mine=(room:Room)=>room.kind==='direct' || room.createdBy===userId
  const visibleRooms=memberChatsOnly || view==='space' ? rooms : rooms.filter(mine)
  const [selected,setSelected] = useState('')
  const retries=useRef(new Set<string>())
  const [retryVersion,refreshRetries]=useState(0)
  const [mobileThreadOpen,setMobileThreadOpen] = useState(false)
  const [mobileMembersOpen,setMobileMembersOpen] = useState(false)
  const [messages,setMessages] = useState<Message[]>([])
  const [directory,setDirectory] = useState<Participant[]>([])
  const [creating,setCreating] = useState<'group'|'direct'>()
  const [creationPicker,setCreationPicker] = useState<'human'|'agent'|'direct'>()
  const [enrolling,setEnrolling] = useState(false)
  const [enrollment,setEnrollment] = useState<Enrollment>()
  const [text,setText] = useState('')
  const [target,setTarget] = useState<string>()
  const [reply,setReply] = useState<Pick<Message,'id'|'sender'|'body'>>()
  const [settings,setSettings] = useState<Room>()
  const [dissolvingRoom,setDissolvingRoom]=useState<Room>()
  const [dissolveError,setDissolveError]=useState('')
  const removedRooms=useRef(new Set<string>())
  const [memberEditor,setMemberEditor]=useState<{roomId:string;part?:Participant}>()
  const [managingRoom,setManagingRoom]=useState('')
  const [inviteForm]=Form.useForm<Pick<Group,'userIds'|'agentIds'>>()
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const recovering=useServiceRecovering()
  const [streamAttempt,setStreamAttempt]=useState(0)
  const [refreshError,setRefreshError] = useState('')
  const [messageError,setMessageError] = useState('')
  const [fileLimits,setFileLimits] = useState<ChatFileLimits>()
  const {transport,compact,drafts,conversations,pullRefresh,returnToSource}=useWorkbench()
  const foreground=usePageVisible()
  const origin=useContext(ServerLinkContext)?.origin??window.location.origin
  const roomFeed=useMemo(()=>feed ?? teamFeed(transport,api,origin,userId),[feed,transport,api,origin,userId])
  const [history,setHistory]=useState({available:false,loading:false})
  const limitsCache=useMemo(()=>({expires:0}),[base,userId,api])
  const {visible,footer:conversationFooter,rememberPosition}=useConversationList(roomList,visibleRooms.length,!mobileThreadOpen)
  useNativeBack('popup',Boolean(dissolvingRoom),()=>{if(!busy)setDissolvingRoom(undefined)})
  useNativeBack('overlay',Boolean(creating || settings || memberEditor || managingRoom || mobileMembersOpen),()=>{
    if(memberEditor){if(!busy)setMemberEditor(undefined)}
    else if(managingRoom){if(!busy)setManagingRoom('')}
    else if(creationPicker)setCreationPicker(undefined)
    else if(creating)closeCreation()
    else if(settings){if(!busy)setSettings(undefined)}
    else setMobileMembersOpen(false)
  })
  const closeRoom=useThreadBack(mobileThreadOpen,selected??'',()=>{
    setMobileThreadOpen(false);setMobileMembersOpen(false)
    if(compact) {
      setSelected('')
      if(initialRoom===selected && returnToSource)returnToSource()
      else refreshList(n=>n+1)
    }
  })
  const draftKey=selected ? base+'/rooms/'+selected : ''
  const attachments = useChatAttachments(fileLimits,busy,setError,draftKey)
  function edit(value:string){setText(value);saveDraft(drafts,draftKey,{text:value})}
  const clearAttachments = attachments.clear
  const composer = useRef<ChatSenderRef>(null)
  const pendingMessage = useRef<{key:string; id:string} | null>(null)
  const sendingMessage = useRef(false)
  const activeRoom = useRef(selected)
  activeRoom.current = selected
  const current = rooms.find(room=>room.id===selected)
  const sync=current?.messageSync===true
  const canEditRoom=current?.kind==='group' && writable && (canManage || canMaintain || current.createdBy===userId)

  function removeRoom(id:string,dissolved=false) {
    if (dissolved) removedRooms.current.add(id)
    roomFeed.forget(base+'/rooms/'+id)
    conversations?.forget(base+'/rooms/'+id)
    if (selectionCache.get(selectionSlot)===id) selectionCache.remove(selectionSlot)
    setRooms(previous=>previous.filter(room=>room.id!==id))
    drafts?.delete(base+'/rooms/'+id)
    if (activeRoom.current!==id) return
    closeRoom()
    if (!compact) setSelected('')
  }

  async function dissolveRoom() {
    if (!dissolvingRoom || busy) return
    setBusy(true)
    setDissolveError('')
    try {
      await api(base+'/rooms/'+dissolvingRoom.id,'DELETE')
      removeRoom(dissolvingRoom.id,true)
      setDissolvingRoom(undefined)
      setSettings(undefined)
      setManagingRoom('')
    } catch(cause) {
      if (httpStatus(cause)===404) {
        removeRoom(dissolvingRoom.id)
        setDissolvingRoom(undefined)
        setSettings(undefined)
      } else setDissolveError(cause instanceof Error?cause.message:'无法解散会话')
    } finally {setBusy(false)}
  }
  const lastTask = messages.at(-1)
  const jobState = lastTask?.agentStatus
  let petState: PetState = 'idle'
  if (busy || jobState === 'queued') petState = 'thinking'
  if (jobState === 'running' || lastTask?.childTasks.some(task => task.status === 'running')) petState = 'working'
  if (jobState === 'unknown') petState = 'notification'
  if (jobState === 'failed') petState = 'error'

  useEffect(()=>{
    if (!limitsCache.expires) setFileLimits(undefined)
    return refreshWhenVisible(async active=>{
      const remaining=limitsCache.expires-Date.now()
      if (remaining>0) return remaining
      try {
        const limits=await api<ChatFileLimits>(base+'/file-relay-settings')
        if(active()){setFileLimits(limits);limitsCache.expires=Date.now()+300_000}
        return 300_000
      } catch { if(active())setFileLimits(undefined);return 15_000 }
    })
  },[base,api,limitsCache])

  function title(room:Room) {
    return room.personalLabel ?? room.name ?? room.participants.find(part=>part.id!==userId)?.name ?? '私聊'
  }

  function setRoomView(next:AgentDeviceView) {
    setView(next)
    selectionCache.set('team-view',next)
    if(next==='mine' && current && !mine(current)){setSelected('');setMobileThreadOpen(false)}
  }

  function actionsFor(room:Room):ConversationAction[] {
    const entries:ConversationAction[]=[{
      kind:archived?'restore':'archive',
      detail:archived?'将恢复到你的会话列表。':'将从你的会话列表移除，可在「已归档」恢复。房间和聊天记录会保留。',
      async run(){
        await api(base+'/rooms/'+room.id+'/archive','PUT',{archived:!archived})
        listEpoch.current++
        removeRoom(room.id)
        refreshList(n=>n+1)
      },
    }]
    if(room.canRename)entries.unshift({kind:'rename',async run(next){
      const {title:saved}=await api<{title:string}>(base+'/rooms/'+room.id+'/title','PUT',{title:next})
      listEpoch.current++
      setRooms(previous=>previous.map(item=>item.id!==room.id ? item :
        item.kind==='direct'?{...item,personalLabel:saved}:{...item,name:saved}))
      refreshList(n=>n+1)
    }})
    return entries
  }

  // The list subscription can predate the current thread. Always close
  // the latest detail and its overlays when access is explicitly denied.
  const dismissUnavailable=useEffectEvent((room?:string,missing=false)=>{
    if(room && selected!==room)return
    setMessages([]);setSettings(undefined);setDissolvingRoom(undefined)
    setMemberEditor(undefined);setManagingRoom('');setRoomAction(undefined)
    if(room && missing)return removeRoom(room)
    if(room)setRooms(previous=>previous.filter(item=>item.id!==room))
    else {setRooms([]);restoreSelection.current=false}
    if(selected)closeRoom()
    if(!compact)setSelected('')
  })
  useEffect(()=>refreshWhenVisible(async active=>{
    const epoch=listEpoch.current
    try {
      const next=await api<Room[]>(roomList)
      if (active() && epoch===listEpoch.current) {
        const visible=next.filter(room=>!removedRooms.current.has(room.id))
        setRooms(visible);setRefreshError('');setListReady(true)
        if(!archived)conversations?.observe(visible.flatMap(row=>{
          const tail=visibleTail(row,origin,userId,workspaceId)
          return tail || row.tail===null?[{key:base+'/rooms/'+row.id,seen:roomMark(tail)}]:[]
        }))
        if (restoreSelection.current && !archived) {
          restoreSelection.current=false
          const previous=initialRoom??(compact?undefined:selectionCache.get(selectionSlot))
          const saved=visible.find(room=>room.id===previous)
          if (saved) {
            if(!memberChatsOnly && !mine(saved))setRoomView('space')
            setSelected(saved.id)
            setMobileThreadOpen(true)
          } else if(initialRoom)setError('会话已归档或无权访问')
          else if(previous)selectionCache.remove(selectionSlot)
        }
      }
      return 30_000
    } catch (cause) {
      if (active() && epoch===listEpoch.current && !(cause instanceof BackendPausedError)) {
        if(isAccessDenied(cause))dismissUnavailable()
        setRefreshError('无法刷新会话列表，正在重试')
      }
      return 5000
    }
  }),[roomList,api,selectionCache,selectionSlot,listRevision,pullRefresh,conversations,initialRoom,compact,origin,userId,workspaceId])

  const messagesRoom=useRef('')
  const [loadedRoom,setLoadedRoom]=useState('')
  useEffect(()=>{
    if(draftKey && current && !archived)conversations?.visit(draftKey)
  },[draftKey,!!current,conversations,archived])
  useEffect(()=>{
    if(!draftKey || !foreground || loadedRoom!==draftKey || archived)return
    const mark=messageMark(messages)
    if(mark)conversations?.seen(draftKey,mark)
  },[draftKey,foreground,loadedRoom,messages,conversations,archived])
  useEffect(()=>{
    setStreamAttempt(0)
    setHistory({available:false,loading:false})
    if(messagesRoom.current!==draftKey){setMessages([]);setLoadedRoom('');messagesRoom.current=draftKey}
    setMessageError('')
    setTarget(drafts?.get(draftKey)?.target)
    setReply(drafts?.get(draftKey)?.quote)
    pendingMessage.current=drafts?.get(draftKey)?.attempt??null
    setText(drafts?.get(draftKey)?.text??'')
    if (!selected) return
    let pendingTasks = new Set<string>()
    let lastActivity: string | undefined
    return roomFeed.listen(draftKey,{
      connection:setStreamAttempt,
      history(available,loading) {
        setHistory(prev=>prev.available===available && prev.loading===loading ? prev : {available,loading})
      },
      messages(next) {
        if (next.some(item=>item.agentStatus==='succeeded' && pendingTasks.has(item.id))) playPetCompletion()
        pendingTasks = new Set(next.filter(item=>['queued','running','waiting','offline'].includes(item.agentStatus ?? '')).map(item=>item.id))
        const activity = teamActivityRevision(next)
        if (lastActivity !== undefined && activity !== lastActivity) refreshList(n=>n+1)
        lastActivity = activity
        setMessages(next)
        setLoadedRoom(draftKey)
        setMessageError('')
      },
      error(cause) {
        if(cause instanceof BackendPausedError)return
        if(isAccessDenied(cause)){
          dismissUnavailable(selected,httpStatus(cause)===404)
          setError('会话已移除或无权访问')
          return
        }
        setMessageError(cause instanceof Error ? cause.message : '无法读取消息，正在重试')
      },
    },sync)
  },[selected,roomFeed,draftKey,drafts,sync])

  async function run(action:()=>Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() }
    catch (cause) { if(!(cause instanceof BackendPausedError)) setError(cause instanceof Error ? cause.message : '操作失败') }
    finally { setBusy(false) }
  }

  function open(kind:'group'|'direct') {
    return run(async ()=>{
      setDirectory(await api(base+'/directory'))
      setCreating(kind)
    })
  }

  function enroll({name}:{name:string}) {
    return run(async ()=>{
      const registered=await api<Enrollment>('workspaces/'+workspaceId+'/mock-nodes','POST',{name})
      setEnrollment(registered)
      setDirectory(previous=>[...previous,{id:registered.id,name:registered.name,kind:'agent',online:false}])
    })
  }

  function closeCreation() {
    if (busy) return
    setCreating(undefined)
    setCreationPicker(undefined)
    setEnrolling(false)
    setEnrollment(undefined)
  }

  function create(values:Group|{participant:string}) {
    return run(async ()=>{
      const data = 'participant' in values
        ? {kind:'direct',userIds:values.participant.startsWith('human:')?[values.participant.slice(6)]:[],
          agentIds:values.participant.startsWith('agent:')?[values.participant.slice(6)]:[]}
        : {kind:'group',name:values.name,userIds:values.userIds??[],agentIds:values.agentIds??[]}
      const created = await api<{id:string}>(base+'/rooms','POST',data)
      setRooms(await api(roomList))
      openRoom(created.id)
      setCreating(undefined)
      setCreationPicker(undefined)
      setEnrolling(false)
      setEnrollment(undefined)
    })
  }

  function send(value:string,parallel?:ParallelPlan,done?:()=>void) {
    if (!current || busy || sendingMessage.current || (!value.trim() && !attachments.hasFiles)) return
    const submitted=drafts?.get(draftKey)
    sendingMessage.current=true
    return run(async ()=>{
      const files=await attachments.encode(api,base+'/rooms/'+current.id)
      const payload={content:value.trim(),...(parallel ? {agentId:parallel[0].agentId,parallel,gitMode:'worktree'} : {agentId:targetAgent?.id}),replyToMessageId:reply?.id,files}
      const key=JSON.stringify([current.id,payload])
      const latest=drafts?.get(draftKey)
      const previous=latest?.attempt ?? (activeRoom.current===current.id ? pendingMessage.current : undefined)
      const attempt=previous?.key===key ? previous : {key,id:chatRequestId()}
      const version=latest===submitted ? submitted?.version??0 : undefined
      if (latest?.attempt?.id===submitted?.attempt?.id || latest?.attempt?.id===attempt.id) {
        if (activeRoom.current===current.id) pendingMessage.current=attempt
        saveDraft(drafts,draftKey,{attempt})
      }
      const clientMessageId=attempt.id
      await api(base+'/rooms/'+current.id+'/messages','POST',{...payload,clientMessageId})
      done?.()
      roomFeed.refresh(draftKey)
      const unchanged=drafts ? settleTeamDraft(drafts,draftKey,clientMessageId,version) : pendingMessage.current?.id===clientMessageId
      if (activeRoom.current!==current.id) return
      if (pendingMessage.current?.id===clientMessageId) pendingMessage.current=null
      if (unchanged) {
        setText('')
        clearAttachments()
        setTarget(undefined)
        setReply(undefined)
      }
    }).finally(()=>{sendingMessage.current=false})
  }

  function mention(participant?:Participant) {
    if (!writable || busy) return
    setMobileMembersOpen(false)
    if (participant?.kind==='agent') {
      if (participant.canInvoke===false) return
      setTarget(participant.id)
      saveDraft(drafts,draftKey,{target:participant.id})
      requestAnimationFrame(()=>composer.current?.focus())
      return
    }
    const element=composer.current?.inputElement
    const input=element instanceof HTMLTextAreaElement ? element : element?.querySelector('textarea')
    const start=input?.selectionStart ?? text.length
    const end=input?.selectionEnd ?? start
    const before=text.slice(0,start)
    const after=text.slice(end)
    const mentionText=(before && !/\s$/.test(before) ? ' ' : '')+'@'+(participant?.name ?? '全体')+
      (/^\s/.test(after) ? '' : ' ')
    const draft=before+mentionText+after
    if (draft.length>16000) {
      setError('消息已接近 16000 字上限，无法插入点名')
      return
    }
    setError('')
    if (!participant) {setTarget(undefined);saveDraft(drafts,draftKey,{target:undefined})}
    edit(draft)
    requestAnimationFrame(()=>{
      input?.focus()
      input?.setSelectionRange(start+mentionText.length,start+mentionText.length)
    })
  }

  function saveSettings(values:RoomSettings) {
    if (!settings) return
    return run(async()=>{
      const saved=await api<RoomSettings>(base+'/rooms/'+settings.id+'/settings','PATCH',
        {...(values.name!==settings.name && {name:values.name}),
         ...(values.dshTeamwork!==settings.dshTeamwork && {dshTeamwork:values.dshTeamwork}),
         ...(values.replyMode!==settings.replyMode && {replyMode:values.replyMode}),
         ...((values.leaderId??null)!==settings.leaderId && {leaderId:values.leaderId??null})})
      setRooms(previous=>previous.map(room=>room.id===settings.id ? {...room,...saved} : room))
      setSettings(undefined)
    })
  }

  function openMember(part?:Participant) {
    if (!current) return
    setMobileMembersOpen(false)
    const roomId=current.id
    return run(async()=>{
      if (!part) setDirectory(await api(base+'/directory'))
      setSettings(undefined)
      setMemberEditor({roomId,part})
    })
  }

  function manageMembers() {
    if (!current) return
    const id=current.id
    return run(async()=>{
      const people=await api<Participant[]>(base+'/directory')
      setDirectory(people)
      setSettings(undefined)
      setMobileMembersOpen(false)
      inviteForm.resetFields()
      setManagingRoom(id)
    })
  }

  function inviteMembers(values:Pick<Group,'userIds'|'agentIds'>) {
    return run(async()=>{
      await api(base+'/rooms/'+managingRoom+'/participants','POST',{userIds:values.userIds??[],agentIds:values.agentIds??[]})
      inviteForm.resetFields()
      setRooms(await api(roomList))
    })
  }

  function removeMember(part:Participant) {
    return run(async()=>{
      await api(base+'/rooms/'+managingRoom+'/participants/'+part.kind+'/'+part.id,'DELETE')
      setRooms(await api(roomList))
    })
  }

  function saveMember(values:MemberFields) {
    if (!memberEditor) return
    const {roomId,part}=memberEditor
    return run(async()=>{
      const path=base+'/rooms/'+roomId+'/agent-members'
      const available=rooms.find(room=>room.id===roomId)?.roles??[]
      const roles=(values.roles??[]).map(value=>available.some(role=>role.id===value)?{id:value}:{name:value})
      await api(part ? path+'/'+part.id : path,part?'PATCH':'POST',{...values,roles,version:part?.configVersion??part?.version})
      setMemberEditor(undefined)
      setRooms(await api(roomList))
    })
  }

  const options = (kind:'human'|'agent') => directory.filter(item=>item.kind===kind)
    .map(participantOption)
  const peopleOptions=options('human')
  const agentOptions=options('agent')
  const directOptions=directory.filter(item=>!item.sharedDevice && (!memberChatsOnly || item.kind==='human'))
    .map(item=>({...participantOption(item),value:item.kind+':'+item.id}))
  const roster=rooms.find(room=>room.id===managingRoom)
  const invited=Form.useWatch([],inviteForm)
  const connectorCommand=enrollment ? [
    "$env:VACP_URL='"+serviceOrigin()+"'",
    "$env:VACP_NODE_TOKEN='"+enrollment.token+"'",
    'node connectors/mock/worker.mjs',
  ].join('\n') : ''
  const agents=current?.participants.filter(item=>item.kind==='agent')??[]
  const leader=agents.find(agent=>agent.id===current?.leaderId)
  const targetAgent=agents.find(agent=>agent.id===target && agent.canInvoke!==false)
  const mentionAll={key:'all',label:'@ 全体',disabled:busy}
  const modeLabel=current?.replyMode==='leader' ? (compact?'逐条回复':'Leader 回复每条人类消息') : '点名回复'
  const prefix=deletionPrefix(origin,userId,workspaceId,selected)
  const [deletions,refreshDeletions]=useState(0)
  const [pendingDelete,setPendingDelete]=useState<{prefix:string;id:string}>()
  const confirmDelete=pendingDelete?.prefix===prefix && current?.memberChat
  useNativeBack('popup',Boolean(confirmDelete),()=>setPendingDelete(undefined))
  useEffect(()=>{
    if(!current?.memberChat) return
    const changed=(event:Event)=>{
      const key=event instanceof StorageEvent ? event.key : (event as CustomEvent<string>).detail
      if (!key || key.startsWith(prefix)) refreshDeletions(value=>value+1)
    }
    window.addEventListener('storage',changed)
    window.addEventListener('vacp-dm-hidden',changed)
    return ()=>{window.removeEventListener('storage',changed);window.removeEventListener('vacp-dm-hidden',changed)}
  },[prefix,current?.memberChat])
  const visibleMessagesInRoom=useMemo(()=>{
    if(!current?.memberChat) return messages
    try {return visibleMessages(localStorage,prefix,messages)} catch {return messages}
  },[messages,prefix,current?.memberChat,deletions])
  function deleteLocal(id:string) {
    try {
      localStorage.setItem(prefix+id,'1')
      if(reply?.id===id){setReply(undefined);saveDraft(drafts,draftKey,{quote:undefined})}
      window.dispatchEvent(new CustomEvent('vacp-dm-hidden',{detail:prefix+id}))
    } catch {setError('无法保存本机删除记录，请检查设备存储。')}
  }
  // 任何 state（busy/输入框文字等）变化都会重渲组件，transcript 重建成本高，必须记忆化。
  const transcript:ChatMessage[]=useMemo(()=>{
    const messagesById=new Map(visibleMessagesInRoom.map(message=>[message.id,message]))
    return visibleMessagesInRoom.flatMap(msg=>{
    const reference=msg.replyToMessageId ? messagesById.get(msg.replyToMessageId) : undefined
    const items:ChatMessage[]=[{id:msg.id,role:'user',text:msg.body,author:msg.sender,timestamp:msg.createdAt,own:msg.senderId===userId,
      quote:msg.replyToMessageId && <blockquote className="agent-teams-quote">
        {reference?.sender??'历史消息'} · {reference?.body.slice(0,140)||'附件或引用'}
      </blockquote>,
      files:msg.files?.filter(file=>!file.taskId).map(file=>({key:file.id,name:file.expired?file.name+'（已过期）':file.name,byte:file.bytes,type:'file',
        previewPath:!file.expired && file.bytes<=256*1024 && /\.(?:png|jpe?g|gif|webp)$/i.test(file.name)?base+'/rooms/'+selected+'/files/'+file.id+'/preview':undefined,
        downloadUrl:file.expired?undefined:'/api/v1/'+base+'/rooms/'+selected+'/files/'+file.id})),
      actions:[...(writable ? [{key:'quote',label:'引用',onItemClick:()=>{
        const quote={id:msg.id,sender:msg.sender,body:msg.body}
        setReply(quote)
        saveDraft(drafts,draftKey,{quote})
      }}] : []),...(current?.memberChat ? [{key:'delete-local',label:'从本机删除',onItemClick:()=>setPendingDelete({prefix,id:msg.id})}] : [])],
    }]
    const delivery=(task?:string)=>({path:base+'/rooms/'+selected+'/files',files:msg.files?.filter(file=>file.taskId && file.taskId===task)??[]})
    const showTask=current?.kind==='group' && Boolean(msg.taskId)
    const assignments=(msg.childTasks??[]).map(task=>{
      const reply=agentBubble(task.id,task.agentName+' · 子任务',task.status,task.result,task.draft,task.process)
      reply.delivery=delivery(task.id)
      if (showTask) reply.text=task.result??task.draft??''
      else items.push(reply)
      return {task,reply}
    })
    if (msg.agentName || showTask) {
      const response=agentBubble(msg.id+'-reply',msg.agentName??'Agent',msg.agentStatus,msg.agentReply,msg.agentDraft,msg.agentProcess)
      if (writable && !archived && msg.senderId===userId && msg.taskId && msg.canRetry &&
          (msg.agentStatus==='failed' || msg.agentStatus==='expired') && !retries.current.has(msg.id) &&
          agents.some(agent=>agent.id===msg.targetAgentId && agent.canInvoke!==false)) {
        response.actions=[{key:'retry',label:'重试',onItemClick:()=>{
          if (activeRoom.current!==selected || retries.current.has(msg.id)) return
          retries.current.add(msg.id)
          refreshRetries(n=>n+1)
          setError('')
          void api(draftKey+'/messages','POST',{retryMessageId:msg.id})
            .then(()=>roomFeed.refresh(draftKey)).catch(e=>{
              retries.current.delete(msg.id)
              refreshRetries(n=>n+1)
              if (activeRoom.current===selected) setError(e instanceof Error?e.message:'重试失败')
            })
        }}]
      }
      response.delivery=delivery(msg.taskId)
      if (showTask) {
        response.text=msg.agentReply??msg.agentDraft??''
        response.progress=<>{response.progress}<TeamTaskCard message={msg} items={assignments}/></>
        response.summary=undefined
      } else if (msg.childTasks?.length) {
        response.summary=<>{response.summary}<ThoughtChain items={msg.childTasks.map(task=>({
          key:task.id, title:task.agentName, description:taskStatus[task.status]??task.status,
          status:task.status==='succeeded'?'success':task.status==='failed'?'error':
            task.status==='running'?'loading':undefined,
        }))}/></>
      }
      items.push(response)
    }
    return items
  })
  },[visibleMessagesInRoom,writable,base,selected,current,userId,drafts,draftKey,api,archived,retryVersion,roomFeed])
  function openRoom(id:string) {
    rememberPosition()
    setError('')
    restoreSelection.current=false
    if(!archived)selectionCache.set(selectionSlot,id)
    setSelected(id)
    setMobileMembersOpen(false)
    setMobileThreadOpen(true)
  }

  const roomKind=(room:Room)=>room.kind==='group'?'群聊':'私聊'
  const search=useConversationSearch(visibleRooms, title, visible)
  const actions=writable && !archived && <Space size={4} wrap className={compact?'mw-inline-actions':undefined}>
    {!memberChatsOnly && <Button size="small" type={compact?'text':'primary'} icon={compact?<UsergroupAddOutlined aria-hidden/>:<PlusOutlined aria-hidden/>}
      disabled={busy} onClick={()=>void open('group')}>新建群聊</Button>}
    <Button size="small" type={compact?'text':'default'} icon={compact?<MessageOutlined aria-hidden/>:undefined}
      disabled={busy} onClick={()=>void open('direct')}>发起私聊</Button>
  </Space>
  const welcome=archived ? {title:visibleRooms.length?'选择已归档会话':'暂无已归档会话'} : memberChatsOnly ? {title:rooms.length?'选择成员私聊':'暂无成员私聊',description:writable?'点击「发起私聊」选择工作空间成员。':undefined} : visibleRooms.length ? {title:'选择会话',description:'选择群聊或私聊查看消息。'}
    : {title:'暂无团队会话',description:writable?'可以新建群聊或发起私聊。':undefined}
  const listNotice=!recovering && (refreshError || error) && <Alert type={error?'error':'warning'} title={error||refreshError} showIcon/>
  const members=current?.kind==='group' && <div className="agent-teams-members">
    <div className="agent-teams-members-heading">
      <h3>群成员 <span>{current.participants.length}</span></h3>
      {canEditRoom && <Button size="small" disabled={busy} onClick={()=>void manageMembers()}>管理成员</Button>}
      {writable && <Dropdown trigger={['contextMenu','click']} destroyOnHidden
        menu={{items:[mentionAll],onClick:()=>mention()}}>
        <Button type="text" size="small" aria-haspopup="menu" aria-label="群成员操作">⋯</Button>
      </Dropdown>}
    </div>
    <ul>{current.participants.map(part=>{
      const isAgent=part.kind==='agent'
      const restricted=isAgent && part.canInvoke===false
      const label=part.name+(part.id===userId ? '（自己）' : '')
      const details=isAgent ? [part.version?deviceLabel(part,part.hostName):part.runtime==='dsh'?'DSH':'Mock Agent',
        part.id===leader?.id?'Leader':part.duty==='reviewer'?'复核':'执行',
        part.roles?.map(role=>role.name).join('、'),
        part.version?(part.binding==='task'?'按任务建会话':'固定会话'):null,part.online?'在线':'离线'].filter(Boolean).join(' · ') : null
      const identity=<>
        <span className={'agent-teams-member-avatar'+(isAgent?' is-agent':'')} aria-hidden="true">
          {isAgent?'AI':<UserOutlined/>}
        </span>
        <span className="agent-teams-member-identity">
          <span className="agent-teams-member-name" title={label}>{label}</span>
          {isAgent && (part.nickname || part.email) && <MemberName person={part}/>}
          {details && <span className="agent-teams-member-details">{details}</span>}
        </span>
      </>
      return <li key={part.kind+part.id}>{writable ? <Dropdown trigger={['contextMenu','click']} destroyOnHidden
        menu={{items:[{key:'mention',label:restricted?'设备未授权当前 Team':'@ 提及',
          disabled:busy || restricted},mentionAll,...(canEditRoom && isAgent && !restricted
            ? [{key:'edit',label:'编辑角色',disabled:busy}]:[])],onClick:({key})=>{
              if(key==='edit')void openMember(part)
              else mention(key==='all'?undefined:part)
            }}}>
        <button className="agent-teams-member" type="button" aria-haspopup="menu" aria-label={label+'的操作'}>
          {identity}
          <span className="agent-teams-member-menu" aria-hidden="true">⋯</span>
        </button>
      </Dropdown> : <div className="agent-teams-member">{identity}</div>}</li>
    })}</ul>
  </div>
  const offlineAgents=agents.filter(agent=>!agent.online)
  const offlineSummary=offlineAgents.length ? offlineAgents.map(agent=>agent.name).join('、')+' 离线' : ''
  function openRoomSettings() {
    if (!current || !canEditRoom || busy) return
    setError('')
    setSettings(current)
  }
  const header=current && <ChatHeading title={title(current)} subtitle={current.kind==='group'
    ? <span>{modeLabel}{leader && ' · Leader '+leader.name+(leader.online?'':'（离线）')+(leader.canInvoke===false?'（未授权）':'')}
        {offlineAgents.length>0 && <Tag title={offlineSummary}>{offlineAgents.length} 位 Agent 离线</Tag>}</span>
    : <span>{current.participants.map(part=>participantLabel(part)+(part.id===userId?'（自己）':part.kind==='agent' && !part.online?'（离线）':'')).join('、')}</span>}
    actions={<><ChatReconnect attempt={streamAttempt} onRetry={()=>roomFeed.reconnect(draftKey)}/>
      {current.kind==='group' && <>
      <Button size="small" type="text" icon={<TeamOutlined/>} className="agent-teams-members-toggle"
        aria-label={'群成员 · '+current.participants.length} onClick={()=>setMobileMembersOpen(true)}>{current.participants.length}</Button>
      {canEditRoom && !compact && <Button size="small" disabled={busy} onClick={openRoomSettings}>房间设置</Button>}
    </>}
      <Dropdown trigger={['click']} menu={{items:[
        ...(compact && canEditRoom ? [{key:'settings',label:'房间设置',onClick:openRoomSettings}] : []),
        ...actionsFor(current).map(action=>({key:action.kind,label:action.kind==='rename'?'重命名会话':action.kind==='archive'?'归档会话':'恢复会话',
          onClick:()=>setRoomAction({room:current,action})})),
        ...(current.canDissolve ? [{key:'dissolve',label:'解散'+roomKind(current),danger:true,onClick:()=>{setDissolveError('');setDissolvingRoom(current)}}] : []),
      ]}}><Button type="text" size="small" icon={<EllipsisOutlined/>} aria-label="会话操作" aria-haspopup="menu" disabled={busy}/></Dropdown>
    </>}/>
  const threadOpen=Boolean(current && mobileThreadOpen)
  const scopeSwitch=!memberChatsOnly && <AgentDeviceViewSwitch value={view} onChange={setRoomView} mineLabel="我的" size="small" ariaLabel="Team 会话范围"/>
  const archiveButton=<Button size={compact?'middle':'small'} type={compact?'text':'default'} aria-pressed={archived}
    icon={compact ? (archived ? <ArrowLeftOutlined aria-hidden/> : <InboxOutlined aria-hidden/>) : undefined} onClick={()=>{
      setArchived(!archived);setSelected('');setMobileThreadOpen(false);setRooms([])
    }}>{archived?'返回会话':'已归档'}</Button>
  const panel=<ChatPanel messages={messagesRoom.current===draftKey?transcript:[]}
    loadEarlier={sync && loadedRoom===draftKey && history.available
      ? {...history,onLoad:()=>roomFeed.loadEarlier(draftKey)} : undefined} conversations={{
      groupable:true,
      items:search.matches.map(room=>({key:room.id,group:roomKind(room),disabled:busy,
        label:<ConversationListButton title={title(room)} status={room.activityStatus} active={room.id===selected} disabled={busy}/>,
        icon:room.kind==='group'?<TeamOutlined title="群聊"/>:<UserOutlined title="私聊"/>})),
      activeKey:selected||undefined,onActiveChange:id=>{if(!busy)openRoom(id)},
    }} conversationActions={actions} conversationFilter={!compact && <>{listNotice}{search.filter}</>} conversationFooter={!search.searching && conversationFooter}
      header={header} backLabel={memberChatsOnly?'返回私聊列表':'返回 Team 会话列表'} onMobileBack={current?closeRoom:undefined}
      mobileThreadOpen={threadOpen} welcome={!current?welcome:undefined} sidePanel={!compact && members}
      empty={current && loadedRoom===draftKey && !messageError && writable
        ? <ChatStarters title={current.kind==='group'?'发起群聊的第一个话题':'开始这段私聊'} onChoose={!current.memberChat && !text && !busy ? value=>{
          edit(value)
          composer.current?.focus({cursor:'end'})
        } : undefined}/>
        : <Typography.Text type="secondary">{current && !messageError && loadedRoom!==draftKey?'正在读取消息…':'暂无消息'}</Typography.Text>}
      petState={recovering ? 'offline' : petState} assistantAvatarSize={compact ? 26 : undefined}
      status={attachments.progress ? <span role="status">{attachments.progress}</span> : !recovering && !streamAttempt && messageError && <Alert type="warning" title={messageError} showIcon/>}
        composer={current && writable ? { value:text, onChange:edit, onSubmit:value=>void send(value),
        senderRef:composer, submitting:busy, disabled:busy, maxLength:16000, compact,
        tools:current.kind==='group' && <><TeamMentions key={current.id} room={current} leader={leader}
          busy={busy} compact={compact} onMention={mention}/>
          <TeamParallel key={draftKey} {...{agents,target,text,busy,error}} blocked={!!reply || attachments.hasFiles || text.length>16000}
            onSend={(plan,done)=>void send(text,plan,done)}/></>,
        attachments:attachments.props, context:(reply || targetAgent || fileLimits?.enabled===false) ? <>
          {reply && <Space className="agent-teams-quote">
            <Typography.Text>引用 {reply.sender} · {reply.body.slice(0,60)||'附件'}</Typography.Text>
            <Button size="small" onClick={()=>{setReply(undefined);saveDraft(drafts,draftKey,{quote:undefined})}}>移除引用</Button>
          </Space>}
          {targetAgent && <Space wrap>
            <Tag color="blue">@{targetAgent.name}</Tag>
            <Button type="text" size="small" disabled={busy} onClick={()=>{setTarget(undefined);saveDraft(drafts,draftKey,{target:undefined})}}>取消点名</Button>
          </Space>}
          {fileLimits?.enabled===false && <Tag>附件中转已停用</Tag>}
        </> : undefined} : undefined} />
  const desktop=<><div className="desktop-chat-context"><Space wrap className="team-room-filters">{scopeSwitch}{archiveButton}</Space></div>{panel}</>
  const listTitle=archived?'已归档会话':memberChatsOnly?'成员私聊':'群聊与私聊'
  return <>
    {roomAction && <ConversationActionDialog key={roomAction.room.id+'/'+roomAction.action.kind}
      item={{id:roomAction.room.id,title:title(roomAction.room)}} action={roomAction.action} onClose={()=>setRoomAction(undefined)}/>}
    {dissolvingRoom && <Modal title={'解散'+roomKind(dissolvingRoom)+'？'} open okText="确认解散"
      okButtonProps={{danger:true,loading:busy}} cancelButtonProps={{disabled:busy}}
      cancelText="取消" onCancel={()=>{if(!busy)setDissolvingRoom(undefined)}} onOk={dissolveRoom}>
      <p>「{title(dissolvingRoom)}」将从所有成员的会话列表移除，平台上的聊天记录和附件会一并删除。</p>
      {dissolveError && <Alert title={dissolveError} type="error" showIcon/>}
    </Modal>}
    <Modal title="从本机删除这条消息？" open={Boolean(confirmDelete)} okText="删除" okButtonProps={{danger:true}}
      cancelText="取消" onCancel={()=>setPendingDelete(undefined)} onOk={()=>{
        if(confirmDelete && pendingDelete) deleteLocal(pendingDelete.id)
        setPendingDelete(undefined)
      }}>对方和你在其他设备上的聊天记录会保留。</Modal>
    {compact ? <Card className="chat-workbench agent-teams">
      {!threadOpen && <>
        {!memberChatsOnly && <div className="mw-heading">
          <h1>{archived?'已归档会话':'团队会话'}</h1>{archiveButton}
        </div>}
        <div className="mw-toolbar">
          {memberChatsOnly ? archiveButton : scopeSwitch}
          {actions}
        </div>
      </>}
      {!threadOpen && !listReady && !listNotice ? <ListSkeleton/> : !threadOpen ? <RecentConversations key={roomList} title={listTitle} hideTitle listKey={roomList} visible={visible} items={visibleRooms.map(room=>({id:room.id,title:title(room),status:room.activityStatus,
            channel:base+'/rooms/'+room.id,roomTail:visibleTail(room,origin,userId,workspaceId),userId,allowPin:!archived,
            updatedAt:room.updatedAt,detail:[roomKind(room),room.participants.length+' 位成员',
              room.participants.some(p=>p.kind==='agent' && !p.online)?'有 Agent 离线':null].filter(Boolean).join(' · '),
            icon:room.kind==='group'?<TeamOutlined/>:<UserOutlined/>}))}
            notice={listNotice} empty={welcome} disabled={busy} footer={conversationFooter} onSelect={openRoom}
            rowActions={id=>{const room=visibleRooms.find(item=>item.id===id);return room?actionsFor(room):[]}}/> : <>{listNotice}{panel}</>}
    </Card> : memberChatsOnly ? desktop : <DesktopChatWorkbench title="团队会话">{desktop}</DesktopChatWorkbench>}
    <Drawer title="群成员" open={mobileMembersOpen && Boolean(members)} onClose={()=>setMobileMembersOpen(false)}
      size="min(360px, 100%)" destroyOnHidden>
      {members}
    </Drawer>
    <Modal title="管理群成员" open={Boolean(roster && !memberEditor)} footer={null} destroyOnHidden
      onCancel={()=>{if(!busy)setManagingRoom('')}}>
      {roster && <>
        {error && <Alert type="error" title={error} showIcon/>}
        <Form form={inviteForm} layout="vertical" disabled={busy} onFinish={inviteMembers}>
          <Form.Item name="userIds" label="添加工作空间成员"><IdentitySelect mode="multiple"
            options={peopleOptions.filter(opt=>!roster.participants.some(p=>p.kind==='human' && p.id===opt.value))}
            placeholder="选择成员" notFoundContent="暂无可添加的工作空间成员"/></Form.Item>
          <Form.Item name="agentIds" label="添加 Agent"><IdentitySelect mode="multiple"
            options={agentOptions.filter(opt=>!roster.participants.some(p=>p.kind==='agent' && p.id===opt.value))}
            placeholder="选择 Agent" notFoundContent="暂无可添加的 Agent"/></Form.Item>
          <Space wrap><Button type="primary" htmlType="submit" loading={busy}
            disabled={!invited?.userIds?.length && !invited?.agentIds?.length}>添加到房间</Button>
            <Button onClick={()=>void openMember()}>新建 Agent 会话成员</Button></Space>
        </Form>
        <List header={'当前成员 · '+roster.participants.length} dataSource={roster.participants}
          rowKey={p=>p.kind+p.id} renderItem={p=><List.Item>
            <List.Item.Meta title={p.name+(p.id===userId?'（自己）':'')} description={p.kind==='agent'
              ? [p.id===roster.leaderId?'Leader':p.duty==='reviewer'?'Reviewer':'Worker',...(p.roles??[]).map(r=>r.name)].join(' · ')
              : p.id===roster.createdBy?'群聊创建者':'工作空间成员'}/>
            <Space size={0}>
              {p.kind==='agent' && <Button size="small" type="link" disabled={busy || p.canInvoke===false} onClick={()=>void openMember(p)}>编辑角色</Button>}
              {p.id!==userId && p.id!==roster.createdBy && <Popconfirm title={'将「'+p.name+'」移出房间？'}
                description={p.id===roster.leaderId?'移除 Leader 后将切换为点名回复。':undefined}
                okText="移除" cancelText="取消" onConfirm={()=>removeMember(p)}>
                <Button danger size="small" type="link" disabled={busy}>移除</Button>
              </Popconfirm>}
            </Space>
          </List.Item>}/>
      </>}
    </Modal>
    <Modal title={memberEditor ? (memberEditor.part?'编辑角色':'添加会话成员') : '房间设置'}
      open={Boolean(memberEditor || settings)} footer={null} destroyOnHidden
      onCancel={()=>{if(!busy){setMemberEditor(undefined);setSettings(undefined)}}}>
      {memberEditor && <Form<MemberFields> key={memberEditor.part?.id??'new'} layout="vertical" disabled={busy} onFinish={saveMember}
        initialValues={{displayName:memberEditor.part?.name,nodeId:memberEditor.part?.nodeId,duty:memberEditor.part?.duty??'worker',
          binding:memberEditor.part?.binding??'task',instructions:memberEditor.part?.instructions,roles:memberEditor.part?.roles?.map(role=>role.id)}}>
        {error && <Alert type="error" title={error} showIcon/>}
        <Form.Item label="成员名称" name="displayName" rules={[{required:true,whitespace:true}]}><Input maxLength={80}/></Form.Item>
        <Form.Item label="宿主实例" name="nodeId" rules={[{required:true}]}><IdentitySelect disabled={Boolean(memberEditor.part)}
          notFoundContent="请在 DSH 插件的「Chat / Team 授权」中为当前工作空间开启 Team 执行"
          options={memberEditor.part?[participantOption({...memberEditor.part,id:memberEditor.part.nodeId!,memberName:undefined})]:
            directory.filter(item=>item.sessionMembers).map(participantOption)}/></Form.Item>
        <Form.Item label="会话方式" name="binding"><Select disabled={Boolean(memberEditor.part)} options={[
          {value:'task',label:'每个任务新建独立会话'},{value:'fixed',label:'固定 Team 会话，保留成员上下文'}]}/></Form.Item>
        <Form.Item label="成员职责" name="duty"><Select options={[
          {value:'worker',label:'Worker · 执行'},{value:'reviewer',label:'Reviewer · 只读复核'}]}/></Form.Item>
        <Form.Item label="业务角色" name="roles"><Select mode="tags" optionFilterProp="label" maxCount={12}
          placeholder="选择角色，或输入名称后按回车创建" options={(current?.roles??[]).map(role=>({value:role.id,label:role.name}))}/></Form.Item>
        <Form.Item label="角色指令" name="instructions"><Input.TextArea rows={3} maxLength={2000}/></Form.Item>
        <Button htmlType="submit" type="primary" loading={busy}>{memberEditor.part?'保存角色':'添加成员'}</Button>
      </Form>}
      {settings && <Form<RoomSettings> key={settings.id} name="team-settings" initialValues={settings} layout="vertical" disabled={busy} onFinish={saveSettings}>
        {error && <Alert type="error" title={error} showIcon />}
        <Form.Item name="name" label="群聊名称" rules={[{required:true,whitespace:true,message:'请输入群聊名称'}]}>
          <Input maxLength={80} />
        </Form.Item>
        {!settings.createdBy && <Form.Item label="创建者">超管</Form.Item>}
        <Form.Item name="dshTeamwork" label="DSH 智能体团队协作" valuePropName="checked"
          extra="允许本房间的 DSH 智能体在执行新任务时调用宿主的子智能体。"><Switch/></Form.Item>
        <Form.Item name="replyMode" label="回复模式" rules={[{required:true}]}><Select options={[
          {value:'mention',label:'只响应点名'}, {value:'leader',label:'Leader 回复每条人类消息'},
        ]}/></Form.Item>
        <Form.Item name="leaderId" label="Leader" dependencies={['replyMode']} rules={[({getFieldValue})=>({
          required:getFieldValue('replyMode')==='leader',message:'请选择 Leader',
        })]}><IdentitySelect allowClear options={settings.participants.filter(part=>part.kind==='agent' && part.duty!=='reviewer').map(participantOption)}/></Form.Item>
        <Space wrap>
          <Button type="primary" htmlType="submit" loading={busy}>保存设置</Button>
          <Button onClick={()=>void manageMembers()}>管理成员</Button>
        </Space>
      </Form>}
    </Modal>
    <CreateConversation compact={compact} title={creating==='group'?'新建群聊':'发起私聊'} open={Boolean(creating)} onClose={closeCreation}>
      {error && <Alert type="error" title={error} showIcon />}
      {!compact && (!peopleOptions.length || (!memberChatsOnly && !agentOptions.length)) && <Space orientation="vertical" style={{width:'100%',marginBottom:16}}>
        {!peopleOptions.length && <Alert type="info" showIcon title="当前工作空间只有你"
          description={canManage ? '你会自动加入会话。其他用户注册后，可在工作空间成员中添加。' : '你会自动加入会话。其他用户需由工作空间管理员添加。'}
          action={canManage && <Button size="small" href="#workspace" disabled={busy}>管理成员</Button>} />}
        {!memberChatsOnly && !agentOptions.length && <Alert type="info" showIcon title="当前工作空间暂无 Team 执行节点"
          description="可选择已开启 Team 执行的在线 DSH 客户端，或登记测试 Agent。"
          action={canManage && !enrolling && <Button size="small" disabled={busy}
            onClick={()=>{setError('');setEnrolling(true)}}>登记测试 Agent</Button>} />}
      </Space>}
      {!compact && canManage && agentOptions.length>0 && !enrolling && <Button size="small" disabled={busy} style={{marginBottom:12}}
        onClick={()=>{setError('');setEnrolling(true)}}>登记测试 Agent</Button>}
      {enrolling && <Card size="small" title="登记测试 Agent" style={{marginBottom:16}}>
        {enrollment ? <>
          <Typography.Paragraph>已登记 {enrollment.name}，现在可以选择。要让它回复，请复制启动命令并在 VACP 仓库根目录的 PowerShell 中运行。</Typography.Paragraph>
          <Typography.Paragraph copyable={{text:connectorCommand,tooltips:['复制启动命令','已复制']}}>
            启动命令含仅在此处显示的节点令牌。
          </Typography.Paragraph>
          <Button size="small" onClick={()=>{setEnrolling(false);setEnrollment(undefined)}}>完成登记</Button>
        </> : <Form<{name:string}> name="team-enroll-agent" layout="vertical" disabled={busy} onFinish={enroll}>
          <Form.Item name="name" label="Agent 名称" rules={[{required:true,whitespace:true}]}><Input maxLength={80}/></Form.Item>
          <Space><Button type="primary" htmlType="submit" loading={busy}>登记 Agent</Button>
            <Button onClick={()=>setEnrolling(false)}>取消登记</Button></Space>
        </Form>}
      </Card>}
      {creating==='group' ? <Form<Group> key="group" name="team-group" layout="vertical" disabled={busy} onFinish={create}>
        <Form.Item name="name" label="群聊名称" extra={compact && '你将自动加入这个群聊。'} rules={[{required:true,whitespace:true}]}>
          <Input maxLength={80} placeholder={compact?'输入群聊名称':undefined}/>
        </Form.Item>
        {!compact && <Form.Item label="默认成员"><Tag color="blue">{userName}（自己）</Tag></Form.Item>}
        {(!compact || !!peopleOptions.length) && <Form.Item name="userIds" label="工作空间成员"><IdentitySelect mode="multiple" options={peopleOptions}
          searchable={!compact || peopleOptions.length>6}
          open={creationPicker==='human'}
          onOpenChange={open=>setCreationPicker(current=>open?'human':current==='human'?undefined:current)}
          onSelect={()=>setCreationPicker(undefined)}
          placeholder="选择其他成员" notFoundContent="暂无其他工作空间成员" /></Form.Item>}
        {(!compact || !!agentOptions.length) && <Form.Item name="agentIds" label="Agent"><IdentitySelect mode="multiple" options={agentOptions}
          searchable={!compact || agentOptions.length>6}
          open={creationPicker==='agent'}
          onOpenChange={open=>setCreationPicker(current=>open?'agent':current==='agent'?undefined:current)}
          onSelect={()=>setCreationPicker(undefined)}
          placeholder="选择 Agent" notFoundContent="暂无 Team 执行节点" /></Form.Item>}
        {compact && !agentOptions.length && <Typography.Paragraph type="secondary">在 DSH 插件中开启 Team 执行后，即可邀请该设备。</Typography.Paragraph>}
        <Button block={compact} type="primary" loading={busy} htmlType="submit">创建群聊</Button>
      </Form> : compact && !directOptions.length ? <p role="status">
        {memberChatsOnly?'还没有其他工作空间成员。请联系管理员添加成员后再发起私聊。':'暂无可私聊的成员或 Agent。请先添加工作空间成员，或在 DSH 插件中开启 Team 执行。'}
      </p> : <Form<{participant:string}> key="direct" name="team-direct" layout="vertical" disabled={busy} onFinish={create}>
        <Form.Item name="participant" label="私聊对象" rules={[{required:true}]}>
          <IdentitySelect notFoundContent="暂无可选会话对象" options={directOptions}
            searchable={!compact || directOptions.length>6}
            open={compact?creationPicker==='direct':undefined}
            onOpenChange={open=>{if(compact)setCreationPicker(open?'direct':undefined)}}
            placeholder={memberChatsOnly?'选择工作空间成员':'选择成员或 Agent'}/>
        </Form.Item>
        <Button block={compact} type="primary" loading={busy} htmlType="submit" disabled={!directOptions.length}>打开会话</Button>
      </Form>}
    </CreateConversation>
  </>
}
