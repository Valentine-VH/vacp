import { DshQuestionCard, type DshQuestion } from './DshQuestionCard'
import {usePageVisible} from './usePageVisible'
import { playPetCompletion, useNativeBack } from '@vacp/mobile-ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Button, Card, Drawer, Dropdown, Flex, Input, Menu, Modal, Select, Tag, Tooltip, Typography, type MenuProps } from 'antd'
import { CheckOutlined, CommentOutlined, DownOutlined, EditOutlined, InboxOutlined, MessageOutlined, NodeIndexOutlined, PaperClipOutlined, PlusOutlined, ReloadOutlined, SafetyOutlined } from '@ant-design/icons'
import type { ConversationsProps } from '@ant-design/x'
import { ChatHeading, ChatPanel, RecentConversations, useConversationList, useChatAttachments, type ChatMessage, type ChatFileLimits, type ChatSenderRef } from './components/chat'
import { agentOption, IdentitySelect } from './components/IdentitySelect'
import { DshSessionTelemetry, type SessionStats } from './DshSessionTelemetry'
import { DshTrajectory, toTraceRows, type TraceEntry } from './DshTrajectory'
import { DshTurnProgress } from './DshTurnProgress'
import { dshProgress, groupDshRounds, type RoundMessage } from './dsh-chat-rounds'
import { ConversationActionDialog, conversationDateGroup } from './components/chat/ConversationList'
import { deviceLabel as formatDeviceLabel } from './components/device-label'
import { useConversationSearch } from './components/chat/ConversationSearch'
import {AgentDeviceViewSwitch,loginDevices,type AgentDeviceView,type PluginLogin} from './AgentPluginLogins'
import {ChatStarters} from './components/chat/ChatStarters'
import { useWorkbench, useWorkbenchSelection, watch, saveDraft, chatRequestId, useThreadBack } from './mobile/transport'
import {AgentTagLabel,type AgentTag} from './AgentTags'
import './dsh-conversations.css'

type Session = { id: string; title: string; updatedAt?:number; scope:string; files:boolean; modelPicker:boolean; canChangePermissions?:boolean
  steer?:boolean; chatImages?:boolean; canRename?:boolean; canArchive?:boolean; writable?:boolean }
type Device = {online?:boolean; id: string; name: string; hostName?: string; serviceAlias?:string; instanceId?: string }
type Catalogue = { available:boolean; syncedAt?:number; unavailableReason?:'unauthorized'|'offline'; createScope?:string; sessions:Session[] }
const archiveDetail='将从 DSH 和 VACP 的会话列表移除。聊天记录保留，可在原 DSH 客户端恢复。'
type DiscoveredDevice = Device & { online?:boolean; chatAllowed?:boolean; own?:boolean; email?:string; groups:{id:string;name:string}[]; supportsGroups:boolean; tags?:AgentTag[] }
type AgentSelection = {id?:string;group:string}
type MessageAuthor = {wireId:string;name:string;own:boolean}
type Message = RoundMessage & { files?: { name: string; bytes: number; image?:number }[]; wireId?:string; author?:MessageAuthor }
type ModelSelection = {provider:string;model:string;reasoningEffort?:string}
type Choice = {id:string;name:string}
type ModelCatalogue = {teamwork?:boolean;current:ModelSelection|null;fallback:ModelSelection|null;
  groups:{id:string;name:string;models:(Choice & {reasoning?:{efforts:Choice[];defaultEffort?:string}})[]}[];
  permissions?:{current:string;options:Choice[]}}
type Frame = { type: 'snapshot'; messages: Message[]; draft: string; running?: boolean; result?:string; thinking?:boolean }
  | { type: 'message'; message: Message } | { type: 'draft'; text?: string; reset?: boolean; thinking?:boolean }
  | { type: 'authors'; authors:MessageAuthor[] }
  | { type:'question';pending:DshQuestion|null }
  | { type:'owner-action'|'desktop-action' }
  | { type: 'activity' }
  | { type: 'model'; current:ModelSelection|null }
  | { type: 'permission'; current:string }
  | { type: 'telemetry'; stats:SessionStats; trace?:TraceEntry[] }
  | { type: 'trace'; entry:TraceEntry }
  | { type: 'state'; result: string }
type Api = <T>(path: string, method?: string, body?: object) => Promise<T>
const scopePath = (scope:string) => scope==='default' ? 'dsh-conversations' : 'workspaces/'+scope+'/dsh-conversations'
const modelKey = ({provider,model}:ModelSelection) => JSON.stringify([provider,model])
function turnNotice(result?:string) {
  if (!result || result==='completed') return ''
  if (result==='upstream_error' || result==='model_gateway_unavailable') return '模型上游暂不可用。请在「模型」中检查网关线路，或选择其他模型。'
  if (result==='model_not_found') return '所选模型已不可用，请在输入框选择其他模型。'
  return 'DSH 本轮未正常完成，请在原客户端查看详情。'
}
const permissionLabels:Record<string,string> = {
  'read-only':'仅可查看','workspace-write':'工作区内修改','danger-full-access':'完全权限',auto:'自动审查',custom:'自定义',
}

export default function DshConversations({ api,initialDevice,initialDeviceView,workspaceId,user }: {
  workspaceId?:string; api:Api; initialDevice?:string; initialDeviceView?:AgentDeviceView; user:{id:string;email:string}
}) {
  const {compact}=useWorkbench()
  const selectionCache=useWorkbenchSelection(user.id,workspaceId)
  const [view,setView]=useState<AgentDeviceView>(()=>workspaceId && (initialDeviceView??selectionCache.get('agent-view'))==='space'?'space':'mine')
  const space=view==='space' ? workspaceId : undefined
  const source=scopePath(space??'default')
  const [discovery,setDiscovery]=useState<{source:string;devices:DiscoveredDevice[]}>()
  const devices=discovery?.source===source ? discovery.devices : []
  const [loading,setLoading]=useState(true)
  const [error,setError] = useState('')
  const [tagId,setTagId]=useState<string>()
  const remembered=useRef<Partial<Record<AgentDeviceView,AgentSelection>>>({})
  const selectionKey=(mode:AgentDeviceView)=>'chat-agent/'+mode
  const storedGroup=(mode:AgentDeviceView,id:string|undefined)=>id ? selectionCache.get(selectionKey(mode)+'/'+id)??'' : ''
  const [selection,setSelection]=useState<AgentSelection>(()=>{
    const id=initialDevice??selectionCache.get(selectionKey(view))
    return {id,group:storedGroup(view,id)}
  })
  const {id:selectedDevice,group:selectedGroup}=selection

  const pageVisible=usePageVisible()
  useEffect(() => {
    if (!pageVisible) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const [available,logins]=await Promise.all([
          api<DiscoveredDevice[]>(source+'/devices'),
          workspaceId ? api<PluginLogin[]>('workspaces/'+workspaceId+'/agent-plugin-sessions').catch(()=>[]) : [],
        ])
        const ownDevices=available.filter(item=>item.own ?? item.email?.toLowerCase()===user.email.toLowerCase())
        const usable=space ? available.filter(item=>item.groups.length>0) : ownDevices
        const byId=new Map(usable.map(item=>[item.id,item]))
        for(const row of loginDevices(logins)){
          if(row.plugin!=='dsh' || row.status!=='active')continue
          const id=row.instanceId===row.id?row.id:row.id+'~'+row.instanceId
          const discovered=byId.get(id)
          if(discovered)byId.set(id,{...discovered,tags:row.tags})
          else if(!space && row.userId===user.id)byId.set(id,{id,name:row.device,hostName:row.hostName,serviceAlias:row.serviceAlias,
            instanceId:row.instanceId,email:row.email,groups:[],supportsGroups:true,online:!!row.online,chatAllowed:false,tags:row.tags})
        }
        const discovered=[...byId.values()]
        if (active) {
          setDiscovery({source,devices:discovered}); setError('')
          setSelection(previous=>{
            if (previous.id) return previous
            const next=(compact || usable.length===1) ? usable[0] : undefined
            return next ? {id:next.id,group:storedGroup(view,next.id)} : previous
          })
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : '客户端列表加载失败')
      } finally {
        if (active) { setLoading(false); timer=setTimeout(load,10000) }
      }
    }
    void load()
    return () => { active=false; clearTimeout(timer) }
  },[api,compact,pageVisible,workspaceId,source,space,view,user.id,user.email,selectionCache])

  const tags=[...new Map(devices.flatMap(item=>item.tags??[]).map(tag=>[tag.id,tag])).values()]
    .sort((left,right)=>left.name.localeCompare(right.name,'zh-CN'))
  const activeTag=tags.some(tag=>tag.id===tagId)?tagId:undefined
  const matching=activeTag ? devices.filter(item=>item.tags?.some(tag=>tag.id===activeTag)) : devices
  const device=matching.find(item=>item.id===selectedDevice)
  const group=device?.groups.find(item=>item.id===selectedGroup)
  const firstGroup=device?.groups[0]?.id
  const autoGroup=compact || device?.groups.length===1
  useEffect(()=>{
    if(autoGroup && firstGroup && !group) setSelection(previous=>({...previous,group:firstGroup}))
  },[autoGroup,group,firstGroup])
  useEffect(()=>{
    if (selectedDevice && device) {
      selectionCache.set('agent-view',view)
      selectionCache.set(selectionKey(view),selectedDevice)
      if(selectedGroup) selectionCache.set(selectionKey(view)+'/'+selectedDevice,selectedGroup)
    }
  },[selectedDevice,selectedGroup,selectionCache,view,device])
  function changeView(next:AgentDeviceView) {
    if (next===view) return
    remembered.current[view]=selection
    const id=selectionCache.get(selectionKey(next))
    setSelection(remembered.current[next]??{id,group:storedGroup(next,id)})
    setView(next)
    setTagId(undefined)
    setLoading(true)
    setError('')
  }
  const deviceOptions = matching.map(item=>{
    const option=agentOption({...item,instanceId:item.instanceId || item.id,
      client:item.name==='DSH Desktop' || item.name==='DSH CLI' ? item.name : 'DeepSeek Harness',online:item.online!==false})
    if(item.online===false)return {...option,label:option.label+' · 离线'}
    return item.chatAllowed===false?{...option,disabled:true,detail:option.detail+' · Chat 未授权'}:option
  })
  const offline=device?.online===false
  const welcome = offline ? {title:'Agent 离线',description:'设备重新连接后可继续会话。'} : device?.chatAllowed===false
    ? {title:'Chat 未授权',description:'设备所有者可以在 DSH 中共享工作区。'} : device ? device.groups?.length
    ? {title:'选择 DSH 工作区',description:'选择此客户端已授权的工作区或「未分组」。'}
    : {title:'暂无可选工作区',description:device.supportsGroups
      ? '请在 DSH 的「VACP → Chat / Team 授权」打开工作区共享开关。'
      : '请将客户端的 VACP 插件更新到支持 DSH 工作区的版本。'}
    : !devices.length && space ? {title:'当前工作空间暂无可用 Agent',description:'连接并授权 Chat 的工作空间设备会显示在这里。'}
    : {title:'先选 Agent 客户端',description:'请启动 DSH 客户端，并确认已连接 VACP。'}
  return <Card title={compact ? <div className="mw-title"><h1>最近会话</h1></div> : <h1 className="chat-page-title"><CommentOutlined />DSH 会话</h1>} className="chat-workbench dsh-workbench">
    <Flex vertical gap={16} className="dsh-conversations">
      {workspaceId && <Flex align="center" wrap="wrap" gap={8} className="dsh-scope-field dsh-agent-view">
        <AgentDeviceViewSwitch value={view} onChange={changeView} mineLabel="我的" size="small"/>
        <Select<string> aria-label="按标签筛选 Agent" className="dsh-agent-tag" allowClear showSearch={false}
          value={activeTag} onChange={setTagId} placeholder="所有标签"
          options={tags.map(tag=>({value:tag.id,label:<AgentTagLabel tag={tag}/>}))}/>
      </Flex>}
      <Flex align="center" wrap="wrap" gap={8} className="dsh-scope-field">
        <Typography.Text strong>Agent 客户端</Typography.Text>
        <IdentitySelect aria-label="Agent 客户端" className="dsh-client-select" value={device?.id} loading={loading}
          placeholder={selectedDevice&&!device&&!loading&&!activeTag?'所选客户端不可用':'选择 Agent 客户端'}
          notFoundContent={space?'当前工作空间暂无可用客户端':'暂无自己的客户端'}
          options={deviceOptions} virtual={false} searchable={!compact}
          onChange={id=>setSelection({id,group:storedGroup(view,id)})} />
      </Flex>
      <Flex align="center" wrap="wrap" gap={8} className="dsh-scope-field">
        <Typography.Text strong>DSH 工作区</Typography.Text>
        <Select aria-label="DSH 工作区" className="dsh-client-select" value={group?.id} disabled={!device || offline || device.chatAllowed===false}
          placeholder={!device?'请先选择 Agent 客户端':selectedGroup&&!group?'所选工作区暂不可用':'选择 DSH 工作区或未分组'}
          options={device?.groups?.map(item=>({value:item.id,label:item.name}))??[]}
          onChange={group=>setSelection(previous=>({...previous,group}))} />
      </Flex>
      {error && <Alert type="error" title={error} showIcon />}
      {device && (offline || device.chatAllowed!==false) && selectedDevice && selectedGroup ? <ScopedChat
        key={source+'/'+selectedDevice+'/'+selectedGroup} source={source} group={selectedGroup} groupName={group?.name}
        device={device} deviceId={selectedDevice} api={api} />
        : compact ? <div className="mw-empty"><strong>{loading?'正在查找在线客户端…':welcome.title}</strong><p>{!loading&&welcome.description}</p></div> : <ChatPanel messages={[]} welcome={loading?{title:'正在查找在线客户端…'}:welcome} />}
    </Flex>
  </Card>
}

function ScopedChat({ source,group, groupName, device, deviceId, api }: { source:string;device?:Device; group: string; groupName?: string; deviceId: string; api: Api }) {
  const {compact}=useWorkbench()
  const listKey='list/'+source+'/'+deviceId+'/'+group
  const [catalogue,setCatalogue] = useState<Catalogue>()
  const [fileRelay, setFileRelay] = useState<ChatFileLimits>()
  const [error, setError] = useState('')
  const [selectedSession,setSelectedSession] = useState('')
  const [mobileThreadOpen,setMobileThreadOpen] = useState(false)
  const {visible,footer:conversationFooter,rememberPosition}=useConversationList(listKey,catalogue?.sessions.length??0,!mobileThreadOpen)
  const search=useConversationSearch(catalogue?.sessions??[], session=>session.title, visible)
  const back=useThreadBack(mobileThreadOpen,selectedSession,()=>setMobileThreadOpen(false))
  const [creating,setCreating] = useState(false)
  const [creationError,setCreationError] = useState('')
  const creation = useRef<string | null>(null)
  const catalogueEpoch = useRef(0)
  const [revision,setRevision] = useState(0)
  const [syncedAt,setSyncedAt] = useState<number>()
  const [pendingArchive,setPendingArchive]=useState<Session>()

  const pageVisible=usePageVisible()
  useEffect(() => {
    if (!pageVisible) return
    let active = true
    let refresh: ReturnType<typeof setTimeout>
    async function load() {
      const epoch = catalogueEpoch.current
      try {
        const data = await api<Catalogue>(source+'/devices/'+encodeURIComponent(deviceId)+'/catalogue?group='+encodeURIComponent(group))
        if (active && epoch===catalogueEpoch.current) {
          if (data.available) setSyncedAt(data.syncedAt)
          setCatalogue(previous=>data.available || data.unavailableReason==='unauthorized' ? data : {...data,sessions:previous?.sessions??[]})
          setError('')
          // Keep the selection while the same device reconnects.
          setSelectedSession(previous=>data.available && previous && !data.sessions.some(item=>item.id===previous) ? '' : previous)
        }
      } catch (cause) {
        if (active && epoch===catalogueEpoch.current) setError(cause instanceof Error ? cause.message : '会话列表加载失败')
      } finally {
        if (active) refresh = setTimeout(load, 10000)
      }
    }
    void load()
    void api<ChatFileLimits>('dsh-conversations/file-relay-settings')
      .then(settings=>{if(active) setFileRelay(settings)})
      .catch(()=>{if(active) setFileRelay(undefined)})
    return () => { active = false; clearTimeout(refresh) }
  }, [api, source, group, deviceId, revision, pageVisible])

  const session = catalogue?.sessions.find(item => item.id === selectedSession)
  const channel = session
    ? scopePath(session.scope) + '/' + encodeURIComponent(deviceId) + '/' + encodeURIComponent(session.id)
    : ''
  const sessionPath=(item:Session)=>scopePath(item.scope)+'/'+encodeURIComponent(deviceId)+'/'+encodeURIComponent(item.id)
  async function renameSession(item:Session,title:string) {
    const saved=await api<{title:string}>(sessionPath(item)+'/title','PUT',{title})
    updateTitle(item.id,item.scope,saved.title)
  }
  async function archiveSession(item:Session) {
    await api(sessionPath(item)+'/archive','PUT',{confirmed:true})
    catalogueEpoch.current++
    setCatalogue(previous=>previous && {...previous,sessions:previous.sessions.filter(entry=>entry.id!==item.id || entry.scope!==item.scope)})
    if(selectedSession===item.id){setSelectedSession('');setMobileThreadOpen(false)}
    setRevision(value=>value+1)
  }
  function updateTitle(id:string,scope:string,title:string) {
    catalogueEpoch.current++
    setCatalogue(previous=>previous && {...previous,
      sessions:previous.sessions.map(item=>item.id===id && item.scope===scope ? {...item,title} : item)})
  }
  const conversations: ConversationsProps = {
    groupable: true,
    items: search.matches.map(session => ({ key: session.id, label: session.title, icon:<MessageOutlined />,
      group:conversationDateGroup(session.updatedAt) })),
    activeKey: selectedSession || undefined,
    onActiveChange(key) {
      if (catalogue?.sessions.some(session => session.id === key)) {
        setSelectedSession(key)
        setMobileThreadOpen(true)
      }
    },
  }

  async function create() {
    const scope=catalogue?.createScope
    if (!scope || !catalogue || creating) return
    setCreating(true)
    setCreationError('')
    try {
      creation.current ??= chatRequestId()
      const created = await api<Omit<Session,'scope'>>(scopePath(scope)+'/'+encodeURIComponent(deviceId)+'/sessions','POST',{id:creation.current,group})
      const session = {...created,scope}
      catalogueEpoch.current++
      setCatalogue(previous=>{
        const current = previous ?? catalogue
        return {...current,sessions:[session,...current.sessions.filter(entry=>entry.id!==session.id)]}
      })
      rememberPosition()
      setSelectedSession(session.id)
      setMobileThreadOpen(true)
      creation.current=null
    } catch (cause) {
      setCreationError(cause instanceof Error ? cause.message : '新建会话失败，请重试')
    } finally { setCreating(false) }
  }
  const welcome = catalogue?.available
    ? catalogue.sessions.length
      ? { title: '选择会话', description: '选择一条会话查看消息。' }
      : { title: '当前工作区暂无会话', description: catalogue.createScope ? '点击「新建会话」开始对话。' : undefined }
    : !catalogue && !error
      ? {title:'加载会话中'}
      : catalogue?.unavailableReason==='unauthorized' ? {title:'工作区未授权或已移除',description:'请在客户端检查 Chat / Team 授权。'} : {title:error?'读取会话失败':'设备离线',description:'客户端重新连接后会恢复会话列表。'}
  const conversationActions = device?.online!==false && catalogue?.available && <Tooltip
    title={!catalogue.createScope ? '请在客户端「Chat / Team 授权」中允许网页新建会话' : undefined}>
    <span><Button size="small" type="primary" icon={<PlusOutlined/>} disabled={!catalogue.createScope}
      loading={creating} onClick={()=>void create()}>新建会话</Button></span>
  </Tooltip>
  const syncInfo=<Flex className="dsh-sync-info" align="center" wrap="wrap" gap={8}>
    <Typography.Text type="secondary">{device?.online===false || catalogue?.unavailableReason==='offline'?'设备离线 · ':''}{syncedAt ? '列表同步 '+new Date(syncedAt).toLocaleTimeString('zh-CN') : '尚未同步'}</Typography.Text>
    <Button size="small" type="text" aria-label="刷新会话" title="刷新会话"
      icon={<ReloadOutlined/>} onClick={()=>setRevision(value=>value+1)}>{compact?null:'刷新会话'}</Button>
  </Flex>
  if (compact && (!mobileThreadOpen || !channel)) {
    return <RecentConversations title="工作区会话" listKey={listKey} visible={visible} items={catalogue?.sessions??[]}
      actions={conversationActions} footer={conversationFooter}
      rowActions={id=>{
        const item=catalogue?.sessions.find(candidate=>candidate.id===id)
        if (!item || !catalogue?.available || device?.online===false) return []
        return [
          ...(item.canRename?[{kind:'rename' as const,run:(title:string)=>renameSession(item,title)}]:[]),
          ...(item.canArchive?[{kind:'archive' as const,detail:archiveDetail,
            run:()=>archiveSession(item)}]:[]),
        ]
      }}
      notice={<>{syncInfo}{(error||creationError)&&<Alert type="warning" title={error||creationError}/>}</>}
      empty={welcome} onSelect={id=>{rememberPosition();setSelectedSession(id);setMobileThreadOpen(true)}}/>
  }
  return <>
      {pendingArchive && <ConversationActionDialog item={pendingArchive} onClose={()=>setPendingArchive(undefined)}
        action={{kind:'archive',detail:archiveDetail,run:()=>archiveSession(pendingArchive)}}/>}
      {!compact && syncInfo}
      {error && <Alert type="error" title={error} showIcon />}
      {creationError && <Alert type="warning" title={creationError} showIcon />}
      {channel ? <Conversation key={channel} channel={channel} online={Boolean(session && catalogue?.available && device?.online!==false)}
        deviceLabel={[device && formatDeviceLabel(device,device.name),device?.instanceId?.slice(0,8)].filter(Boolean).join(' · ')}
        writable={session?.writable!==false} modelPicker={session?.modelPicker===true} canChangePermissions={session?.canChangePermissions}
        steer={session?.steer===true} chatImages={session?.chatImages===true}
        onRename={session?.canRename && catalogue?.available ? title=>renameSession(session,title) : undefined}
        onArchive={!compact && session?.canArchive && catalogue?.available ? ()=>setPendingArchive(session) : undefined}
        fileRelay={session?.files === true ? fileRelay : undefined} title={session?.title} groupName={groupName} conversations={conversations}
        mobileThreadOpen={mobileThreadOpen} onMobileBack={back}
        conversationActions={conversationActions} conversationFilter={!compact && search.filter}
        conversationFooter={!search.searching && conversationFooter} api={api} />
        : <ChatPanel messages={[]} conversations={conversations} conversationActions={conversationActions}
          conversationFilter={!compact && search.filter} conversationFooter={!search.searching && conversationFooter} welcome={welcome} />}
  </>
}

function Conversation({ channel, online, api, fileRelay, title, groupName, deviceLabel, conversations, conversationActions, conversationFilter, conversationFooter, writable, modelPicker, canChangePermissions, steer, chatImages, onRename,onArchive,
  mobileThreadOpen, onMobileBack }: {
  channel: string; online: boolean; api: Api; fileRelay?: ChatFileLimits; title?: string; groupName?: string; conversations: ConversationsProps;
  conversationActions?:ReactNode; conversationFilter?:ReactNode; conversationFooter?:ReactNode; modelPicker:boolean; canChangePermissions?:boolean; steer:boolean; chatImages:boolean
  mobileThreadOpen:boolean; onMobileBack:()=>void; writable:boolean
  deviceLabel:string
  onRename?:(title:string)=>Promise<void>
  onArchive?:()=>void
}) {
  const {transport,drafts,compact,chatStream}=useWorkbench()
  const [rename,setRename]=useState<string>()
  const [renameError,setRenameError]=useState('')
  const [renaming,setRenaming]=useState(false)
  useNativeBack('popup',compact && rename!==undefined,()=>{if(!renaming)setRename(undefined)})
  async function saveTitle() {
    const next=rename?.trim()
    if (!onRename || !next || renaming || !online) return
    setRenaming(true)
    setRenameError('')
    try {await onRename(next);setRename(undefined)}
    catch(cause){setRenameError(cause instanceof Error?cause.message:'重命名失败')}
    finally{setRenaming(false)}
  }
  const attempt=useRef(drafts?.get(channel)?.attempt)
  const [messages, setMessages] = useState<Message[]>([])
  const [draft, setDraft] = useState('')
  const [liveThinking,setLiveThinking]=useState(false)
  const [question,setQuestion]=useState<DshQuestion|null>(null)
  const [waitingMessage,setWaitingMessage]=useState('')
  const [running, setRunning] = useState(false)
  const [text, setText] = useState(drafts?.get(channel)?.text??'')
  const sender=useRef<ChatSenderRef>(null)
  function edit(value:string){setText(value);saveDraft(drafts,channel,{text:value})}
  const [streamAttempt,setStreamAttempt]=useState(0)
  const [streamRevision,retryStream]=useState(0)
  const [connected, setConnected] = useState(false)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState('')
  const [turnError, setTurnError] = useState('')
  const [snapshot, setSnapshot] = useState(false)
  const [stats,setStats]=useState<SessionStats>()
  const [trace,setTrace]=useState<TraceEntry[]>([])
  const [traceOpen,setTraceOpen]=useState(false)
  const [modelSheetOpen,setModelSheetOpen]=useState(false)
  const [models,setModels]=useState<ModelCatalogue>()
  const [modelCurrent,setModelCurrent]=useState<ModelSelection|null>()
  const [permissionCurrent,setPermissionCurrent]=useState<string>()
  const [confirmFullAccess,setConfirmFullAccess]=useState(false)
  const [permissionMenu,setPermissionMenu]=useState(false)
  useNativeBack('popup',compact && permissionMenu,()=>setPermissionMenu(false))
  useNativeBack('overlay',confirmFullAccess || modelSheetOpen || traceOpen,()=>{
    if(confirmFullAccess)setConfirmFullAccess(false)
    else if(modelSheetOpen)setModelSheetOpen(false)
    else setTraceOpen(false)
  })
  const [modelLoading,setModelLoading]=useState(false)
  const [modelSaving,setModelSaving]=useState(false)
  const [modelError,setModelError]=useState('')
  const [modelRefresh,setModelRefresh]=useState(0)
  const modelRevision=useRef(0)
  const permissionRevision=useRef(0)
  const busy = useRef(false)
  const attachments = useChatAttachments(fileRelay,pending,setNotice,channel)

  useEffect(() => {
    setStreamAttempt(0)
    setConnected(false)
    if (!online) {
      return
    }
    let liveTurn = false
    const listen = chatStream?.listen ?? watch.bind(null, transport)
    return listen(channel+'/stream', data => {
      const frame=JSON.parse(data) as Frame
      switch (frame.type) {
        case 'snapshot':
          liveTurn = frame.running === true
          setMessages(frame.messages)
          setDraft(frame.draft)
          setLiveThinking(frame.thinking===true)
          setRunning(frame.running === true)
          setTurnError(frame.running ? '' : turnNotice(frame.result))
          setStreamAttempt(0)
          setConnected(true)
          setSnapshot(true)
          break
        case 'question': setQuestion(frame.pending); setWaitingMessage(''); break
        case 'owner-action': setQuestion(null); setWaitingMessage('等待设备所有者处理'); break
        case 'desktop-action': setQuestion(null); setWaitingMessage('请在 DSH 桌面端处理此请求'); break
        case 'message':
          setMessages(previous => [...previous.filter(item => item.seq !== frame.message.seq), frame.message].slice(-40))
          if (frame.message.role === 'assistant') setDraft('')
          break
        case 'authors': {
          const byId=new Map(frame.authors.map(author=>[author.wireId,author]))
          setMessages(previous=>previous.map(message=>{
            const author=message.wireId && byId.get(message.wireId)
            return author ? {...message,author} : message
          }))
          break
        }
        case 'draft':
          if (frame.reset || frame.thinking) setLiveThinking(frame.thinking===true)
          setDraft(previous => frame.reset ? '' : (previous + (frame.text ?? '')).slice(0, 8000))
          break
        case 'activity':
          liveTurn = true
          setRunning(true)
          setTurnError('')
          break
        case 'model':
          modelRevision.current++
          setModelCurrent(frame.current)
          break
        case 'permission':
          permissionRevision.current++
          setPermissionCurrent(frame.current)
          break
        case 'telemetry':
          setStats(frame.stats)
          if (frame.trace) setTrace(frame.trace)
          break
        case 'trace':
          setTrace(previous=>[...previous.filter(item=>item.seq!==frame.entry.seq),frame.entry].slice(-80))
          break
        case 'state':
          setQuestion(null)
          setWaitingMessage('')
          if (liveTurn && frame.result === 'completed') playPetCompletion()
          liveTurn = false
          setDraft('')
          setLiveThinking(false)
          setRunning(false)
          setTurnError(turnNotice(frame.result))
          break
      }
    },attempt=>{setConnected(false);setStreamAttempt(attempt)})
  }, [channel, online, transport, streamRevision, chatStream])

  useEffect(()=>{
    if (!connected || !modelPicker) return
    let active=true
    const revision=modelRevision.current
    const permissionAtStart=permissionRevision.current
    setModelLoading(true)
    setModelError('')
    void api<ModelCatalogue>(channel+'/model').then(data=>{
      if (!active) return
      setModels(data)
      if (revision===modelRevision.current) setModelCurrent(data.current)
      if (permissionAtStart===permissionRevision.current && data.permissions?.current) setPermissionCurrent(data.permissions.current)
    }).catch(error=>{
      if (active) setModelError(error instanceof Error?error.message:'无法读取 DSH 模型')
    }).finally(()=>{if(active) setModelLoading(false)})
    return ()=>{active=false}
  },[api,channel,connected,modelPicker,modelRefresh,canChangePermissions])

  const current=modelCurrent??models?.fallback
  const selected=current && modelKey(current)
  const currentGroup=models?.groups.find(group=>group.id===current?.provider)
  const modelInfo=currentGroup?.models.find(model=>model.id===current?.model)
  const modelName=modelInfo?.name??current?.model
  const modelLabel=[currentGroup?.name,modelName].filter(Boolean).join(' · ')
  const reasoning=modelInfo?.reasoning
  const effort=current?.reasoningEffort??''
  const effortName=reasoning && (effort ? reasoning.efforts.find(option=>option.id===effort)?.name??effort : '默认')
  const permission=permissionCurrent??models?.permissions?.current
  const permissionOptions=models?.permissions?.options??[]
  const permissionEditable=canChangePermissions!==false && permissionOptions.some(option=>option.id!==permission)
  const permissionName=permission && (permissionLabels[permission]??permissionOptions.find(option=>option.id===permission)?.name??permission)
  const permissionItems:NonNullable<MenuProps['items']>=permissionOptions.map(option=>({
    key:option.id,label:permissionLabels[option.id]??option.name,
    icon:option.id===permission ? <CheckOutlined/> : undefined,
  }))
  const settingsDisabled=!connected || running || pending || modelSaving

  const modelItems:NonNullable<MenuProps['items']>=models?.groups.filter(group=>group.models.length).map(group=>({
    type:'group',key:'provider:'+group.id,label:group.name,children:group.models.map(model=>{
      const selection={provider:group.id,model:model.id}
      const key=modelKey(selection)
      return {key,label:model.name,extra:key===selected && <CheckOutlined aria-label="当前模型"/>,
        onClick:()=>{if(key!==selected) void saveModel(selection)}}
    }),
  }))??[]
  if (!modelItems.length) modelItems.push({key:'empty',label:modelLoading?'正在读取模型…':'暂无可用模型',disabled:true})
  const settingsItems:NonNullable<MenuProps['items']>=[{
    key:'models',label:<span className="dsh-model-menu-label">
      <span>模型</span><span>{modelLabel || '请选择模型'}</span>
    </span>,children:modelItems,
  }]
  if (current && reasoning) {
    const defaultName=reasoning.efforts.find(option=>option.id===reasoning.defaultEffort)?.name
    settingsItems.push({
      key:'efforts',label:<span className="dsh-model-menu-label"><span>思考等级</span><span>{effortName}</span></span>,
      children:[{id:'',name:defaultName?'默认 · '+defaultName:'默认'},...reasoning.efforts].map(option=>({
        key:'effort:'+option.id,label:option.name,extra:option.id===effort && <CheckOutlined aria-label="当前思考等级"/>,
        onClick:()=>{
          if (option.id!==effort) void saveModel({provider:current.provider,model:current.model,
            ...(option.id?{reasoningEffort:option.id}:{})})
        },
      })),
    })
  }

  settingsItems.push({
    key:'teamwork',label:<span className="dsh-model-menu-label"><span>智能体团队协作</span>
      <span>{typeof models?.teamwork==='boolean' ? models.teamwork?'已开启':'已关闭' : '宿主未提供'}</span></span>,
    disabled:typeof models?.teamwork!=='boolean',
    onClick:async()=>{
      if(settingsDisabled || typeof models?.teamwork!=='boolean') return
      setModelSaving(true)
      setModelError('')
      try {
        const result=await api<{enabled:boolean}>(channel+'/teamwork','PUT',{enabled:!models.teamwork})
        setModels(previous=>previous && {...previous,teamwork:result.enabled})
      } catch(error) {setModelError(error instanceof Error?error.message:'无法更新团队协作')}
      finally {setModelSaving(false);setModelRefresh(value=>value+1)}
    },
  })

  async function saveModel(selection:ModelSelection) {
    if (settingsDisabled || !models) return
    setModelSaving(true)
    setModelError('')
    const revision=modelRevision.current
    try {
      const updated=await api<ModelSelection>(channel+'/model','PUT',selection)
      if (revision===modelRevision.current) setModelCurrent(updated)
    } catch (error) {
      setModelError(error instanceof Error?error.message:'模型切换失败')
    } finally {setModelSaving(false)}
  }

  async function savePermission(preset:string,confirmed=false) {
    if (settingsDisabled || !permissionEditable || preset===permission || !permissionOptions.some(option=>option.id===preset)) return
    if (preset==='danger-full-access' && !confirmed) {setConfirmFullAccess(true);return}
    setModelSaving(true)
    setModelError('')
    const revision=permissionRevision.current
    try {
      const updated=await api<{current:string}>(channel+'/permission','PUT',{preset,confirmed})
      if (revision===permissionRevision.current) setPermissionCurrent(updated.current)
    } catch (error) {
      setModelError(error instanceof Error?error.message:'权限切换失败')
    } finally {setModelSaving(false)}
  }

  async function send(value: string) {
    if (!writable || busy.current || modelSaving || !connected || !online || (!value.trim() && !attachments.hasFiles)) return
    busy.current = true
    setPending(true)
    setNotice('')
    setTurnError('')
    const message = value.trim()
    try {
      let files
      try {
        files = await attachments.encode()
      } catch (error) {
        setNotice(error instanceof Error ? error.message : '附件读取失败')
        return
      }
      const key=JSON.stringify([message,files])
      if (attempt.current?.key!==key) attempt.current={id:chatRequestId(),key,mode:running && steer ? 'steer' : 'queue'}
      saveDraft(drafts,channel,{attempt:attempt.current})
      const body={id:attempt.current.id,text:message,mode:attempt.current.mode}
      const result = await api<{ status: string }>(channel + '/messages', 'POST', { ...body, files })
      if (result.status === 'rejected') {
        setNotice('DSH 拒绝接收，请检查原会话状态。')
        attempt.current=undefined;saveDraft(drafts,channel,{attempt:undefined})
      } else if (result.status==='accepted') {
        edit('');attachments.clear();attempt.current=undefined;saveDraft(drafts,channel,{attempt:undefined})
      } else setNotice('投递结果待确认，请核对会话记录。重试相同消息会沿用本次编号。')
    } catch (error) {
      if (error instanceof Error && 'status' in error && [400,403,404,409,413,429].includes(Number(error.status))) {
        setText(current => current || message)
        setNotice(error.message)
      } else {
        setNotice('无法确认投递结果。请先核对原会话记录，重试相同消息会沿用本次编号。')
      }
    } finally {
      busy.current = false
      setPending(false)
    }
  }

  const items = useMemo<ChatMessage[]>(() => {
    const rows=toTraceRows(trace,messages)
    const events=new Map(rows.map(row=>[row.seq,row]))
    const filesFor=(message:Message)=>message.files?.map((file,index)=>({
      key:message.seq+'-'+index,name:file.name,byte:file.bytes,
      previewPath:chatImages && file.image!==undefined ? channel+'/images/'+message.seq+'/'+file.image+'/preview' : undefined,
    }))??[]
    const timestamp=(seq:number)=>{
      const event=events.get(seq)
      return event && new Date(event.time).toISOString()
    }
    const history: {position:number;message:ChatMessage}[]=messages.filter(message=>message.role==='user').map(message=>({
      position:message.seq,message:{id:message.seq,role:'user',text:message.text,author:message.author?.name??'DSH 用户',
        own:message.author?.own,timestamp:timestamp(message.seq),files:filesFor(message)},
    }))
    const userSequences=messages.filter(message=>message.role==='user').map(message=>message.seq).sort((a,b)=>a-b)
    for (const round of groupDshRounds(messages,trace,running)) {
      const active=round.active && connected && !question && !waitingMessage
      const liveText=round.active ? draft : ''
      const publicProgress=liveText && round.answer ? [...round.progress,round.answer] : round.progress
      const nextUser=userSequences.find(seq=>seq>round.after)??Infinity
      const roundRows=round.turn===undefined ? rows.filter(row=>row.turn===undefined && row.seq>round.after && row.seq<nextUser)
        : rows.filter(row=>row.turn===round.turn)
      const items=dshProgress(publicProgress,roundRows,active)
      const thinking=active && liveThinking
      const waiting=round.active && Boolean(question || waitingMessage)
      const files=round.replies.flatMap(filesFor)
      const text=liveText || round.answer?.text || ''
      const progress=(items.length>0 || thinking || waiting) && <DshTurnProgress items={items} thinking={thinking} waiting={waiting}/>
      if (!text && !progress && !files.length && !round.active) continue
      history.push({position:round.position,message:{
        id:'dsh-'+round.id,role:'assistant',text,progress,timestamp:round.answer && timestamp(round.answer.seq),
        status:active ? liveText ? 'streaming' : 'loading' : undefined,
        files:files.filter(file=>!file.previewPath),
        delivery:files.some(file=>file.previewPath) ? {path:channel+'/images',imagesOnly:true,
          files:files.flatMap(file=>file.previewPath ? [{id:file.previewPath.slice((channel+'/images/').length,-'/preview'.length),
            name:file.name,bytes:file.byte}] : [])} : undefined,
      }})
    }
    return history.sort((a,b)=>a.position-b.position).map(({message})=>message)
  }, [messages,trace,running,connected,draft,liveThinking,question,waitingMessage,chatImages,channel])
  const connectedToSession = connected && online
  const connectionLabel = connectedToSession ? '已连接' : !online ? '设备离线' : streamAttempt>3 ? '自动重连已停止' : streamAttempt ? `正在重连（${streamAttempt}/3）` : '正在连接'
  function refreshChoices(open:boolean) {
    if (open && !modelLoading) setModelRefresh(value=>value+1)
  }
  const modelButton = <Button size="small" type="text" className="dsh-model-menu-trigger"
    aria-label="模型与思考等级" title={[modelLabel,effortName].filter(Boolean).join(' · ')}
    aria-haspopup={compact ? 'dialog' : 'menu'} aria-expanded={compact ? modelSheetOpen : undefined}
    onClick={compact ? ()=>{setModelSheetOpen(true);refreshChoices(true)} : undefined}
    loading={modelSaving} aria-busy={modelLoading || modelSaving} disabled={settingsDisabled}>
    <span>{modelName??'请选择模型'}</span>
    {effortName && (!compact || effort) && <Typography.Text type="secondary">{effortName}</Typography.Text>}
    <DownOutlined/>
  </Button>
  const traceButton = stats && <Button size="small" type="text" className="dsh-trace-trigger" icon={<NodeIndexOutlined/>}
    onClick={()=>setTraceOpen(true)} aria-label="执行轨迹">{compact ? '轨迹' : '执行轨迹'}</Button>
  return <><ChatPanel messages={items} assistantName="DSH" assistantAvatarSize={compact ? 26 : undefined} conversations={conversations}
    petState={turnError ? 'error' : confirmFullAccess ? 'notification' : !online ? 'sleeping' : draft ? 'working' : running || pending ? 'thinking' : 'idle'}
    mobileThreadOpen={mobileThreadOpen} onMobileBack={onMobileBack}
    conversationActions={conversationActions} conversationFilter={conversationFilter} conversationFooter={conversationFooter}
    composerFooter={(stats || compact) && <DshSessionTelemetry stats={stats ?? {}} online={connectedToSession} compact={compact}/>}
    header={<ChatHeading title={title || '原 DSH 会话'}
      subtitle={compact && <><span className="dsh-connection" data-connected={connectedToSession}>{connectionLabel}</span>
        {groupName && <span className="dsh-group-name">{groupName}</span>}</>} actions={<>
      {!compact && <Tag color={connectedToSession ? 'green' : 'orange'}>{connectionLabel}</Tag>}
      {!writable && <Tag>只读</Tag>}
      {streamAttempt>3 && <Button size="small" onClick={()=>retryStream(n=>n+1)}>重新连接</Button>}
      {onRename && <Button size="small" type="text" icon={<EditOutlined/>} aria-label="重命名会话" title="重命名会话"
        disabled={!connectedToSession} onClick={()=>{setRenameError('');setRename(title??'')}}>{compact?null:'重命名'}</Button>}
      {onArchive && <Button size="small" type="text" icon={<InboxOutlined/>} aria-label="归档会话" title="归档会话"
        disabled={!connectedToSession} onClick={onArchive}/>}
      {traceButton}
    </>}/>}
    empty={snapshot && connectedToSession && !question && !waitingMessage
      ? writable ? <ChatStarters title="开始这段对话" onChoose={!text && !pending && !modelSaving ? value=>{
        edit(value)
        sender.current?.focus({cursor:'end'})
      } : undefined}/>
      : <Typography.Text type="secondary">暂无会话消息</Typography.Text>
      : <Typography.Text type="secondary">{online ? '正在等待会话记录…' : '设备重新在线后会恢复会话'}</Typography.Text>}
    status={(question || waitingMessage || notice || turnError || modelError) && <Flex vertical gap={8}>
      {waitingMessage && <Alert type="info" title={waitingMessage} description={deviceLabel || undefined} showIcon/>}
      {writable && question && <DshQuestionCard key={question.id} card={question} connected={connectedToSession}
        submit={answers=>api(channel+'/question','PUT',{id:question.id,answers})}/>}
      {modelError && <Alert type="warning" title={modelError} showIcon />}
      {notice && <Alert type="warning" title={notice} showIcon />}
      {turnError && <Alert type="warning" title={turnError} showIcon />}
    </Flex>}
    composer={!writable || question || waitingMessage ? undefined : { value: text, onChange: edit, onSubmit: value => void send(value), compact, senderRef:sender,
      disabled: !connected || !online || modelSaving, submitting: pending,
      placeholder: running ? steer ? '补充指令，由 DSH 在后续步骤处理…' : '发送后排队，当前回复完成后处理…' : compact ? '输入消息…' : '给原会话发消息',
      submitLabel: running ? steer ? '发送引导' : '排队发送' : undefined, maxLength: 8000,
      tools: <>
        {permissionEditable ? <Dropdown trigger={['click']} placement="topLeft" disabled={settingsDisabled}
          menu={{items:permissionItems,selectable:true,selectedKeys:permission?[permission]:[],onClick:({key})=>void savePermission(key)}}
          open={permissionMenu} onOpenChange={open=>{setPermissionMenu(open);refreshChoices(open)}}>
          <Button size="small" type="text" className="dsh-permission-trigger" aria-label={`DSH 权限，当前：${permissionName??'未读取'}`} aria-haspopup="menu"
            icon={compact ? <SafetyOutlined/> : undefined} disabled={settingsDisabled}><span>{permissionName??'DSH 权限'}</span>{!compact && <DownOutlined/>}</Button>
          </Dropdown>
          : permissionName && <Tooltip title="当前会话权限。设备所有者可在 DSH 的「Chat / Team 授权」中授权成员切换。">
            <Tag aria-label="当前 DSH 权限">{permissionName}</Tag>
          </Tooltip>}
        {fileRelay?.enabled===false && (compact
          ? <Button size="small" type="text" disabled icon={<PaperClipOutlined/>} aria-label="附件中转已停用" title="附件中转已停用"/>
          : <Tag>附件中转已停用</Tag>)}
      </>,
      endTools: modelPicker && (compact ? modelButton : <Dropdown trigger={['click']} placement="topRight" disabled={settingsDisabled}
        menu={{items:settingsItems,triggerSubMenuAction:'click'}} onOpenChange={refreshChoices}>{modelButton}</Dropdown>),
      attachments: attachments.props,
    }} />
    {compact && modelPicker && <Drawer title="模型与协作" placement="bottom" size="auto" open={modelSheetOpen}
      onClose={()=>setModelSheetOpen(false)} destroyOnHidden styles={{body:{padding:'0 12px 12px',maxHeight:'60dvh'}}}>
      <Menu aria-label="会话模型设置" mode="inline" inlineIndent={12} selectable={false} disabled={settingsDisabled}
        items={settingsItems} onClick={()=>setModelSheetOpen(false)}/>
    </Drawer>}
    <Drawer title="执行轨迹" open={traceOpen} onClose={()=>setTraceOpen(false)} size="min(860px, 100vw)"
      extra={<Typography.Text type="secondary">最近 {trace.length} 项</Typography.Text>}>
      {traceOpen && <DshTrajectory trace={trace} messages={messages}/>}
    </Drawer>
    <Modal open={confirmFullAccess} title="确认启用完全权限？"
      okText="启用完全权限" cancelText="取消" okButtonProps={{danger:true,disabled:settingsDisabled || !permissionEditable}}
      onCancel={()=>setConfirmFullAccess(false)} onOk={()=>{setConfirmFullAccess(false);void savePermission('danger-full-access',true)}}>
      完全权限允许本会话访问工作区之外的文件，并执行无需审批的操作。
    </Modal>
    <Modal open={rename!==undefined} title="重命名会话" okText="保存" cancelText="取消"
      confirmLoading={renaming} okButtonProps={{disabled:!rename?.trim() || rename.trim()===title || !onRename || !online}}
      onOk={saveTitle} onCancel={()=>{if(!renaming)setRename(undefined)}} destroyOnHidden>
      <Flex vertical gap={8}>
        <Input aria-label="会话名称" autoFocus value={rename??''} maxLength={80} disabled={renaming}
          onChange={event=>setRename(event.target.value)} onPressEnter={()=>{if(rename?.trim()!==title) void saveTitle()}}/>
        {renameError && <Alert title={renameError} type="error" showIcon/>}
      </Flex>
    </Modal>
  </>
}
