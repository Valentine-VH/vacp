import { BackendPausedError } from './backendConnection'
import { sha256 } from 'js-sha256'
import type { ChatReceipt } from './mobile/chat-drafts'
import { refreshVisibleStatuses } from './dsh-status-refresh'
import { DshQuestionCard, type DshQuestion } from './DshQuestionCard'
import {usePageVisible} from './usePageVisible'
import {usePolling} from './usePolling'
import { playPetCompletion, useNativeBack, useServiceRecovering } from '@vacp/mobile-ui'
import { forwardRef, memo, useContext, useDeferredValue, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ComponentProps, ReactNode } from 'react'
import { Alert, Button, Card, Drawer, Dropdown, Flex, Input, Modal, Popover, Select, Tag, Tooltip, Typography, type MenuProps } from 'antd'
import { ArrowLeftOutlined, BulbOutlined, CheckOutlined, DeleteOutlined, DownOutlined, EditOutlined, InboxOutlined, MessageOutlined, NodeIndexOutlined, PlusOutlined, ReloadOutlined, RightOutlined, SafetyOutlined, SearchOutlined, ThunderboltOutlined } from '@ant-design/icons'
import type { ConversationsProps } from '@ant-design/x'
import { ChatComposer, ChatHeading, ChatPanel, ConversationListButton, RecentConversations, useConversationList, useChatAttachments, defaultPromptItems, type ChatMessage, type ChatFileLimits, type ChatSenderRef, type ChatComposerProps } from './components/chat'
import { agentOption, IdentitySelect } from './components/IdentitySelect'
import { DeviceSummary } from './mobile/DeviceSummary'
import { httpStatus, isAccessDenied } from './mobile/access-denied'
import { ListSkeleton, RecentChats } from './mobile/RecentChats'
import { hasDraft, sessionKey, type ChatTarget, type DshTail } from './mobile/conversation-index'
import { FormOutlined } from '@ant-design/icons'
import { SortAscendingOutlined } from '@ant-design/icons'
import { DshSessionTelemetry, type SessionStats } from './DshSessionTelemetry'
import { DshModelPicker } from './DshModelPicker'
import { describeModel, type ModelCatalogue, type ModelSelection } from './dsh-models'
import { MobileSheet } from './mobile/MobileSheet'
import { DshTrajectory, toTraceRows, type TraceEntry } from './DshTrajectory'
import { toolDiagnostics } from './tool-diagnostics'
import { DshTurnProgress } from './DshTurnProgress'
import { commandMenuItems, insertDshCommand, menuKeyAction, type DshMenuItem } from './dsh-command-menu'
import { dshProgress, dshThinking, formatUsage, groupDshRounds, slashCommandTarget, sumUsage, type DshCommand, type RoundMessage } from './dsh-chat-rounds'
import { ConversationActionDialog, conversationDateGroup, useConversationPage } from './components/chat/ConversationList'
import { deviceLabel as formatDeviceLabel } from './components/device-label'
import { orderedDshGroups } from './dsh-group-order'
import { agentSortOptions, orderAgents, readAgentSort } from './dsh-agent-sort'
import { createCatalogueCache, dshSessionTitle, initialSession as isInitialSession, loadCatalogues, mergeCatalogueSessions, renamedSession } from './dsh-catalogue'
import { Conversations } from '@ant-design/x'
import { ChatReconnect } from './components/chat/ChatPanel'
import {AgentDeviceViewSwitch,loginDevices,type AgentDeviceView,type PluginLogin} from './AgentPluginLogins'
import {ChatStarters} from './components/chat/ChatStarters'
import { ServerLinkContext, useWorkbench, useWorkbenchSelection, saveDraft, chatRequestId, useThreadBack, type Api, type Drafts } from './mobile/transport'
import { mobileBackgroundGraceMs, watch } from './mobile/watch'
import { dropHistoryCache, historyPageSize, readHistoryCache, readHistoryPage, writeHistoryCache } from './components/chat/history-cache'
import { dshSessionStatus } from './dsh-session-status'
import {AgentTagLabel,type AgentTag} from './AgentTags'
import './dsh-conversations.css'

type Session = DshTail & { id: string; title: string; blank?:boolean; updatedAt?:number; lastSentAt?:number; scope:string; files:boolean; modelPicker:boolean; canChangePermissions?:boolean
  steer?:boolean; chatImages?:boolean; sessionChanges?:boolean; canRename?:boolean; canArchive?:boolean; writable?:boolean; queueDock?:boolean; group?:string
  slashCommands?:boolean; queueEdit?:boolean; forkChat?:boolean; stop?:boolean; outcome?:'completed'|'stopped'|'error'; running?:boolean; question?:boolean }
type Device = {online?:boolean; own?:boolean; catalogueBatch?:boolean; id: string; name: string; hostName?: string; serviceAlias?:string; instanceId?: string }
type Catalogue = { available:boolean; syncedAt?:number; unavailableReason?:'unauthorized'|'offline'; createScope?:string; sessions:Session[]; availableGroups?:string[] }
const archiveDetail='将从 DSH 和 VACP 的会话列表移除。聊天记录保留，可在原 DSH 客户端恢复。'
type DshGroup = {id:string;name:string}
type DiscoveredDevice = Device & { online?:boolean; chatAllowed?:boolean; own?:boolean; email?:string; nickname?:string|null; groups:DshGroup[]; supportsGroups:boolean; tags?:AgentTag[]; joinedAt?:string|null }
type MessageAuthor = {wireId:string;name:string;own:boolean}
type Message = RoundMessage & { cacheTag?:string; files?: { name: string; bytes: number; image?:number; file?:number }[]; wireId?:string; author?:MessageAuthor }
type Frame = { type: 'snapshot'; retained?:number[]; messages: Message[]; draft: string; running?: boolean; result?:string; thinking?:boolean }
  | { type: 'message'; message: Message } | { type: 'draft'; text?: string; reasoning?: string; reset?: boolean; thinking?:boolean }
  | { type: 'authors'; authors:MessageAuthor[] }
  | { type:'question';pending:DshQuestion|null }
  | { type:'owner-action'|'desktop-action' }
  | { type: 'activity' }
  | { type: 'model'; current:ModelSelection|null }
  | { type: 'permission'; current:string }
  | { type: 'telemetry'; stats:SessionStats; trace?:TraceEntry[] }
  | { type: 'trace'; entry:TraceEntry }
  | { type: 'state'; result: string; replay?:boolean }
  | { type: 'queue'; items:{id:string;text:string;placement:'queued'|'steering'|'context'}[] }
  | { type: 'commands'; items:DshCommand[] }
const scopePath = (scope:string) => scope==='default' ? 'dsh-conversations' : 'workspaces/'+scope+'/dsh-conversations'
function turnNotice(result?:string) {
  if (!result || result==='completed' || result==='stopped' || result==='forked') return ''
  if (result==='max-tokens') return '已达到输出 token 上限。可发送「继续」接着当前会话。'
  if (result==='upstream_error' || result==='model_gateway_unavailable') return '模型上游暂不可用。请在「模型」中检查网关线路，或选择其他模型。'
  if (result==='model_not_found') return '所选模型已不可用，请在输入框选择其他模型。'
  return 'DSH 本轮未正常完成，请在原客户端查看详情。'
}
const permissionLabels:Record<string,string> = {
  'read-only':'仅可查看','workspace-write':'工作区内修改','danger-full-access':'完全权限',auto:'自动审查',custom:'自定义',
}

export default function DshConversations({ api,initialDevice,initialDeviceView,initialSession,workspaceId,user }: {
  initialSession?:{id:string;group:string}
  workspaceId?:string; api:Api; initialDevice?:string; initialDeviceView?:AgentDeviceView; user:{id:string;email:string}
}) {
  const {compact,returnToSource,pullRefresh}=useWorkbench()
  const origin=useContext(ServerLinkContext)?.origin??window.location.origin
  const recovering=useServiceRecovering()
  const selectionCache=useWorkbenchSelection(user.id,workspaceId)
  const [agentSort,setAgentSort]=useState(()=>readAgentSort(selectionCache.get('chat-agent-sort')))
  const [view,setView]=useState<AgentDeviceView>(()=>workspaceId && (initialDeviceView??selectionCache.get('agent-view'))==='space'?'space':'mine')
  const space=view==='space' ? workspaceId : undefined
  const source=scopePath(space??'default')
  const [discovery,setDiscovery]=useState<{source:string;devices:DiscoveredDevice[]}>()
  const devices=discovery?.source===source ? discovery.devices : []
  const [loading,setLoading]=useState(true)
  const [editingSource,setEditingSource]=useState(false)
  const [error,setError] = useState('')
  const [refreshId,refreshAgents]=useState(0)
  const [tagId,setTagId]=useState<string>()
  const [directoryMenu,setDirectoryMenu]=useState<'sort'|'tag'>()
  useNativeBack('popup',compact && !!directoryMenu,()=>setDirectoryMenu(undefined))
  const [mobileDevice,setMobileDevice]=useState(initialDevice)
  const [direct,setDirect]=useState(initialSession)
  function leaveDevice() {
    setMobileDevice(undefined)
    setDirect(undefined)
    if(mobileDevice===initialDevice)returnToSource?.()
  }
  const mobileAgentDirectory=useRef<HTMLUListElement>(null)
  const mobileAgentHeading=useRef<HTMLHeadingElement>(null)
  const lastMobileDevice=useRef(mobileDevice)
  const backToDevices=useThreadBack(compact && Boolean(mobileDevice) && !direct,'dsh-agent/'+(mobileDevice??''),leaveDevice,'list')
  useNativeBack('list',compact && !!direct && !!mobileDevice,leaveDevice)
  useLayoutEffect(()=>{
    if (compact && mobileDevice!==lastMobileDevice.current) {
      if (mobileDevice) mobileAgentHeading.current?.focus({preventScroll:true})
      else {
        const rows=mobileAgentDirectory.current?.querySelectorAll<HTMLButtonElement>('button[data-agent-id]')??[]
        Array.from(rows).find(row=>row.dataset.agentId===lastMobileDevice.current)?.focus()
      }
    }
    lastMobileDevice.current=mobileDevice
  },[compact,mobileDevice])
  const selectionKey=(mode:AgentDeviceView)=>'chat-agent/'+mode
  const [selectedDevice,setSelectedDevice]=useState(()=>initialDevice??selectionCache.get(selectionKey(view)))
  const pageVisible=usePageVisible()
  usePolling(async signal => {
    try {
      const [available,logins]=await Promise.all([
        api<DiscoveredDevice[]>(source+'/devices'),
        workspaceId ? api<PluginLogin[]>('workspaces/'+workspaceId+'/agent-plugin-sessions').catch(()=>[]) : [],
      ])
      if (signal.aborted) return
      const ownDevices=available.filter(item=>item.own ?? item.email?.toLowerCase()===user.email.toLowerCase())
      const usable=space ? available.filter(item=>item.groups.length>0) : ownDevices
      const byId=new Map(usable.map(item=>[item.id,item]))
      for(const row of loginDevices(logins)){
        if(row.plugin!=='dsh' || row.status!=='active')continue
        const id=row.instanceId===row.id?row.id:row.id+'~'+row.instanceId
        const discovered=byId.get(id)
        if(discovered)byId.set(id,{...discovered,nickname:row.nickname,tags:row.tags,joinedAt:discovered.joinedAt??row.joinedAt})
        else if(!space && row.userId===user.id)byId.set(id,{id,name:row.device,hostName:row.hostName,serviceAlias:row.serviceAlias,
          instanceId:row.instanceId,email:row.email,nickname:row.nickname,groups:[],supportsGroups:true,online:!!row.online,chatAllowed:false,tags:row.tags,joinedAt:row.joinedAt})
      }
      const discovered=[...byId.values()]
      setDiscovery(previous=>({source,devices:discovered.map(item=>{
        const cached=previous?.source===source && previous.devices.find(entry=>entry.id===item.id)
        return item.online===false && cached && item.groups.length===0
          ? {...item,groups:cached.groups,catalogueBatch:cached.catalogueBatch} : item
      })})); setError('')
      if (!compact && usable.length===1) setSelectedDevice(previous=>previous??usable[0].id)
    }
    catch (cause) {
      if (signal.aborted) return
      if (isAccessDenied(cause)) {
        setDiscovery(undefined)
        setSelectedDevice(undefined)
        setDirectoryMenu(undefined)
        if (compact && mobileDevice) leaveDevice()
      }
      if(!(cause instanceof BackendPausedError)) setError(cause instanceof Error ? cause.message : '客户端列表加载失败')
    }
    finally { if (!signal.aborted) setLoading(false) }
  }, { interval: 10000, enabled: pageVisible, restartKey:source+'/'+refreshId+'/'+pullRefresh })
  const loadError=!recovering && error && <Alert type="error" title={error} showIcon action={
    <Button size="small" loading={loading} onClick={()=>{setLoading(true);refreshAgents(n=>n+1)}}>重试</Button>
  }/>

  const tags=[...new Map(devices.flatMap(item=>item.tags??[]).map(tag=>[tag.id,tag])).values()]
    .sort((left,right)=>left.name.localeCompare(right.name,'zh-CN'))
  const activeTag=tags.some(tag=>tag.id===tagId)?tagId:undefined
  const matching=activeTag ? devices.filter(item=>item.tags?.some(tag=>tag.id===activeTag)) : devices
  const device=matching.find(item=>item.id===selectedDevice)
  useEffect(()=>{
    if (selectedDevice && device) {
      selectionCache.set('agent-view',view)
      selectionCache.set(selectionKey(view),selectedDevice)
    }
  },[selectedDevice,selectionCache,view,device])
  function changeView(next:AgentDeviceView) {
    if (next===view) return
    selectionCache.set('agent-view',next)
    setSelectedDevice(selectionCache.get(selectionKey(next)))
    setView(next)
    setTagId(undefined)
    setLoading(true)
    setError('')
  }
  const deviceOptions = orderAgents(matching.map(item=>{
    const option=agentOption({...item,instanceId:item.instanceId || item.id,
      memberName:item.nickname,client:item.name || 'DeepSeek Harness',online:item.online!==false})
    return {joinedAt:item.joinedAt,option:item.online!==false && item.chatAllowed===false
      ? {...option,disabled:true,status:'Chat 未授权',online:undefined} : option}
  }),agentSort).map(({option})=>option)
  const sortLabel=agentSortOptions.find(item=>item.key===agentSort)?.label
  const sortControl=<Dropdown trigger={['click']} open={compact?directoryMenu==='sort':undefined}
    onOpenChange={open=>{if(compact)setDirectoryMenu(open?'sort':undefined)}}
    menu={{items:[...agentSortOptions],selectable:true,selectedKeys:[agentSort],
    onClick:({key})=>{
      if(compact)setDirectoryMenu(undefined)
      const next=readAgentSort(key)
      setAgentSort(next)
      selectionCache.set('chat-agent-sort',next)
    }}}>
    <Button size="small" type={compact?'text':'default'} icon={compact && <SortAscendingOutlined aria-hidden/>}
      aria-label={'Agent 排序：'+sortLabel}>{agentSort==='default'?'排序':sortLabel}{!compact && <DownOutlined aria-hidden/>}</Button>
  </Dropdown>
  const offline=device?.online===false
  const welcome = offline ? {title:'Agent 离线',description:'设备重新连接后可继续会话。'} : device?.chatAllowed===false
    ? {title:'Chat 未授权',description:'设备所有者可以在 DSH 中共享工作区。'} : device ? device.groups?.length
    ? {title:'选择 DSH 工作区',description:'选择此客户端已授权的工作区或「未分组」。'}
    : {title:'暂无可选工作区',description:device.supportsGroups
      ? '请在 DSH 的「VACP → Chat / Team 授权」打开工作区共享开关。'
      : '请将客户端的 VACP 插件更新到支持 DSH 工作区的版本。'}
    : !devices.length && space ? {title:'当前工作空间暂无可用 Agent',description:'连接并授权 Chat 的工作空间设备会显示在这里。'}
    : {title:'选择设备后即可查看会话'}
  const tagFilter=workspaceId && tags.length>0 && <Select<string> aria-label="按标签筛选 Agent" className="dsh-agent-tag" allowClear showSearch={false}
          open={compact?directoryMenu==='tag':undefined} onOpenChange={open=>{if(compact)setDirectoryMenu(open?'tag':undefined)}}
          value={activeTag} onChange={setTagId} placeholder="所有标签"
          options={tags.map(tag=>({value:tag.id,label:<AgentTagLabel tag={tag}/>}))}/>
  const scopeControl=workspaceId && <Flex align="center" wrap="wrap" gap={8} className="dsh-scope-field dsh-agent-view">
        <AgentDeviceViewSwitch value={view} onChange={changeView} mineLabel="我的" size="small"/>
        {!compact && tagFilter}
      </Flex>
  const mobileItem=devices.find(item=>item.id===mobileDevice)
  const mobileHeading=mobileDevice && <>
    <Button type="text" size="large" icon={<ArrowLeftOutlined/>} aria-label="返回 Agent 列表" onClick={backToDevices}/>
    <div><h1 tabIndex={-1} ref={mobileAgentHeading}>{mobileItem ? formatDeviceLabel(mobileItem,mobileItem.name) : '会话列表'}</h1>
      {mobileItem && !recovering && <small>{mobileItem.online===false?'离线':mobileItem.chatAllowed===false?'Chat 未授权':'在线'}</small>}
    </div>
  </>
  if (compact) return <Card className={`chat-workbench dsh-workbench${mobileDevice?' dsh-mobile-device-page':''}`}>
    <Flex vertical gap={12} className="dsh-conversations">
      {mobileDevice ? <>
        {mobileItem?.groups.length ? <ScopedChat key={source+'/'+mobileDevice} source={source} workspaceId={workspaceId}
          initialSession={direct} returnFromDirect={direct?leaveDevice:undefined}
          groups={mobileItem.groups} deviceHeading={mobileHeading} userId={user.id} device={mobileItem} deviceId={mobileDevice} api={api}/>
          : <><header className="dsh-mobile-agent-heading">{mobileHeading}</header>
            {!recovering && <Alert type="info" title={loading?'正在加载 Agent…':error || (mobileItem?.online===false?'设备离线':'当前设备没有已授权的 DSH 工作区')}
              description={!loading && !error && (mobileItem?.online===false ? '设备重新连接后即可继续会话。' :
                mobileItem?.chatAllowed===false ? '请联系设备所有者，在 DSH 的「VACP → Chat / Team 授权」中共享工作区。' : undefined)} />}</>}
      </> : <>
        <div className="mw-toolbar">{scopeControl}{sortControl}</div>
        {!loading && !error && <RecentChats api={api} devices={matching} source={source} workspace={workspaceId} user={user.id}
          origin={origin} view={view} onOpen={target=>{setDirect(target);setMobileDevice(target.deviceId)}}/>}
        <div className="mw-list-caption"><h2>选择 Agent</h2>{tagFilter}</div>
        {loadError}
        {deviceOptions.length ? <ul className="dsh-agent-directory" ref={mobileAgentDirectory}>{deviceOptions.map(option=><li key={option.value}>
          <button type="button" className="mw-row dsh-mobile-agent"
            data-agent-id={option.value} onClick={()=>setMobileDevice(option.value)}>
            <DeviceSummary option={option} chat/>
            <RightOutlined aria-hidden/>
          </button>
        </li>)}</ul> : !error && (loading?<ListSkeleton/>:<div className="mw-empty" role="status">当前范围没有可用的 Agent</div>)}
      </>}
    </Flex>
  </Card>
  const sourceSelected=Boolean(device)
  const sourceName=device && formatDeviceLabel(device,device.name)
  return <>
    <div className="desktop-chat-context">
      {sourceSelected && <button type="button" className="desktop-chat-source" aria-controls="dsh-desktop-source"
        aria-label={`切换客户端，当前为 ${sourceName}`}
        aria-expanded={editingSource} onClick={()=>setEditingSource(!editingSource)}>
        <span><strong>{sourceName}</strong></span><DownOutlined/>
      </button>}
      <div id="dsh-desktop-source" className="desktop-chat-fields" hidden={sourceSelected && !editingSource}>
        {scopeControl}
        <div className="desktop-chat-field">
          <div className="dsh-agent-directory-heading"><label htmlFor="dsh-desktop-client">Agent 客户端</label>{sortControl}</div>
          <IdentitySelect id="dsh-desktop-client" aria-label="Agent 客户端" value={device?.id} loading={loading}
            placeholder={selectedDevice&&!device&&!loading&&!activeTag?'所选客户端不可用':'选择 Agent 客户端'}
            notFoundContent={space?'当前工作空间暂无可用客户端':'暂无自己的客户端'}
            options={deviceOptions} virtual={false} searchable={!compact}
            onChange={id=>setSelectedDevice(id)} />
        </div>
      </div>
      {loadError}
    </div>
      {device && (offline || device.chatAllowed!==false) && selectedDevice && device.groups.length>0 ? <ScopedChat
        initialSession={selectedDevice===initialDevice && space?initialSession:undefined}
        key={source+'/'+selectedDevice} source={source} workspaceId={workspaceId} groups={device.groups}
        userId={user.id} device={device} deviceId={selectedDevice} api={api} />
        : <ChatPanel messages={[]} welcome={loading?{title:'正在查找在线客户端…'}:welcome} />}
  </>
}

function useVisibleDshStatuses(items:Session[],deviceId:string,api:Api,layoutKey:string) {
  const container=useRef<HTMLElement>(null)
  const cache=useRef<Parameters<typeof refreshVisibleStatuses>[1]>(new Map())
  const pageVisible=usePageVisible()
  const recovering=useServiceRecovering()
  const targets=JSON.stringify(items.filter(item=>!item.blank && dshSessionStatus(item)==='unknown').map(item=>[
    item.id,scopePath(item.scope)+'/'+encodeURIComponent(deviceId)+'/'+encodeURIComponent(item.id)+'/status-refresh',item.updatedAt??null
  ]))
  useEffect(()=>{
    if (!pageVisible || recovering || !container.current || targets==='[]') return
    const paths=new Map<string,[string,number|null]>()
    for (const [id,path,stamp] of JSON.parse(targets)) paths.set(id,[path,stamp])
    const visible=new Set<string>()
    let active=true
    let stop:(()=>void)|undefined
    const observer=new IntersectionObserver(entries=>{
      if (!active) return
      for (const entry of entries) {
        const id=(entry.target as HTMLElement).dataset.statusSession!
        if (entry.isIntersecting) visible.add(id)
        else visible.delete(id)
      }
      stop?.()
      stop=refreshVisibleStatuses([...visible].map(id=>paths.get(id)!),cache.current,async path=>
        (await api<{checked?:boolean}>(path,'POST',{})).checked===true)
    })
    container.current.querySelectorAll<HTMLElement>('[data-status-session]').forEach(row=>{
      if (paths.has(row.dataset.statusSession!)) observer.observe(row)
    })
    return ()=>{active=false;observer.disconnect();stop?.()}
  },[api,pageVisible,recovering,targets,layoutKey])
  return container
}

function DshSessionGroup({title,items,listKey,onSelect,rowActions,api,deviceId,selectionCache,searching,activeId}:Pick<ComponentProps<typeof RecentConversations>,
  'title'|'listKey'|'onSelect'|'rowActions'> & {items:Session[];api:Api;deviceId:string;selectionCache:ReturnType<typeof useWorkbenchSelection>;searching:boolean;activeId?:string}) {
  const {compact,drafts}=useWorkbench()
  const started=compact?items.reduce((total,item)=>total+Number(!item.blank),0):items.length
  const [folded,setFolded]=useState(()=>selectionCache.get(listKey+'/fold')==='yes')
  const expanded=searching || !folded
  const {visible,footer}=useConversationList(listKey,items.length,true)
  const rows=useConversationPage(expanded?items:[],item=>sessionKey(item.scope,deviceId,item.id),visible,compact)
  const container=useVisibleDshStatuses(rows,deviceId,api,listKey)
  if (!items.length) return null
  function toggle() {
    if (folded) selectionCache.remove(listKey+'/fold')
    else selectionCache.set(listKey+'/fold','yes')
    setFolded(!folded)
  }
  return <section className="dsh-session-group" ref={container} aria-label={title}>
    <h2><button type="button" className="dsh-group-toggle" aria-expanded={expanded} disabled={searching} onClick={toggle}>
      {expanded?<DownOutlined/>:<RightOutlined/>}<span>{title}</span>{(!compact || started>0) && <small>{compact?started:items.length}</small>}
    </button></h2>
    {expanded && (compact ? <RecentConversations {...{title,listKey,onSelect,rowActions,visible,footer}} hideTitle preparedPage
      flat={!started}
      items={rows.map(item=>{
        const channel=sessionKey(item.scope,deviceId,item.id)
        const blank=item.blank && !hasDraft(drafts?.get(channel))
        return {...item,channel,chatTail:item,blank:item.blank,status:item.blank?undefined:dshSessionStatus(item),
          ...(blank?{title:item.writable===false?'空会话':'开始对话',icon:<FormOutlined/>}:{})}
      })} searchable={false} empty={{title:'暂无会话'}}/>
      : <><Conversations activeKey={activeId} groupable onActiveChange={onSelect} items={rows.map(item=>({key:item.id,
          label:<ConversationListButton sessionId={item.blank?undefined:item.id} title={item.title} active={item.id===activeId} status={item.blank?undefined:dshSessionStatus(item)}/>,
          group:conversationDateGroup(item.updatedAt)}))}/>{footer}</>)}
  </section>
}

const deviceCatalogues=createCatalogueCache<Session>()

function ScopedChat({source,groups,workspaceId,deviceHeading,userId,device,deviceId,api,initialSession,returnFromDirect}: {
  returnFromDirect?:()=>void
  initialSession?:{id:string;group:string}
  source:string;device:Device;groups:DshGroup[];workspaceId?:string;deviceHeading?:ReactNode;userId:string;deviceId:string;api:Api
}) {
  const {compact,navigation,conversations,pullRefresh}=useWorkbench()
  const selectionCache=useWorkbenchSelection(userId,workspaceId)
  const recovering=useServiceRecovering()
  const listKey='list/'+source+'/'+deviceId+'/'
  const groupIds=JSON.stringify([...new Set(groups.map(item=>item.id))])
  const [catalogue,setCatalogue] = useState<Catalogue>()
  const [createScopes,setCreateScopes]=useState<Record<string,string>>({})
  const [newGroup,setNewGroup]=useState<string>()
  const [query,setQuery]=useState(()=>initialSession?'':navigation?.get(listKey+'/search')??'')
  const [groupFilter,setGroupFilter]=useState(()=>initialSession?'':navigation?.get(listKey+'/group')??'')
  const deferredQuery=useDeferredValue(query)
  const listScroll=useRef<number|null>(null)
  const [fileRelay, setFileRelay] = useState<ChatFileLimits>()
  const [error, setError] = useState('')
  const [selectedSession,setSelectedSession] = useState(initialSession?.id??'')
  const [threadGroup,setThreadGroup]=useState(initialSession?.group??'')
  const [mobileThreadOpen,setMobileThreadOpen] = useState(!!initialSession)
  const [onlyQuestions,setOnlyQuestions]=useState(()=>!initialSession && navigation?.get(listKey+'/questions')==='yes')
  function clearFilters() {
    setQuery('');setOnlyQuestions(false);setGroupFilter('')
    for (const field of ['search','questions','group']) navigation?.delete(listKey+'/'+field)
  }
  const back=useThreadBack(mobileThreadOpen,selectedSession,()=>{
    setMobileThreadOpen(false)
    if(returnFromDirect)returnFromDirect()
    else setRevision(value=>value+1)
  })
  const [creating,setCreating] = useState(false)
  const [creationError,setCreationError] = useState('')
  const creation = useRef<{id:string;group:string} | null>(null)
  const catalogueEpoch = useRef(0)
  const [revision,setRevision] = useState(0)
  const [syncedAt,setSyncedAt] = useState<number>()
  const [pendingArchive,setPendingArchive]=useState<Session>()

  const pageVisible=usePageVisible()
  useLayoutEffect(()=>{
    if (mobileThreadOpen || listScroll.current===null) return
    const page=document.querySelector('.mw-page[data-active="true"]')
    if (page) page.scrollTop=listScroll.current
    listScroll.current=null
  },[mobileThreadOpen])
  function openThread(id:string,group:string) {
    setThreadGroup(group)
    listScroll.current=document.querySelector('.mw-page[data-active="true"]')?.scrollTop??0
    setSelectedSession(id)
    setMobileThreadOpen(true)
  }
  const batch=device.catalogueBatch===true
  const origin=useContext(ServerLinkContext)?.origin??window.location.origin
  const retainOffline=device.own===true || source===scopePath('default')
  useEffect(() => {
    if (!pageVisible) return
    const controller=new AbortController()
    let refresh: ReturnType<typeof setTimeout>
    const ids=JSON.parse(groupIds) as string[]
    const path=source+'/devices/'+encodeURIComponent(deviceId)+'/catalogue'
    const cache=deviceCatalogues.open(origin,userId,path)
    let idle=0
    async function load() {
      const epoch = catalogueEpoch.current
      try {
        const result=await loadCatalogues<Session>(api,path,ids,cache.versions(),batch,controller.signal)
        if (controller.signal.aborted || epoch!==catalogueEpoch.current) return
        idle=batch && result.length===ids.length && result.every(({data})=>data.available && !data.sessions)
          ? Math.min(3,idle+1) : 0
        const readings=cache.accept(result)
        if (!readings.length) throw new Error('会话列表加载失败，请重试')
        const available=readings.filter(item=>item.data.available)
        conversations?.observe(available.flatMap(({data})=>(data.sessions??[]).flatMap(item=>item.lastSeq==null && !isInitialSession(item)?[]:
          [{key:sessionKey(item.scope,deviceId,item.id),seen:{seq:item.lastSeq??0}}])))
        if (available.length) setSyncedAt(Math.max(...available.map(item=>item.data.syncedAt??0))||undefined)
        setCreateScopes(Object.fromEntries(available.flatMap(({id,data})=>data.createScope?[[id,data.createScope]]:[])))
        setCatalogue(previous=>{
          const sessions=mergeCatalogueSessions(previous?.sessions??[],ids,readings,retainOffline)
          return {available:available.length>0,availableGroups:available.map(item=>item.id),unavailableReason:available.length?undefined:
            readings.every(item=>item.data.unavailableReason==='unauthorized')?'unauthorized':'offline',sessions}
        })
        setError(readings.length===ids.length?'':'部分工作区暂未同步，可刷新重试')
      } catch (cause) {
        idle=Math.min(3,idle+1)
        if (!controller.signal.aborted && epoch===catalogueEpoch.current) {
          if (isAccessDenied(cause)) {
            cache.clear()
            setCatalogue({available:false,unavailableReason:'unauthorized',sessions:[]})
            setCreateScopes({})
          }
          if(!(cause instanceof BackendPausedError)) setError(cause instanceof Error ? cause.message : '会话列表加载失败')
        }
      } finally {
        if (!controller.signal.aborted) {
          // Keep live messages on SSE. Spread idle directory refreshes across clients.
          const base=compact?30000:10000
          refresh=setTimeout(load,base*(idle>=3?2:1)+Math.random()*1000)
        }
      }
    }
    void load()
    return () => { controller.abort(); clearTimeout(refresh) }
  }, [api, origin, userId, source, groupIds, deviceId, revision, pageVisible,compact,batch,retainOffline,conversations,pullRefresh])
  useEffect(()=>{
    if (!pageVisible) return
    let active=true
    void api<ChatFileLimits>('dsh-conversations/file-relay-settings')
      .then(settings=>{if(active) setFileRelay(settings)})
      .catch(()=>{if(active) setFileRelay(undefined)})
    return ()=>{active=false}
  },[api,origin,pageVisible])

  const groupVisible=groups.some(group=>group.id===threadGroup)
  const session = groupVisible
    ? catalogue?.sessions.find(item => item.id===selectedSession && item.group===threadGroup) : undefined
  // A newly forked thread can be selected before it appears in the catalogue.
  const opened=useRef<Session | undefined>(undefined)
  useEffect(()=>{
    const previous=opened.current
    opened.current=session
    if (selectedSession && !session && (!groupVisible ||
      (previous?.id===selectedSession && previous.group===threadGroup))) {
      setSelectedSession('')
      setMobileThreadOpen(false)
    }
  },[selectedSession,session,groupVisible,threadGroup])
  const sessionAvailable=(item:Session)=>Boolean(catalogue?.available && device?.online!==false &&
    catalogue.availableGroups?.includes(item.group??''))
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
    conversations?.forget(sessionPath(item))
    catalogueEpoch.current++
    setCatalogue(previous=>previous && {...previous,sessions:previous.sessions.filter(entry=>entry.id!==item.id || entry.scope!==item.scope)})
    if(selectedSession===item.id){setSelectedSession('');setMobileThreadOpen(false)}
    setRevision(value=>value+1)
  }
  function updateTitle(id:string,scope:string,title:string) {
    catalogueEpoch.current++
    setCatalogue(previous=>previous && {...previous,
      sessions:previous.sessions.map(item=>item.id===id && item.scope===scope ? renamedSession(item,title) : item)})
  }
  // 消息分叉：在指定边界复制出新会话，成功后刷新目录并打开新会话。
  async function forkSession(item:Session,atSeq?:number):Promise<string|undefined> {
    try {
      const created=await api<{sessionId:string}>(sessionPath(item)+'/fork','POST',{...(atSeq!==undefined?{atSeq}:{})})
      catalogueEpoch.current++
      setRevision(value=>value+1)
      if (created.sessionId) openThread(created.sessionId,item.group!)
      return undefined
    } catch (cause) {
      return cause instanceof Error?cause.message:'分叉请求失败，请稍后重试'
    }
  }
  async function create(targetGroup:string) {
    const scope=createScopes[targetGroup]
    if (!scope || !catalogue || creating) return
    setCreating(true)
    setCreationError('')
    try {
      if (creation.current?.group!==targetGroup) creation.current={id:chatRequestId(),group:targetGroup}
      const created = await api<Omit<Session,'scope'>>(scopePath(scope)+'/'+encodeURIComponent(deviceId)+'/sessions','POST',{id:creation.current.id,group:targetGroup})
      const session = {...created,scope,group:targetGroup,title:dshSessionTitle(created)}
      catalogueEpoch.current++
      setCatalogue(previous=>{
        const current = previous ?? catalogue
        return {...current,sessions:[session,...current.sessions.filter(entry=>entry.id!==session.id)]}
      })
      openThread(session.id,targetGroup)
      creation.current=null
      setNewGroup(undefined)
    } catch (cause) {
      setCreationError(cause instanceof Error ? cause.message : '新建会话失败，请重试')
    } finally { setCreating(false) }
  }
  const welcome = catalogue?.available
    ? catalogue.sessions.length
      ? { title: '选择会话', description: '选择一条会话查看消息。' }
      : { title: '当前设备暂无会话', description: Object.keys(createScopes).length ? '点击「新建会话」开始对话。' : undefined }
    : !catalogue && !error
      ? {title:'加载会话中'}
      : catalogue?.unavailableReason==='unauthorized' ? {title:'工作区未授权或已移除',description:'请在客户端检查 Chat / Team 授权。'} : {title:error?'读取会话失败':'设备离线',description:'客户端重新连接后会恢复会话列表。'}
  const syncLabel=syncedAt ? '上次同步 '+new Date(syncedAt).toLocaleTimeString('zh-CN') : '尚未同步'
  const refresh=<Tooltip title={syncLabel}><Button size="small" type="text" aria-label="刷新会话"
    icon={<ReloadOutlined/>} onClick={()=>setRevision(value=>value+1)} /></Tooltip>
  const ordered=orderedDshGroups(groups,catalogue?.sessions??[])
  const selectedGroup=ordered.find(item=>item.id===groupFilter)
  const candidates=ordered.filter(item=>Boolean(createScopes[item.id]) && (!selectedGroup || selectedGroup.id===item.id))
  const term=deferredQuery.trim().toLocaleLowerCase()
  const visibleIds=new Set(selectedGroup?[selectedGroup.id]:groups.map(group=>group.id))
  const results=(catalogue?.sessions??[]).filter(item=>visibleIds.has(item.group??'') && (item.title.toLocaleLowerCase().includes(term)
    || (compact && item.blank && '开始对话'.includes(term))))
  const questions=results.filter(item=>item.question)
  const matches=onlyQuestions?questions:results
  const noMatches=Boolean(catalogue?.available && !matches.length && (term || onlyQuestions || selectedGroup))
  const emptyTitle=!noMatches ? welcome.title : term?'没有匹配的会话':onlyQuestions?'暂无待处理会话':'当前工作区暂无会话'
  const newSession=()=>{
    if (candidates.length===1) void create(candidates[0].id)
    else if (candidates.length) setNewGroup(candidates[0].id)
  }
  const addSession=device.online!==false && candidates.length>0 && <Button type="primary" size={compact?'middle':'small'}
    icon={<PlusOutlined/>} loading={creating} aria-label="新建会话" onClick={newSession}>{compact?'新建':'新建会话'}</Button>
  const filters=<div className="dsh-session-filters">
    <Input type="search" autoComplete="off" allowClear prefix={<SearchOutlined aria-hidden/>}
      className="mw-conversation-search" aria-label={compact?'搜索此 Agent 的会话':'搜索会话'} placeholder="搜索会话"
      value={query} onChange={event=>{setQuery(event.target.value);navigation?.set(listKey+'/search',event.target.value)}}/>
    {groups.length>1 && <Select aria-label="筛选 DSH 工作区" value={selectedGroup?.id??''}
      options={[{value:'',label:'全部工作区'},...ordered.map(item=>({value:item.id,label:item.name}))]}
      onChange={id=>{setGroupFilter(id);navigation?.set(listKey+'/group',id)}}/>}
    <Button aria-pressed={onlyQuestions} type={onlyQuestions?'primary':'default'}
      title="只看等待回答或审批的会话"
      onClick={()=>{setOnlyQuestions(!onlyQuestions);navigation?.set(listKey+'/questions',onlyQuestions?'no':'yes')}}>
      待处理{questions.length>0 && ' '+questions.length}
    </Button>
    {compact && refresh}
  </div>
  const sessionGroups=<>
    {!recovering && (error||creationError) && <Alert type="warning" title={error||creationError}/>}
    {!matches.length && <div className="mw-empty dsh-session-empty" role="status">
      {emptyTitle}
      {noMatches && <Button type="link" onClick={clearFilters}>清除筛选</Button>}
    </div>}
    {ordered.map(group=>{
      const items=matches.filter(item=>item.group===group.id)
      return <DshSessionGroup key={group.id} api={api} deviceId={deviceId} title={group.name} items={items}
        listKey={listKey+'/'+group.id} selectionCache={selectionCache} searching={Boolean(term || onlyQuestions)}
        activeId={threadGroup===group.id?selectedSession:undefined} onSelect={id=>openThread(id,group.id)}
        rowActions={id=>{
          const item=items.find(candidate=>candidate.id===id)
          if (!item || !sessionAvailable(item)) return []
          return [
            ...(item.canRename?[{kind:'rename' as const,run:(title:string)=>renameSession(item,title)}]:[]),
            ...(item.canArchive?[{kind:'archive' as const,detail:archiveDetail,run:()=>archiveSession(item)}]:[]),
          ]
        }}/>
    })}
    {newGroup!==undefined && <Modal title="新建会话" open okText="新建" cancelText="取消" confirmLoading={creating}
      onCancel={()=>{if(!creating)setNewGroup(undefined)}} okButtonProps={{disabled:!createScopes[newGroup] || device.online===false}}
      onOk={()=>void create(newGroup)}>
      <Select aria-label="选择 DSH 工作区" value={newGroup} onChange={setNewGroup} options={candidates.map(item=>({value:item.id,label:item.name}))}/>
      {creationError && <Alert type="error" title={creationError} showIcon/>}
    </Modal>}
  </>
  if (compact && (!mobileThreadOpen || !channel)) return <section className="dsh-mobile-session-list" aria-label="会话列表">
    <header className="dsh-mobile-agent-heading">{deviceHeading}{addSession}</header>{filters}
    {!catalogue && !error?<ListSkeleton/>:sessionGroups}
    {initialSession && catalogue?.available && !session && <Alert type="info" title="会话已移除或不再共享，请选择其他会话。"/>}
  </section>
  return <>
      {!compact && <aside className="vacp-chat-conversations" aria-label="会话列表">
        <div className="dsh-desktop-list-actions">{addSession}{refresh}</div>{filters}{sessionGroups}
      </aside>}
      {pendingArchive && <ConversationActionDialog item={pendingArchive} onClose={()=>setPendingArchive(undefined)}
        action={{kind:'archive',detail:archiveDetail,run:()=>archiveSession(pendingArchive)}}/>}
      {compact && !recovering && error && <Alert type="error" title={error} showIcon />}
      {compact && creationError && <Alert type="warning" title={creationError} showIcon />}
      {channel ? <Conversation key={channel} channel={channel} userId={userId} online={Boolean(session && sessionAvailable(session))}
        target={{kind:'chat',deviceId,group:threadGroup,id:selectedSession,view:source===scopePath('default')?'mine':'space'}}
        deviceLabel={[device && formatDeviceLabel(device,device.name),device?.instanceId?.slice(0,8)].filter(Boolean).join(' · ')}
        writable={session?.writable!==false} modelPicker={session?.modelPicker===true} canChangePermissions={session?.canChangePermissions}
        queueDock={session?.queueDock===true} queueEdit={session?.queueEdit===true} slashCommands={session?.slashCommands===true}
        stop={session?.stop===true}
        sessionChanges={session?.sessionChanges===true}
        steer={session?.steer===true} chatImages={session?.chatImages===true}
        onFork={session?.forkChat===true && sessionAvailable(session) ? atSeq=>forkSession(session,atSeq) : undefined}
        onRename={session?.canRename && sessionAvailable(session) ? title=>renameSession(session,title) : undefined}
        onArchive={!compact && session?.canArchive && catalogue?.available ? ()=>setPendingArchive(session) : undefined}
        fileRelay={session?.files === true ? fileRelay : undefined} title={session?.title} blank={session?.blank}
        groupName={groups.find(item=>item.id===session?.group)?.name}
        conversations={compact?{activeKey:selectedSession}:undefined}
        onAccepted={()=>setRevision(value=>value+1)}
        mobileThreadOpen={mobileThreadOpen} onMobileBack={back} api={api} />
        : <ChatPanel messages={[]} welcome={noMatches?{title:emptyTitle,description:'调整搜索内容或清除左侧筛选条件。'}:welcome} />}
  </>

}

/** 草稿输入的命令式句柄：父组件读取/改写草稿而无需持有其状态。 */
type DshDraftHandle = {
  get: () => string
  set: (value: string | ((current: string) => string)) => void
  focus: (options?: { cursor?: 'end' }) => void
}

/**
 * 自持草稿状态的输入区：把键入引发的重渲染隔离在输入框内部，
 * 会话主体（消息列表/轨迹/统计）不再随每个字符重渲染。
 */
const DshDraftComposer = memo(forwardRef<DshDraftHandle,
  Omit<ChatComposerProps, 'value' | 'onChange'> & { drafts: Drafts | undefined; channel: string; commands?: DshCommand[]; openModel?: () => void; onEmptyChange?: (empty: boolean) => void }>(
function DshDraftComposer({ drafts, channel, commands = [], openModel, onEmptyChange, onSubmit, ...rest }, ref) {
  const [text, setText] = useState(drafts?.get(channel)?.text ?? '')
  const current = useRef(text)
  const empty = useRef(!text.trim())
  const input = useRef<ChatSenderRef>(null)
  const last = useRef(onEmptyChange)
  last.current = onEmptyChange
  const [menu, setMenu] = useState<'slash' | 'bulb' | null>(null)
  const [slashIndex, setSlashIndex] = useState(0)
  const menuId = useId()
  const anchor = useRef<HTMLDivElement>(null)
  const slashList = useRef<HTMLDivElement>(null)
  const openFiles = useRef<() => void>(null)
  const disabled = Boolean(rest.disabled || rest.submitting)
  const bulb = menu === 'bulb'
  const options = { bulb, file: Boolean(rest.attachments && !rest.attachments.disabled), model: Boolean(openModel) }
  const items = menu && !disabled ? commandMenuItems(text, commands, options) : []
  const replaceToken = !text.trim() || commandMenuItems(text, commands, { ...options, bulb: false }).length > 0
  const hasFiles = Boolean(rest.attachments?.items?.length)
  const commandNote = hasFiles ? '请先处理附件' : !replaceToken ? '请先处理当前草稿' : '选中后填入，发送时执行'
  const canComplete = replaceToken && !hasFiles
  const promptBase = replaceToken ? '' : text + (/\s$/.test(text) ? '' : '\n')
  const prompts = bulb && !disabled && !slashCommandTarget(promptBase, commands)
    ? defaultPromptItems.filter(item => (promptBase + item.value).length <= (rest.maxLength ?? Infinity)) : []
  type Choice = DshMenuItem | typeof defaultPromptItems[number]
  const choices: Choice[] = [...items.filter(item => item.kind !== 'command' || canComplete), ...prompts]
  const active = choices[slashIndex] ?? choices[0]
  const visible = items.length + prompts.length > 0
  function closeMenu() { setMenu(null); setSlashIndex(0) }
  useNativeBack('popup', Boolean(rest.compact && visible), closeMenu)
  useEffect(() => {
    if (disabled) closeMenu()
  }, [disabled])
  useEffect(() => {
    if (!visible) return
    function outside(event: Event) {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) closeMenu()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
    }
  }, [visible])
  useLayoutEffect(() => {
    if (!visible) return
    slashList.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [visible, slashIndex, bulb, text])
  useImperativeHandle(ref, () => ({
    get: () => current.current,
    set: value => { apply(typeof value === 'function' ? value(current.current) : value) },
    focus: options => input.current?.focus(options),
  }))
  function apply(next: string) {
    current.current = next
    setText(next)
    saveDraft(drafts, channel, { text: next })
    const isEmpty = !next.trim()
    if (isEmpty !== empty.current) {
      empty.current = isEmpty
      last.current?.(isEmpty)
    }
  }
  function pick(item: Choice) {
    if (disabled) return
    closeMenu()
    if (!('kind' in item)) {
      apply(promptBase + item.value)
    } else if (item.kind === 'command') {
      if (!canComplete) return
      apply(insertDshCommand(text, item.name, items))
    } else {
      if (replaceToken) apply('')
      if (item.kind === 'file') openFiles.current?.()
      else openModel?.()
      return
    }
    input.current?.focus({ cursor: 'end' })
  }
  function group(label: string, entries: Choice[], note?: string) {
    if (!entries.length) return null
    return <div role="group" aria-label={label}>
      <div className="dsh-slash-heading">{label}{note && <small>{note}</small>}</div>
      {entries.map(item => {
        const command = 'kind' in item
        const description = command ? item.description : item.value
        return <button key={command ? '/' + item.name : item.key} type="button" role="option" tabIndex={-1}
          className="dsh-slash-item" aria-selected={active === item} title={description}
          disabled={command && item.kind === 'command' && !canComplete}
          onMouseDown={event => event.preventDefault()} onClick={() => pick(item)}>
          <span className="dsh-slash-name">{command ? '/' + item.name : item.label}</span>
          {command && item.hint && <span className="dsh-slash-hint">{item.hint}</span>}
          <span className="dsh-slash-desc">{description}</span>
        </button>
      })}
    </div>
  }
  return <div className="dsh-composer-anchor" ref={anchor}
    onPointerDownCapture={event => {
      const target = event.target
      if (target instanceof Element && !target.closest('.dsh-slash-menu,.dsh-bulb-trigger,textarea')) closeMenu()
    }}
    onKeyDownCapture={event => {
      if (!visible || !(event.target instanceof Element && event.target.closest('textarea,.dsh-bulb-trigger'))) return
      const action = menuKeyAction(event.nativeEvent)
      if (!action || (action !== 'close' && !active)) return
      event.preventDefault()
      event.stopPropagation()
      if (action === 'close') closeMenu()
      else if (action === 'pick') pick(active)
      else setSlashIndex((choices.indexOf(active) + (action === 'next' ? 1 : -1) + choices.length) % choices.length)
    }}>
    {visible && <div className="dsh-slash-menu" role="listbox" aria-label="斜杠命令" id={menuId} ref={slashList}>
      {group('DSH 指令', items.filter(item => item.kind === 'command'), commandNote)}
      {group('VACP 快捷操作', items.filter(item => item.kind !== 'command'))}
      {group('输入建议', prompts)}
    </div>}
    <ChatComposer {...rest} value={text} senderRef={input} openAttachmentsRef={openFiles}
      onOpenCommands={()=>{setSlashIndex(0);setMenu('bulb')}}
      suggestionTrigger={<Button size="small" type={visible ? 'default' : 'text'} className="dsh-bulb-trigger"
        icon={<BulbOutlined />} aria-label="输入建议" title="指令与输入建议" disabled={disabled}
        aria-haspopup="listbox" aria-expanded={visible} aria-controls={visible ? menuId : undefined}
        onKeyDown={event => {
          if (!visible && event.key === 'ArrowDown') { event.preventDefault(); setMenu('bulb') }
        }}
        onClick={() => { setSlashIndex(0); setMenu(bulb ? null : 'bulb') }}>
        {!rest.compact && '输入建议'}
      </Button>}
      onChange={value => { apply(value); setSlashIndex(0); setMenu(value.startsWith('/') ? 'slash' : null) }}
      onSubmit={value => {
        const native = commandMenuItems(value.trim(), commands, { ...options, bulb: false })
          .find(item => item.kind !== 'command' && '/' + item.name === value.trim().toLowerCase())
        if (native) { if (!replaceToken) apply(''); pick(native); return }
        closeMenu()
        onSubmit(value)
      }}/>
  </div>
}))

/** 可折叠「思考过程」块：桌面默认折叠，流式出现增量时自动展开并滚到尾部；移动端默认折叠。 */
function DshReasoning({text,streaming,compact}:{text:string;streaming:boolean;compact:boolean}) {
  const [open,setOpen]=useState(false)
  const body=useRef<HTMLPreElement>(null)
  const seen=useRef('')
  useEffect(()=>{
    if (!compact && streaming && !seen.current && text) setOpen(true)
    seen.current=text
  },[text,streaming,compact])
  useEffect(()=>{
    if (open && streaming && body.current) body.current.scrollTop=body.current.scrollHeight
  },[text,open,streaming])
  return <details className="dsh-reasoning" data-compact={compact || undefined} open={open}
    onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary><span>思考过程</span>{streaming && <em role="status">生成中</em>}</summary>
    {open && <pre ref={body}>{text}</pre>}
  </details>
}

function Conversation({ channel, target, userId, online, api, fileRelay, title, groupName, deviceLabel, conversations, onAccepted, writable, modelPicker, canChangePermissions, queueDock, queueEdit, slashCommands, stop, steer, chatImages, onRename,onArchive,onFork,
  mobileThreadOpen, onMobileBack,sessionChanges,blank }: {
  blank?:boolean
  sessionChanges:boolean
  target:ChatTarget
  channel: string; userId: string; online: boolean; api: Api; fileRelay?: ChatFileLimits; title?: string; groupName?: string; conversations?: ConversationsProps; onAccepted?:()=>void;
  modelPicker:boolean; canChangePermissions?:boolean; steer:boolean; chatImages:boolean
  queueDock:boolean; queueEdit:boolean; slashCommands:boolean; stop:boolean
  mobileThreadOpen:boolean; onMobileBack:()=>void; writable:boolean
  deviceLabel:string
  onRename?:(title:string)=>Promise<void>
  onArchive?:()=>void
  onFork?:(atSeq:number)=>Promise<string|undefined>
}) {
  const {transport,drafts,compact,chatStream,conversations:library}=useWorkbench()
  const foreground=usePageVisible()
  const notificationTarget=useRef(target)
  notificationTarget.current=target
  useEffect(()=>{if(library && online)library.visit(channel)},[library,channel,online])
  const editableTitle=blank?'':title??''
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
  const receipts=useRef<ChatReceipt[]>(drafts?.get(channel)?.receipts??[])
  const [deliveryRows,setDeliveryRows]=useState(()=>receipts.current.map(receipt=>({...receipt,status:'unknown'})))
  const visibleReceipts=deliveryRows.filter(row=>row.status!=='accepted' && row.status!=='sending')
  const checking=useRef(new Set<string>())
  function recordReceipt(receipt:ChatReceipt,status:string) {
    const others=(drafts?.get(channel)?.receipts??receipts.current).filter(item=>item.id!==receipt.id)
    receipts.current=status==='accepted' || status==='rejected'?others:[...others,receipt]
    saveDraft(drafts,channel,{receipts:receipts.current})
    setDeliveryRows(previous=>[...previous.filter(row=>row.id!==receipt.id && row.status!=='accepted' && row.status!=='rejected'),{...receipt,status}])
  }
  function finishReceipt(receipt:ChatReceipt,status:string) {
    if (!(drafts?drafts.get(channel)?.receipts:receipts.current)?.some(item=>item.id===receipt.id)) return
    const draft= drafts?.get(channel)
    if (status==='accepted' && draft?.version===receipt.version) {
      edit('')
      attachments.clear()
      saveDraft(drafts,channel,{text:'',files:undefined})
    }
    recordReceipt(receipt,status)
    if (status==='accepted') onAccepted?.()
  }
  // 会话历史：打开时先用本地缓存渲染，SSE 快照只刷新尾部；
  // 向上翻页时按最早一条消息的 seq 向服务端按需取更早的一页。
  const service=useContext(ServerLinkContext)?.origin??window.location.origin
  const cacheChannel=JSON.stringify([service,channel])
  const legacyChannel=service===window.location.origin?channel:null
  const cachedHistory=useMemo(()=>readHistoryCache(userId,cacheChannel,legacyChannel),[userId,cacheChannel,legacyChannel])
  const diskPages=useRef([...(cachedHistory?.pages??[])])
  const gaps=useRef([...(cachedHistory?.gaps??[])])
  const initial=useMemo(()=>{
    const rows=(cachedHistory?.messages??[]) as Message[]
    const boundary=cachedHistory?.gaps?.at(-1)?.before??-Infinity
    const visible=rows.filter(row=>row.seq>=boundary).slice(-historyPageSize)
    return {visible,hidden:rows.slice(0,rows.length-visible.length)}
  },[cachedHistory])
  const hiddenHistory=useRef(initial.hidden)
  const fetchingPage=useRef(false)
  const historyEpoch=useRef(0)
  useEffect(()=>()=>{historyEpoch.current++},[])
  const [messages, setMessages] = useState<Message[]>(initial.visible)
  const currentMessages=useRef(messages)
  useLayoutEffect(()=>{currentMessages.current=messages},[messages])
  const [earlier,setEarlier]=useState<{loading:boolean;available:boolean|undefined}>(()=>({
    loading:false, available:cachedHistory && cachedHistory.messages.length && cachedHistory.hasMore===false ? false : undefined}))
  const historyLoaded=useRef(Boolean(cachedHistory?.messages.length))
  // 宿主按“消息事件”计页，部分事件映射后会被过滤；因此翻页以服务端返回的
  // 游标链接为准（始终前进），而不是假设已加载列表的最小 seq 就是下一页起点。
  const historyCursor=useRef<number|undefined>(cachedHistory?.before)
  async function loadEarlier() {
    if (fetchingPage.current) return
    let bridge=gaps.current.at(-1)
    let boundary=bridge?.before??-Infinity
    const newestDisk=diskPages.current.at(-1)
    let missingPage=false
    if (newestDisk && newestDisk.last>=boundary &&
        (!hiddenHistory.current.length || hiddenHistory.current.at(-1)!.seq<boundary)) {
      const disk=diskPages.current.pop()!
      const page=readHistoryPage(userId,cacheChannel,disk) as Message[]|undefined
      if (page) hiddenHistory.current.unshift(...page)
      else {
        diskPages.current=[]
        gaps.current=[]
        bridge=undefined
        boundary=-Infinity
        historyCursor.current=hiddenHistory.current[0]?.seq??messages[0]?.seq
        setEarlier({loading:false,available:true})
        missingPage=true
      }
    }
    const start=hiddenHistory.current.findIndex(m=>m.seq>=boundary)
    if (start!==-1) {
      fetchingPage.current=true
      const page=hiddenHistory.current.splice(Math.max(start,hiddenHistory.current.length-historyPageSize))
      setMessages(previous=>[...page,...previous])
      return
    }
    if (earlier.loading || (!bridge && !missingPage && earlier.available===false) || !online) return
    fetchingPage.current=true
    const before=bridge?.before??historyCursor.current ?? (messages.length
      ? messages.reduce((oldest,message)=>Math.min(oldest,message.seq),messages[0].seq) : undefined)
    const epoch=historyEpoch.current
    setEarlier(previous=>({...previous,loading:true}))
    try {
      const page=await api<{messages:Message[];hasMore:boolean;before?:number}>(channel+'/history'+(before!==undefined?'?before='+before+(bridge?'&after='+bridge.after:''):''))
      if (epoch!==historyEpoch.current) return
      const floor=before ?? Infinity
      const fresh=page.messages.filter(item=>item.seq<floor && (!bridge || item.seq>bridge.after))
      const more=page.hasMore===true && typeof page.before==='number' && page.before<floor
      if (bridge) {
        if (!more || page.before!<=bridge.after+1) gaps.current.pop()
        else bridge.before=page.before!
        setEarlier(previous=>({...previous,loading:false}))
      } else {
        if (typeof page.before==='number') historyCursor.current=page.before
        setEarlier({loading:false,available:more})
      }
      if (fresh.length) {
        historyLoaded.current=true
        setMessages(previous=>[...fresh.filter(item=>!previous.some(loaded=>loaded.seq===item.seq)),...previous])
      }
    } catch (cause) {
      if (epoch!==historyEpoch.current) return
      setEarlier(previous=>({...previous,loading:false}))
      setNotice(cause instanceof Error?cause.message:'加载更早的消息失败，请稍后重试')
    } finally {if(epoch===historyEpoch.current)fetchingPage.current=false}
  }
  useLayoutEffect(()=>{if (!earlier.loading) fetchingPage.current=false},[messages,earlier.loading])
  useEffect(() => {
    if (!historyLoaded.current || earlier.loading) return
    if (messages.length) writeHistoryCache(userId,cacheChannel,[...hiddenHistory.current,...messages],earlier.available!==false,historyCursor.current,diskPages.current,gaps.current)
    else dropHistoryCache(userId,cacheChannel,legacyChannel)
  },[userId,cacheChannel,legacyChannel,messages,earlier.loading,earlier.available])
  const [draft, setDraft] = useState('')
  const [draftReasoning, setDraftReasoning] = useState('')
  const [liveThinking,setLiveThinking]=useState(false)
  const [question,setQuestion]=useState<DshQuestion|null>(null)
  const [waitingMessage,setWaitingMessage]=useState('')
  const [running, setRunning] = useState(false)
  // 生成中发送的消息进入 DSH 排队（next-turn）；队列条展示这些消息并提供引导按钮。
  const [queue,setQueue]=useState<{id:string;text:string;placement:'queued'|'steering'|'context'}[]>([])
  // 会话级斜杠命令目录（commands 帧）；旧插件不推送则保持为空、功能自动关闭。
  const [commands,setCommands]=useState<DshCommand[]>([])
  // 队列条的行内编辑与操作中的条目。
  const [queueEditing,setQueueEditing]=useState<{id:string;text:string}>()
  const [queueBusyId,setQueueBusyId]=useState<string>()
  const draftInput = useRef<DshDraftHandle>(null)
  const [draftEmpty, setDraftEmpty] = useState(() => !(drafts?.get(channel)?.text ?? '').trim())
  function edit(value:string){draftInput.current?.set(value)}
  const [streamAttempt,setStreamAttempt]=useState(0)
  const [streamRevision,retryStream]=useState(0)
  const [connected, setConnected] = useState(false)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState('')
  const [turnError, setTurnError] = useState('')
  const [continued,setContinued]=useState<number>()
  const [snapshot, setSnapshot] = useState(false)
  useEffect(()=>{
    if (!snapshot || !foreground || !mobileThreadOpen || !library || !online)return
    const last=messages.at(-1)
    library.seen(channel,{seq:last?.seq??0})
  },[channel,snapshot,foreground,mobileThreadOpen,library,messages,online])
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
  const [catalogueError,setCatalogueError]=useState('')
  const [modelRefresh,setModelRefresh]=useState(0)
  const modelRevision=useRef(0)
  const permissionRevision=useRef(0)
  const busy = useRef(false)
  const attachments = useChatAttachments(fileRelay,pending,setNotice,channel)

  useEffect(() => {
    setStreamAttempt(0)
    setConnected(false)
    setCommands([])
    if (!online) {
      return
    }
    let liveTurn = false
    let hasOutputLimit = false
    const path=channel+'/stream'
    let advertised=new Map<number,Message>()
    const requestPath=()=>{
      const cached=[...hiddenHistory.current.slice(-8),...currentMessages.current].filter(m=>m.cacheTag).slice(-32)
      advertised=new Map(cached.map(m=>[m.seq,m]))
      return cached.length?path+'?known='+cached.map(m=>m.cacheTag).join('-'):path
    }
    const listen:NonNullable<typeof chatStream>['listen'] = chatStream?.listen ?? ((path,data,lost,requestPath)=>
      watch(transport,path,data,lost,{backgroundGraceMs:compact ? mobileBackgroundGraceMs : 0,requestPath}))
    return listen(channel+'/stream', data => {
      const frame=JSON.parse(data) as Frame
      switch (frame.type) {
        case 'snapshot':
          if (frame.retained?.length) {
            const reused=frame.retained.flatMap(seq=>advertised.get(seq)??[])
            frame.messages=[...reused,...frame.messages].sort((a,b)=>a.seq-b.seq)
          }
          liveTurn = frame.running === true
          hasOutputLimit = frame.messages.at(-1)?.outputLimited === true
          if (frame.messages.length || !frame.running) historyLoaded.current=true
          const floor=frame.messages.length?Math.min(...frame.messages.map(m=>m.seq)):undefined
          if (floor!==undefined) {
            hiddenHistory.current=hiddenHistory.current.filter(m=>m.seq<floor)
            gaps.current=gaps.current.filter(gap=>gap.after+1<floor)
            for (const gap of gaps.current) gap.before=Math.min(gap.before,floor)
            while (diskPages.current.length && diskPages.current.at(-1)!.last>=floor) {
              const page=diskPages.current.pop()!
              if (page.first<floor) {
                const records=readHistoryPage(userId,cacheChannel,page) as Message[]|undefined
                if (records) hiddenHistory.current.unshift(...records.filter(row=>row.seq<floor))
                else {
                  diskPages.current=[]
                  historyCursor.current=floor
                  setEarlier({loading:false,available:true})
                }
              }
            }
          }
          const previousTail=currentMessages.current.at(-1)?.seq
          const detached=floor!==undefined && previousTail!==undefined && floor>previousTail+1
          if (detached) {
            hiddenHistory.current.push(...currentMessages.current)
            gaps.current.push({after:previousTail,before:floor})
            historyEpoch.current++
            fetchingPage.current=false
            setEarlier(previous=>({...previous,loading:false}))
          }
          if (!frame.messages.length && !frame.running) {
            historyEpoch.current++
            fetchingPage.current=false
            gaps.current=[]
            hiddenHistory.current=[]
            diskPages.current=[]
            historyCursor.current=undefined
            setEarlier({loading:false,available:undefined})
          }
          // 保留已加载/已缓存的更早消息，只让快照接管其覆盖范围内的尾部。
          setMessages(previous => {
            if (detached) return frame.messages
            if (!frame.messages.length) return frame.running ? previous : frame.messages
            const floor=frame.messages.reduce((min,item)=>Math.min(min,item.seq),Infinity)
            return [...previous.filter(item=>item.seq<floor),...frame.messages]
          })
          setDraft(frame.draft)
          setLiveThinking(frame.thinking===true)
          setDraftReasoning('')
          setRunning(frame.running === true)
          setTurnError(frame.running || (hasOutputLimit && frame.result==='max-tokens') ? '' : turnNotice(frame.result))
          setStreamAttempt(0)
          setConnected(true)
          setSnapshot(true)
          break
        case 'question': setQuestion(frame.pending); setWaitingMessage(''); break
        case 'owner-action': setQuestion(null); setWaitingMessage('等待设备所有者处理'); break
        case 'desktop-action': setQuestion(null); setWaitingMessage('请在 DSH 桌面端处理此请求'); break
        case 'message':
          if (frame.message.outputLimited) hasOutputLimit=true
          setMessages(previous => {
            const next = previous.length && previous[previous.length-1].seq>=frame.message.seq
              ? [...previous.filter(item=>item.seq!==frame.message.seq),frame.message].sort((a,b)=>a.seq-b.seq)
              : [...previous,frame.message]
            return historyLoaded.current ? next : next.slice(-40)
          })
          if (frame.message.role === 'assistant') { setDraft(''); setDraftReasoning('') }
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
          if (frame.reset || frame.thinking || frame.text) setLiveThinking(frame.thinking===true)
          setDraft(previous => frame.reset ? '' : (previous + (frame.text ?? '')).slice(0,48000))
          // 推理增量与正文增量同样的追加语义；reset 一并清空。
          setDraftReasoning(previous => frame.reset ? '' : (previous + (frame.reasoning ?? '')).slice(0,48000))
          break
        case 'activity':
          hasOutputLimit = false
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
          if (!frame.replay && liveTurn && frame.result === 'completed') playPetCompletion()
          liveTurn = false
          setDraft('')
          setDraftReasoning('')
          setLiveThinking(false)
          setRunning(false)
          setTurnError(hasOutputLimit && frame.result==='max-tokens' ? '' : turnNotice(frame.result))
          break
        case 'queue':
          setQueue(frame.items)
          // 正在编辑的条目若已被处理/移除或服务端文本有变，收起行内编辑。
          setQueueEditing(previous=>{
            if (!previous) return previous
            const item=frame.items.find(entry=>entry.id===previous.id)
            return item && item.text===previous.text ? previous : undefined
          })
          break
        case 'commands':
          setCommands(frame.items)
          break
      }
    },attempt=>{setConnected(false);setCommands([]);setStreamAttempt(attempt)},requestPath,notificationTarget.current)
  }, [channel, online, transport, streamRevision, chatStream, compact])

  useEffect(()=>{
    if (!connected || !modelPicker) {
      setModelLoading(false)
      setModelSheetOpen(false)
      setModels(undefined)
      setCatalogueError('')
      return
    }
    let active=true
    const revision=modelRevision.current
    const permissionAtStart=permissionRevision.current
    setModelLoading(true)
    setCatalogueError('')
    void api<ModelCatalogue>(channel+'/model').then(data=>{
      if (!active) return
      setModels(data)
      if (revision===modelRevision.current) setModelCurrent(data.current)
      if (permissionAtStart===permissionRevision.current && data.permissions?.current) setPermissionCurrent(data.permissions.current)
    }).catch(error=>{
      if (active && !(error instanceof BackendPausedError)) {
        const status=httpStatus(error)
        if (status && status<500 && status!==429) setModels(undefined)
        setCatalogueError(error instanceof Error?error.message:'无法读取 DSH 模型')
      }
    }).finally(()=>{if(active) setModelLoading(false)})
    return ()=>{active=false}
  },[api,channel,connected,modelPicker,modelRefresh,canChangePermissions])

  const {current,model:modelInfo,name:modelName,label:modelLabel,effortName,stale,warning}=describeModel(models,modelCurrent)
  useEffect(()=>{
    if (connected && modelPicker && stale && !modelLoading && !modelSaving) setModelRefresh(value=>value+1)
  },[connected,modelPicker,stale,modelLoading,modelSaving])
  const permission=permissionCurrent??models?.permissions?.current
  const permissionOptions=models?.permissions?.options??[]
  const permissionEditable=canChangePermissions!==false && permissionOptions.some(option=>option.id!==permission)
  const permissionName=permission && (permissionLabels[permission]??permissionOptions.find(option=>option.id===permission)?.name??permission)
  const permissionItems:NonNullable<MenuProps['items']>=permissionOptions.map(option=>({
    key:option.id,label:permissionLabels[option.id]??option.name,
    icon:option.id===permission ? <CheckOutlined/> : undefined,
  }))
  const settingsDisabled=!connected || !online || running || pending || modelSaving

  async function saveTeamwork(enabled:boolean) {
    if (settingsDisabled || modelLoading || typeof models?.teamwork!=='boolean') return
    setModelSaving(true)
    setModelError('')
    try {
      const result=await api<{enabled:boolean}>(channel+'/teamwork','PUT',{enabled})
      setModels(previous=>previous && {...previous,teamwork:result.enabled})
    } catch(error) {setModelError(error instanceof Error?error.message:'无法更新团队协作')}
    finally {setModelSaving(false);setModelRefresh(value=>value+1)}
  }

  async function saveModel(selection:ModelSelection) {
    if (settingsDisabled || modelLoading || !models) return
    setModelSaving(true)
    setModelError('')
    const revision=++modelRevision.current
    try {
      const updated=await api<ModelSelection>(channel+'/model','PUT',selection)
      if (revision===modelRevision.current) setModelCurrent(updated)
    } catch (error) {
      setModelError(error instanceof Error?error.message:'模型切换失败')
      setModelRefresh(value=>value+1)
    } finally {setModelSaving(false)}
  }

  async function savePermission(preset:string,confirmed=false) {
    if (settingsDisabled || !permissionEditable || preset===permission || !permissionOptions.some(option=>option.id===preset)) return
    if (preset==='danger-full-access' && !confirmed) {setConfirmFullAccess(true);return}
    setModelSaving(true)
    setNotice('')
    const revision=++permissionRevision.current
    try {
      const updated=await api<{current:string}>(channel+'/permission','PUT',{preset,confirmed})
      if (revision===permissionRevision.current) setPermissionCurrent(updated.current)
    } catch (error) {
      setNotice(error instanceof Error?error.message:'权限切换失败')
    } finally {setModelSaving(false)}
  }

  async function send(value: string, mode?: 'steer' | 'queue') {
    if (!writable || busy.current || modelSaving || !connected || !online || (!value.trim() && !attachments.hasFiles)) return
    const message = value.trim()
    const version=drafts?.get(channel)?.version??0
    let sent:ChatReceipt|undefined
    // 斜杠命令：整行以 '/' 开头且首 token 命中命令目录 → 走 command 端点，不再投递 messages。
    const slashLine=slashCommandTarget(message,slashCommands?commands:[])
    if (slashLine && attachments.hasFiles) {
      setNotice('DSH 指令不支持附件，请先移除附件或单独发送。')
      return
    }
    if (slashLine) return sendCommand(slashLine)
    busy.current = true
    setPending(true)
    setNotice('')
    setTurnError('')
    try {
      let files
      try {
        files = await attachments.encode(api,channel)
      } catch (error) {
        setNotice(error instanceof Error ? error.message : '附件读取失败')
        return
      }
      // 生成中发送即排队（next-turn）：当前回复完成后自动执行；立即引导由队列条的引导按钮触发。
      const resolved = mode ?? 'queue'
      const key=sha256(JSON.stringify([message,files]))
      const previous=receipts.current.find(receipt=>receipt.key===key && receipt.mode===resolved)
      sent={id:previous?.id??chatRequestId(),key,mode:resolved,version,label:message.slice(0,50)||files?.[0]?.name||'附件'}
      recordReceipt(sent,'sending')
      const result=await api<{status:string}>(channel+'/messages','POST',{id:sent.id,text:message,mode:resolved,files})
      finishReceipt(sent,result.status)
    } catch (error) {
      if (sent) {
        const rejected=error instanceof Error && 'status' in error && [400,403,404,409,413,429].includes(Number(error.status))
        finishReceipt(sent,rejected?'rejected':'unknown')
        if(rejected) setNotice(error.message)
      } else setNotice(error instanceof Error?error.message:'无法准备消息')
    } finally {
      busy.current = false
      setPending(false)
    }
  }

  async function checkReceipt(sent:ChatReceipt) {
    if (checking.current.has(sent.id)) return
    checking.current.add(sent.id)
    try {
      const receipt=await api<{status:string}>(channel+'/messages/'+sent.id)
      finishReceipt(sent,receipt.status)
    } catch { /* Keep the pending receipt available for a manual check. */ }
    finally {checking.current.delete(sent.id)}
  }
  const unresolvedIds=JSON.stringify(deliveryRows.filter(row=>['pending','unknown'].includes(row.status)).map(row=>row.id))
  useEffect(()=>{
    const ids=new Set<string>(JSON.parse(unresolvedIds))
    if (!connected || !online || !ids.size) return
    function reconcile() {
      for (const receipt of receipts.current) if (ids.has(receipt.id)) void checkReceipt(receipt)
    }
    reconcile()
    const timers=[2000,8000,16000].map(delay=>setTimeout(reconcile,delay))
    return ()=>timers.forEach(clearTimeout)
  },[connected,online,channel,unresolvedIds])

  // 斜杠命令执行：matched 且成功 → 清草稿并提示；未命中 → 提示未知命令并保留草稿；失败 → 显示原因并保留草稿。
  async function sendCommand(line: string) {
    if (busy.current || modelSaving || !connected || !online) return
    busy.current = true
    setPending(true)
    setNotice('')
    setTurnError('')
    try {
      const result = await api<{matched:boolean;kind?:'success'|'error';text?:string}>(channel+'/command','POST',{line})
      if (result.matched && result.kind!=='error') {
        edit('')
        if (result.text) setNotice(result.text)
      } else if (result.matched===false) setNotice('未知命令: '+line)
      else setNotice(result.text || '命令执行失败，请在 DSH 会话中查看详情。')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '命令请求失败，请稍后重试')
    } finally {
      busy.current = false
      setPending(false)
    }
  }

  // 队列条编辑/移除：PUT {channel}/queue {itemId,action}；失败提示沿用 setNotice。
  async function updateQueued(itemId: string, action: 'edit'|'remove', text?: string) {
    if (!queueEdit || busy.current || !connected || !online) return
    busy.current = true
    setQueueBusyId(itemId)
    setNotice('')
    try {
      const result = await api<{status:string}>(channel+'/queue','PUT',{itemId,action,...(action==='edit'?{text}:{})})
      if (result.status==='rejected') setNotice(action==='edit'?'DSH 拒绝了编辑请求，该消息可能已被处理。':'DSH 拒绝了移除请求，该消息可能已被处理。')
      else if (result.status!=='accepted') setNotice('队列更新待确认，请观察会话状态。')
      else {
        if (action==='edit') setQueueEditing(undefined)
        // 移除成功先做乐观更新，等待 queue 帧对齐。
        else setQueue(previous=>previous.filter(item=>item.id!==itemId))
      }
    } catch (error) { setNotice(error instanceof Error ? error.message : '队列更新失败') }
    finally { busy.current=false; setQueueBusyId(undefined) }
  }

  const continueTurn=useRef<(seq:number)=>void>(()=>{})
  // 分叉回调走 ref，避免父组件每次渲染的新函数让 items useMemo 失效。
  const forkRef=useRef(onFork)
  forkRef.current=onFork
  const forkEnabled=Boolean(onFork)
  continueTurn.current=async seq=>{
    if (!writable || !connected || !online || running || question || waitingMessage || continued===seq || busy.current) return
    busy.current=true
    setPending(true)
    setNotice('')
    const key=channel+'/continue/'+seq
    const previous=drafts?.get(key)?.attempt
    const id=previous?.id??chatRequestId()
    saveDraft(drafts,key,{attempt:{id,key,mode:'queue'}})
    try {
      const result=await api<{status:string}>(channel+'/messages','POST',{id,text:'继续',mode:'queue'})
      if (result.status==='accepted') {
        setContinued(seq)
        onAccepted?.()
      } else if (result.status==='rejected') {
        drafts?.delete(key)
        setNotice('DSH 拒绝接收继续请求，请检查原会话状态。')
      } else setNotice('继续请求待确认，再点一次将沿用同一请求编号。')
    } catch {
      setNotice('无法确认继续请求，再点一次将沿用同一请求编号。')
    } finally {
      busy.current=false
      setPending(false)
    }
  }

  // 队列引导：把仍排队（next-turn）的消息立即转为当前回合的引导输入（DSH updateQueue steer）。
  const [steeringId,setSteeringId]=useState<string>()
  async function steerQueued(itemId: string) {
    if (!queueDock || !steer || busy.current || !connected || !online || !running || steeringId) return
    busy.current=true
    setSteeringId(itemId)
    setNotice('')
    try {
      const result=await api<{status:string}>(channel+'/queue','PUT',{itemId})
      if (result.status==='rejected') setNotice('DSH 拒绝了引导请求，该消息可能已被处理。')
      else if (result.status!=='accepted') setNotice('引导请求待确认，请观察会话状态。')
    } catch (error) { setNotice(error instanceof Error ? error.message : '引导请求失败') }
    finally { busy.current=false; setSteeringId(undefined) }
  }
  // 队列条只展示仍在排队（next-turn）的消息；steering/context 已进入当前回合的输入流。
  const queuedRows=queue.filter(item=>item.placement==='queued')

  // 终止当前回合：处理中发送按钮切换为终止；排队消息保留，取消后按 FIFO 继续。
  const [stoppingRun,setStoppingRun]=useState(false)
  async function stopTurn() {
    if (!stop || !running || !connected || !online || busy.current || stoppingRun) return
    busy.current=true
    setStoppingRun(true)
    setNotice('')
    try {
      const result=await api<{status:string}>(channel+'/cancel','POST')
      if (result.status==='rejected') setNotice('DSH 未接受终止请求，当前回合可能刚刚结束。')
      else if (result.status!=='accepted') setNotice('终止请求待确认，请观察会话状态。')
    } catch (error) { setNotice(error instanceof Error ? error.message : '终止请求失败') }
    finally { busy.current=false; setStoppingRun(false) }
  }
  const showStop=stop && running && connected && online && !question && !waitingMessage

  const rows=useMemo(()=>toTraceRows(trace,messages),[trace,messages])
  const repeated=useMemo(()=>toolDiagnostics(rows).latest,[rows])
  // A text delta changes only the live round. Keep past messages, actions,
  // citations and file cards stable until the transcript or trace changes.
  const transcript=useMemo(()=>{
    let renderLive:((text:string,reasoning:string,reported:boolean)=>ChatMessage|undefined)|undefined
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
    const nextUsers=new Map<number,number>()
    let previousUser=-1
    for(const {position} of history.sort((a,b)=>a.position-b.position)){
      nextUsers.set(previousUser,position)
      previousUser=position
    }
    const lastEvent=messages.reduce((seq,message)=>Math.max(seq,message.seq),-1)
    for (const round of groupDshRounds(messages,trace,running)) {
      const active=round.active && connected && !question && !waitingMessage
      const nextUser=nextUsers.get(round.after)??Infinity
      const roundRows=rows.filter(row=>row.turn===round.turn && row.seq>round.after && row.seq<nextUser)
      const items=dshProgress(round.replies,roundRows,active)
      const waiting=round.active && Boolean(question || waitingMessage)
      const files=round.replies.flatMap(reply=>filesFor(reply).filter((file,i)=>reply.files?.[i]?.file===undefined && !file.previewPath))
      const deliverables=round.replies.flatMap(reply=>(reply.files??[]).flatMap(file=>{
        const legacy=file.file===undefined
        if (legacy && (file.image===undefined || !chatImages)) return []
        const id=(legacy?'images/':'files/')+reply.seq+'/'+(file.file??file.image)
        return [{id,name:file.name,bytes:file.bytes,image:file.image!==undefined,previewOnly:legacy}]
      }))
      const reasoning=round.replies.map(reply=>reply.reasoning).filter(Boolean).join('\n\n')
      const usage=formatUsage(sumUsage(round.replies.map(reply=>reply.usage)),compact)
      // 已完成回合的「从此处分支」操作：POST {channel}/fork {atSeq}，由 ScopedChat 刷新目录并打开新会话。
      const fork=forkEnabled && !round.active && (round.answer || round.outputLimited) && connected && online ? {
        key:'fork',label:compact?undefined:'从此处分支',icon:<NodeIndexOutlined/>,
        onItemClick:()=>{ const atSeq=round.answer?.seq ?? round.position
          void forkRef.current?.(atSeq).then(error=>{ if (error) setNotice(error) }) },
      } : undefined
      function render(liveText:string,delta:string,reported:boolean):ChatMessage|undefined {
        const thinking=dshThinking(active,reported,liveText,delta)
        const text=[round.text,liveText].filter(Boolean).join('\n\n')
        const reasoningText=[reasoning,delta].filter(Boolean).join('\n\n')
        const progress=(items.length>0 || thinking || waiting || (compact && round.active)) &&
          <DshTurnProgress items={items} thinking={thinking} waiting={waiting} compact={compact} running={active || waiting}
            paused={round.active && !connected && !waiting}
            start={roundRows.find(row=>row.type==='turn/start')?.time??events.get(round.after)?.time}
            end={round.active?undefined:roundRows.find(row=>row.type==='turn/end')?.time??roundRows.at(-1)?.time}/>
        const canContinue=round.outputLimited && round.position===lastEvent && writable && !running && !question && !waitingMessage && continued!==round.position
        const outputNotice=round.outputLimited && <div className="dsh-output-limit">
          <span><strong>已达到输出 token 上限</strong>{text && <small>已保留本轮输出</small>}</span>
          {canContinue && <Button size="small" disabled={!connected || !online || pending}
            onClick={()=>continueTurn.current(round.position)}>继续生成</Button>}
        </div>
        if (!text && !progress && !files.length && !deliverables.length && !round.active && !outputNotice && !reasoningText && !usage) return
        return {
          id:'dsh-'+round.id,role:'assistant',text,progress:round.active?progress:undefined,
          reasoning:reasoningText ? <DshReasoning text={reasoningText} streaming={thinking && Boolean(delta)} compact={compact}/> : undefined,
          afterBody:<>{outputNotice}{!round.active && progress}{usage && <div className="dsh-usage" aria-label="本轮 Token 用量">{usage}</div>}</>,
          actions:fork?[fork]:undefined,
          timestamp:round.answer && timestamp(round.answer.seq),
          status:active ? liveText ? 'streaming' : 'loading' : undefined,
          files,
          delivery:deliverables.length ? {path:channel,files:deliverables} : undefined,
        }
      }
      if(round.active)renderLive=render
      else {
        const message=render('','',false)
        if(message)history.push({position:round.position,message})
      }
    }
    return {history:history.sort((a,b)=>a.position-b.position).map(({message})=>message),renderLive}
  },[messages,rows,trace,running,connected,question,waitingMessage,chatImages,channel,writable,continued,online,pending,compact,forkEnabled])
  const items=useMemo(()=>{
    const live=transcript.renderLive?.(draft,draftReasoning,liveThinking)
    return live ? [...transcript.history,live] : transcript.history
  },[transcript,draft,draftReasoning,liveThinking])
  const recovering=useServiceRecovering()
  const streamRecovering=online && streamAttempt!==0
  const showConnection=!recovering && !streamRecovering
  const connectedToSession = connected && online
  const activeRun = running && connectedToSession && !question && !waitingMessage
  const connectionLabel = connectedToSession ? '已连接' : !online ? '设备离线' : '正在连接'
  function refreshChoices(open:boolean) {
    if (open && !modelLoading && !modelSaving) {
      setModelError('')
      setModelRefresh(value=>value+1)
    }
  }
  function openModelPicker() { setModelSheetOpen(true); refreshChoices(true) }
  const modelWarning=!modelSheetOpen && (modelError || catalogueError || (!modelLoading && warning))
  const modelPanel=<DshModelPicker catalogue={models} selection={modelCurrent} loading={modelLoading || stale}
    disabled={settingsDisabled} error={modelError || catalogueError} onRefresh={()=>refreshChoices(true)}
    onSelect={saveModel} onTeamwork={saveTeamwork}/>
  const inModelSheet=compact && modelPicker
  const permissionControl=permissionEditable ? <Dropdown trigger={['click']} placement={inModelSheet?'bottomRight':'topLeft'} disabled={settingsDisabled}
    menu={{items:permissionItems,selectable:true,selectedKeys:permission?[permission]:[],onClick:({key})=>void savePermission(key)}}
    open={permissionMenu} onOpenChange={open=>{setPermissionMenu(open);refreshChoices(open)}}>
    <Button size={inModelSheet?'middle':'small'} type={inModelSheet?'default':'text'} className={inModelSheet?undefined:'dsh-permission-trigger'}
      aria-label={'DSH 权限，当前：'+(permissionName??'未读取')} aria-haspopup="menu"
      icon={compact ? <SafetyOutlined/> : undefined} disabled={settingsDisabled}>
      <span>{permissionName??'DSH 权限'}</span>{(!compact || inModelSheet) && <DownOutlined/>}
    </Button>
  </Dropdown> : permissionName && <Tooltip title="当前会话权限。设备所有者可在 DSH 的「Chat / Team 授权」中授权成员切换。">
    <Tag aria-label="当前 DSH 权限">{permissionName}</Tag>
  </Tooltip>
  const imageWarning=attachments.hasImages && modelInfo?.supportsImage===false
  const modelButton = <Button size="small" type="text" className="dsh-model-menu-trigger"
    aria-label={inModelSheet && permissionName?'模型与思考等级，当前权限：'+permissionName:'模型与思考等级'} title={modelLabel}
    aria-haspopup="dialog" aria-expanded={modelSheetOpen}
    onClick={compact ? openModelPicker : undefined}
    loading={modelSaving} aria-busy={modelLoading || modelSaving} disabled={settingsDisabled}>
    {inModelSheet && permission==='danger-full-access' && <SafetyOutlined aria-label="完全权限" style={{color:'var(--ant-color-warning)'}}/>}
    <span>{modelName??(modelLoading?'读取模型中…':'请选择模型')}</span>
    {effortName && (!compact || current?.reasoningEffort) && <Typography.Text type="secondary">{effortName}</Typography.Text>}
    <DownOutlined/>
  </Button>
  const unstarted=compact && !items.length && !activeRun && !trace.length && !stats?.turns && !stats?.steps && !stats?.totalTokens
  const telemetry=(stats || compact) && <DshSessionTelemetry stats={stats ?? {}} online={connectedToSession} compact={compact} iconOnly={unstarted}/>
  const traceButton = !unstarted && (stats || trace.length>0) && <Button size="small" type="text" className="dsh-trace-trigger" icon={<NodeIndexOutlined/>}
    onClick={()=>setTraceOpen(true)} aria-label="执行轨迹">{compact ? '轨迹' : '执行轨迹'}</Button>
  return <><ChatPanel messages={items} assistantName="DSH" assistantAvatarSize={compact ? 26 : undefined} conversations={conversations}
    loadEarlier={items.length ? {loading:earlier.loading,available:gaps.current.length>0 || diskPages.current.length>0 || hiddenHistory.current.length>0 || earlier.available,onLoad:()=>void loadEarlier()} : undefined}
    petState={turnError ? 'error' : confirmFullAccess ? 'notification' : !online ? 'sleeping' : draft ? 'working' : running || pending ? 'thinking' : 'idle'}
    mobileThreadOpen={mobileThreadOpen} onMobileBack={onMobileBack}
    composerFooter={!unstarted && telemetry}
    header={<ChatHeading title={title || '原 DSH 会话'}
      subtitle={(compact || activeRun) && <>
        {compact && showConnection && <span className="dsh-connection" data-connected={connectedToSession}>{connectionLabel}</span>}
        {activeRun && <span className="vacp-chat-activity" role="status">生成中</span>}
        {compact && groupName && <span className="dsh-group-name">{groupName}</span>}
      </>} actions={<>
      {streamRecovering && <ChatReconnect attempt={streamAttempt} onRetry={()=>retryStream(n=>n+1)}/>}
      {!compact && showConnection && <Tag color={connectedToSession ? 'green' : 'orange'}>{connectionLabel}</Tag>}
      {!writable && <Tag>只读</Tag>}
      {onRename && <Button size="small" type="text" icon={<EditOutlined/>} aria-label="重命名会话" title="重命名会话"
        disabled={!connectedToSession} onClick={()=>{setRenameError('');setRename(editableTitle)}}>{compact?null:'重命名'}</Button>}
      {onArchive && <Button size="small" type="text" icon={<InboxOutlined/>} aria-label="归档会话" title="归档会话"
        disabled={!connectedToSession} onClick={onArchive}/>}
      {unstarted ? telemetry : traceButton}
    </>}/>}
    empty={snapshot && connectedToSession && !question && !waitingMessage
      ? writable ? <ChatStarters title="开始这段对话" onChoose={draftEmpty && !pending && !modelSaving ? value=>{
        edit(value)
        draftInput.current?.focus({cursor:'end'})
      } : undefined}/>
      : <Typography.Text type="secondary">暂无会话消息</Typography.Text>
      : online && !recovering && !streamRecovering && <Typography.Text type="secondary">正在等待会话记录…</Typography.Text>}
    status={(attachments.progress || repeated || question || waitingMessage || visibleReceipts.length>0 || notice || turnError || modelWarning) && <Flex vertical gap={8}>
      {attachments.progress && <span role="status">{attachments.progress}</span>}
      {repeated && <Alert type="warning" showIcon title={repeated.name+' 连续失败 '+repeated.streak+' 次'}
        description={repeated.error} action={<Flex wrap gap={4}>
          <Button size="small" onClick={()=>setTraceOpen(true)}>查看诊断</Button>
          {showStop && writable && <Button size="small" danger loading={stoppingRun} onClick={()=>void stopTurn()}>停止本轮</Button>}
        </Flex>}/>}
      {waitingMessage && <Alert type="info" title={waitingMessage} description={deviceLabel || undefined} showIcon/>}
      {question && (writable ? <DshQuestionCard key={question.id} card={question} connected={connectedToSession}
        submit={answers=>api(channel+'/question','PUT',{id:question.id,answers})}/>
        : <Alert type="info" title="等待有操作权限的成员处理请求" showIcon/>)}
      {modelWarning && <Alert type="warning" title={modelWarning} showIcon action={modelPicker &&
        <Button size="small" disabled={settingsDisabled} onClick={openModelPicker}>选择模型</Button>}/>}
      {visibleReceipts.map(row=><div className="vacp-delivery-row" role="status" key={row.id}>
        <span title={row.label}>{row.label}</span>
        <strong>{row.status==='rejected'?'已拒绝':'待确认'}</strong>
        {['pending','unknown'].includes(row.status) && <Button size="small" onClick={()=>void checkReceipt(row)}>核对回执</Button>}
        {row.status==='rejected' && connectedToSession && drafts?.get(channel)?.version===row.version &&
          <Button size="small" disabled={pending || modelSaving || !writable} onClick={()=>void send(drafts?.get(channel)?.text??'',row.mode)}>重新发送</Button>}
        {row.status==='rejected' && <Button type="text" size="small" onClick={()=>setDeliveryRows(rows=>rows.filter(item=>item.id!==row.id))}>收起</Button>}
      </div>)}
      {notice && <Alert type="warning" title={notice} showIcon />}
      {turnError && <Alert type="warning" title={turnError} showIcon />}
    </Flex>}
    composerNode={!writable || question || waitingMessage ? undefined : <>
      {queueDock && queuedRows.length>0 && <div className="dsh-queue-dock" role="list" aria-label="排队消息，当前回复完成后执行">
        {queuedRows.map(item=> queueEditing?.id===item.id ? (
          <div key={item.id} className="dsh-queue-row dsh-queue-editing" role="listitem">
            <Input size="small" aria-label="编辑排队消息" maxLength={32000} value={queueEditing.text}
              onChange={event=>setQueueEditing({id:item.id,text:event.target.value})}
              onPressEnter={()=>{ if (queueEditing.text.trim()) void updateQueued(item.id,'edit',queueEditing.text) }}/>
            <Tooltip title="保存编辑">
              <Button size="small" type="text" className="dsh-queue-steer" icon={<CheckOutlined/>} aria-label="保存编辑"
                loading={queueBusyId===item.id} disabled={!queueEditing.text.trim()}
                onClick={()=>void updateQueued(item.id,'edit',queueEditing.text)}/>
            </Tooltip>
            <Button size="small" type="text" aria-label="取消编辑" disabled={queueBusyId===item.id}
              onClick={()=>setQueueEditing(undefined)}>取消</Button>
          </div>
        ) : (
          <div key={item.id} className="dsh-queue-row" role="listitem">
            <span className="dsh-queue-text" title={item.text}>{item.text}</span>
            {queueEdit && <>
              <Tooltip title="编辑排队消息">
                <Button size="small" type="text" className="dsh-queue-steer" icon={<EditOutlined/>}
                  aria-label="编辑排队消息" disabled={queueBusyId!==undefined}
                  onClick={()=>setQueueEditing({id:item.id,text:item.text})}/>
              </Tooltip>
              <Tooltip title="移除">
                <Button size="small" type="text" className="dsh-queue-steer" icon={<DeleteOutlined/>}
                  aria-label="移除排队消息" loading={queueBusyId===item.id}
                  disabled={queueBusyId!==undefined && queueBusyId!==item.id}
                  onClick={()=>void updateQueued(item.id,'remove')}/>
              </Tooltip>
            </>}
            <Tooltip title={running ? '立即作为引导输入当前生成，不再等待本轮结束' : '当前回复完成后自动执行'}>
              <Button size="small" type="text" className="dsh-queue-steer" icon={<ThunderboltOutlined/>}
                aria-label="引导发送" loading={steeringId===item.id}
                disabled={!running || !steer || steeringId!==undefined}
                onClick={()=>void steerQueued(item.id)}/>
            </Tooltip>
          </div>
        ))}
      </div>}
      <DshDraftComposer ref={draftInput} drafts={drafts} channel={channel} commands={slashCommands?commands:undefined}
      openModel={modelPicker && !settingsDisabled ? openModelPicker : undefined}
      onEmptyChange={setDraftEmpty} onSubmit={value => void send(value)} compact={compact}
      disabled={!connected || !online || modelSaving} submitting={pending}
      stopping={showStop} onStop={()=>void stopTurn()}
      placeholder={running ? '生成中，发送后排队，当前回复完成后执行…' : compact ? '输入消息…' : '给原会话发消息'}
      submitLabel={running ? '排队发送' : undefined} maxLength={32000}
      attachmentNotice={fileRelay?.enabled===false?'附件中转已停用':undefined}
      context={compact && imageWarning && <Tag color="warning">当前模型仅支持文本，请切换视觉模型</Tag>}
      tools={<>
        {!inModelSheet && permissionControl}
        {!compact && imageWarning && <Tag color="warning">当前模型仅支持文本，请切换视觉模型</Tag>}
        {!compact && fileRelay?.enabled===false && <Tag>附件中转已停用</Tag>}
      </>}
      endTools={modelPicker && (compact ? modelButton : <Popover trigger="click" placement="topRight" destroyOnHidden
        content={<div role="dialog" aria-label="模型与协作">{modelPanel}</div>}
        open={modelSheetOpen} onOpenChange={open=>{setModelSheetOpen(open);refreshChoices(open)}}>{modelButton}</Popover>)}
      attachments={attachments.props} /></>}/>
    {inModelSheet && <MobileSheet title={permissionControl?'模型、权限与协作':'模型与协作'} open={modelSheetOpen}
      onClose={()=>setModelSheetOpen(false)}>
      {permissionControl && <div className="mw-model-permissions"><strong>会话权限</strong>{permissionControl}</div>}
      {modelPanel}
    </MobileSheet>}
    <Drawer title="执行轨迹" open={traceOpen} onClose={()=>setTraceOpen(false)} size="min(860px, 100vw)"
      extra={<Typography.Text type="secondary">最近 {trace.length} 项</Typography.Text>}>
      {traceOpen && <DshTrajectory trace={trace} messages={messages} toolsFirst={!!repeated}
        changesPath={sessionChanges?channel+'/changes':undefined} api={api}/>}
    </Drawer>
    <Modal open={confirmFullAccess} title="确认启用完全权限？"
      okText="启用完全权限" cancelText="取消" okButtonProps={{danger:true,disabled:settingsDisabled || !permissionEditable}}
      onCancel={()=>setConfirmFullAccess(false)} onOk={()=>{setConfirmFullAccess(false);void savePermission('danger-full-access',true)}}>
      完全权限允许本会话访问工作区之外的文件，并执行无需审批的操作。
    </Modal>
    <Modal open={rename!==undefined} title="重命名会话" okText="保存" cancelText="取消"
      confirmLoading={renaming} okButtonProps={{disabled:!rename?.trim() || rename.trim()===editableTitle || !onRename || !online}}
      onOk={saveTitle} onCancel={()=>{if(!renaming)setRename(undefined)}} destroyOnHidden>
      <Flex vertical gap={8}>
        <Input aria-label="会话名称" placeholder="输入会话名称" autoFocus value={rename??''} maxLength={80} disabled={renaming}
          onChange={event=>setRename(event.target.value)} onPressEnter={()=>{if(rename?.trim()!==editableTitle) void saveTitle()}}/>
        {renameError && <Alert title={renameError} type="error" showIcon/>}
      </Flex>
    </Modal>
  </>
}
