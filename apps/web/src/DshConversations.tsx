import { DshQuestionCard, type DshQuestion } from './DshQuestionCard'
import {usePageVisible} from './usePageVisible'
import { playPetCompletion, useNativeBack } from '@vacp/mobile-ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Button, Card, Drawer, Dropdown, Flex, Menu, Modal, Select, Tag, Tooltip, Typography, type MenuProps } from 'antd'
import { CheckOutlined, DownOutlined, NodeIndexOutlined, PaperClipOutlined, PlusOutlined, SafetyOutlined } from '@ant-design/icons'
import type { ConversationsProps } from '@ant-design/x'
import { ChatPanel, useChatAttachments, type ChatMessage, type ChatFileLimits } from './components/chat'
import { DshSessionTelemetry, type SessionStats } from './DshSessionTelemetry'
import { DshTrajectory, type TraceEntry } from './DshTrajectory'
import { useWorkbench, watch, saveDraft, chatRequestId, useThreadBack } from './mobile/transport'
import './dsh-conversations.css'

type Session = { id: string; title: string; updatedAt?:number; scope:string; files:boolean; modelPicker:boolean; canChangePermissions?:boolean }
type Device = { id: string; name: string; hostName?: string; instanceId?: string }
type Catalogue = { available:boolean; syncedAt?:number; unavailableReason?:'unauthorized'|'offline'; createScope?:string; sessions:Session[] }
type DiscoveredDevice = Device & { groups:{id:string;name:string}[]; supportsGroups:boolean }
type Message = { seq: number; role: 'assistant' | 'user'; text: string; files?: { name: string; bytes: number }[] }
type ModelSelection = {provider:string;model:string;reasoningEffort?:string}
type Choice = {id:string;name:string}
type ModelCatalogue = {current:ModelSelection|null;fallback:ModelSelection|null;
  groups:{id:string;name:string;models:(Choice & {reasoning?:{efforts:Choice[];defaultEffort?:string}})[]}[];
  permissions?:{current:string;options:Choice[]}}
type Frame = { type: 'snapshot'; messages: Message[]; draft: string; running?: boolean; result?:string }
  | { type: 'message'; message: Message } | { type: 'draft'; text?: string; reset?: boolean }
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

export default function DshConversations({ api,initialDevice }: { api: Api; initialDevice?:string }) {
  const {compact,navigation}=useWorkbench()
  const [devices,setDevices] = useState<DiscoveredDevice[]>([])
  const [selectedDevice,setSelectedDevice] = useState<string|undefined>(initialDevice??navigation?.get('device'))
  const [selectedGroup,setSelectedGroup] = useState<string>(()=>navigation?.get('group/'+(initialDevice??navigation?.get('device')))??'')
  const [loading,setLoading] = useState(true)
  const [error,setError] = useState('')

  const pageVisible=usePageVisible()
  useEffect(() => {
    if (!pageVisible) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const discovered = await api<DiscoveredDevice[]>('dsh-conversations/devices')
        if (active) {
          setDevices(discovered); setError('')
          if (compact && discovered[0]) setSelectedDevice(previous=>previous??discovered[0].id)
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : '客户端列表加载失败')
      } finally {
        if (active) { setLoading(false); timer=setTimeout(load,10000) }
      }
    }
    void load()
    return () => { active=false; clearTimeout(timer) }
  },[api,compact,pageVisible])

  const device=devices.find(item=>item.id===selectedDevice)
  const group=device?.groups.find(item=>item.id===selectedGroup)
  const firstGroup=device?.groups[0]?.id
  useEffect(()=>{if(compact && !selectedGroup && firstGroup)setSelectedGroup(firstGroup)},[compact,selectedGroup,firstGroup])
  useEffect(()=>{if(selectedDevice){navigation?.set('device',selectedDevice);if(selectedGroup)navigation?.set('group/'+selectedDevice,selectedGroup)}},[selectedDevice,selectedGroup,navigation])
  const welcome = device ? device.groups?.length
    ? {title:'选择 DSH 工作区',description:'选择此客户端已授权的工作区或「未分组」。'}
    : {title:'暂无可选工作区',description:device.supportsGroups
      ? '请在 DSH 的「VACP → Chat 授权」打开工作区共享开关。'
      : '请将客户端的 VACP 插件更新到支持 DSH 工作区的版本。'}
    : {title:'先选 Agent 客户端',description:'请启动 DSH 客户端，并确认已连接 VACP。'}
  return <Card title={compact ? <div className="mw-title"><h1>最近会话</h1></div> : "DSH 会话"} className="dsh-workbench">
    <Flex vertical gap={16} className="dsh-conversations">
      <Flex align="center" wrap="wrap" gap={8} className="dsh-scope-field">
        <Typography.Text strong>Agent 客户端</Typography.Text>
        <Select aria-label="Agent 客户端" className="dsh-client-select" value={device?.id} loading={loading}
          placeholder={selectedDevice&&!device?'所选客户端离线':'选择在线客户端'} notFoundContent="暂无在线客户端"
          options={devices.map(item=>({value:item.id,
            label:[item.name,item.hostName,(item.instanceId??item.id).slice(0,8)].filter(Boolean).join(' · ')}))}
          onChange={id=>{setSelectedDevice(id);setSelectedGroup(navigation?.get('group/'+id)??'')}} />
      </Flex>
      <Flex align="center" wrap="wrap" gap={8} className="dsh-scope-field">
        <Typography.Text strong>DSH 工作区</Typography.Text>
        <Select aria-label="DSH 工作区" className="dsh-client-select" value={group?.id} disabled={!device}
          placeholder={!device?'请先选择 Agent 客户端':selectedGroup&&!group?'所选工作区暂不可用':'选择 DSH 工作区或未分组'}
          options={device?.groups?.map(item=>({value:item.id,label:item.name}))??[]} onChange={setSelectedGroup} />
      </Flex>
      {error && <Alert type="error" title={error} showIcon />}
      {selectedDevice && selectedGroup ? <ScopedChat key={selectedDevice+'/'+selectedGroup} group={selectedGroup} groupName={group?.name} device={device} deviceId={selectedDevice} api={api} />
        : compact ? <div className="mw-empty"><strong>{loading?'正在查找在线客户端…':welcome.title}</strong><p>{!loading&&welcome.description}</p></div> : <ChatPanel messages={[]} conversations={{items:[]}} welcome={welcome} />}
    </Flex>
  </Card>
}

function ScopedChat({ group, groupName, device, deviceId, api }: { device?:Device; group: string; groupName?: string; deviceId: string; api: Api }) {
  const {compact,navigation}=useWorkbench()
  const listKey='list/'+deviceId+'/'+group
  const [catalogue,setCatalogue] = useState<Catalogue>()
  const [fileRelay, setFileRelay] = useState<ChatFileLimits>()
  const [error, setError] = useState('')
  const [selectedSession,setSelectedSession] = useState('')
  const [mobileThreadOpen,setMobileThreadOpen] = useState(false)
  const [visible,setVisible] = useState(Number(navigation?.get(listKey+'/count'))||5)
  const scrollPosition=useRef<number|null>(null)
  const back=useThreadBack(mobileThreadOpen,selectedSession,()=>setMobileThreadOpen(false))
  useEffect(()=>{if(!mobileThreadOpen && compact && scrollPosition.current!==null){const el=document.querySelector('.mw-page[data-active="true"]');if(el)el.scrollTop=scrollPosition.current;scrollPosition.current=null}},[mobileThreadOpen,compact])
  const [creating,setCreating] = useState(false)
  const [creationError,setCreationError] = useState('')
  const creation = useRef<string | null>(null)
  const catalogueEpoch = useRef(0)
  const [revision,setRevision] = useState(0)
  const [syncedAt,setSyncedAt] = useState<number>()

  const pageVisible=usePageVisible()
  useEffect(() => {
    if (!pageVisible) return
    let active = true
    let refresh: ReturnType<typeof setTimeout>
    async function load() {
      const epoch = catalogueEpoch.current
      try {
        const data = await api<Catalogue>('dsh-conversations/devices/'+encodeURIComponent(deviceId)+'/catalogue?group='+encodeURIComponent(group))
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
  }, [api, group, deviceId, revision, pageVisible])

  const session = catalogue?.sessions.find(item => item.id === selectedSession)
  const channel = session
    ? scopePath(session.scope) + '/' + encodeURIComponent(deviceId) + '/' + encodeURIComponent(session.id)
    : ''
  const conversations: ConversationsProps = {
    items: catalogue?.sessions.slice(0,visible).map(session => ({ key: session.id, label: session.title })) ?? [],
    activeKey: selectedSession || undefined,
    onActiveChange(key) {
      if (catalogue?.sessions.some(session => session.id === key)) {
        setSelectedSession(key)
        setMobileThreadOpen(true)
      }
    },
  }
  const conversationFooter = catalogue && catalogue.sessions.length>visible && <Button type="text" block
    onClick={()=>{setVisible(visible+5);navigation?.set(listKey+'/count',String(visible+5))}}>
    加载更多（5 条）
  </Button>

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
      : catalogue?.unavailableReason==='unauthorized' ? {title:'工作区未授权或已移除',description:'请在客户端检查 Chat 授权。'} : {title:error?'读取会话失败':'设备离线',description:'客户端重新连接后会恢复会话列表。'}
  const conversationActions = catalogue?.available && <Tooltip
    title={!catalogue.createScope ? '请在客户端「Chat 授权」中允许网页新建会话' : undefined}>
    <span><Button size="small" type="primary" icon={<PlusOutlined/>} disabled={!catalogue.createScope}
      loading={creating} onClick={()=>void create()}>新建会话</Button></span>
  </Tooltip>
  const syncInfo=<Flex align="center" wrap="wrap" gap={8} style={{marginBlockEnd:12}}>
    <Typography.Text type="secondary">{device?.hostName || device?.name || '所选设备'} · {(device?.instanceId || deviceId).slice(-4)} · {groupName || group} · {catalogue?.unavailableReason==='offline'?'设备离线 · ':''}{syncedAt ? '列表同步 '+new Date(syncedAt).toLocaleTimeString('zh-CN') : '尚未同步'}</Typography.Text>
    <Button size="small" onClick={()=>setRevision(value=>value+1)}>刷新会话</Button>
  </Flex>
  if (compact && (!mobileThreadOpen || !channel)) {
    const rows=catalogue?.sessions.slice(0,visible)??[]
    return <div className="mw-recents">
      <div className="mw-section"><h2>工作区会话</h2>{conversationActions}</div>
      {syncInfo}
      {(error||creationError)&&<Alert type="warning" title={error||creationError}/>}
      {rows.map((item,i)=><button type="button" key={item.id} className={i===0?'mw-lead':'mw-row'}
        onClick={()=>{scrollPosition.current=document.querySelector('.mw-page[data-active="true"]')?.scrollTop??0;setSelectedSession(item.id);setMobileThreadOpen(true)}}>
        {i===0&&<small>最近更新</small>}<strong>{item.title}</strong>
        {Boolean(item.updatedAt)&&<time>{new Date(item.updatedAt!).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})}</time>}
        {i===0&&<span>继续对话 →</span>}</button>)}
      {!rows.length&&<div className="mw-empty"><strong>{welcome.title}</strong><p>{welcome.description}</p></div>}
      {conversationFooter}
    </div>
  }
  return <>
      {!compact && syncInfo}
      {error && <Alert type="error" title={error} showIcon />}
      {creationError && <Alert type="warning" title={creationError} showIcon />}
      {channel ? <Conversation key={channel} channel={channel} online={Boolean(session && catalogue?.available)}
        deviceLabel={[device?.hostName || device?.name,device?.instanceId?.slice(0,8)].filter(Boolean).join(' · ')}
        modelPicker={session?.modelPicker===true} canChangePermissions={session?.canChangePermissions}
        fileRelay={session?.files === true ? fileRelay : undefined} title={session?.title} groupName={groupName} conversations={conversations}
        mobileThreadOpen={mobileThreadOpen} onMobileBack={back}
        conversationActions={conversationActions} conversationFooter={conversationFooter} api={api} />
        : <ChatPanel messages={[]} conversations={conversations} conversationActions={conversationActions}
          conversationFooter={conversationFooter} welcome={welcome} />}
  </>
}

function Conversation({ channel, online, api, fileRelay, title, groupName, deviceLabel, conversations, conversationActions, conversationFooter, modelPicker, canChangePermissions,
  mobileThreadOpen, onMobileBack }: {
  channel: string; online: boolean; api: Api; fileRelay?: ChatFileLimits; title?: string; groupName?: string; conversations: ConversationsProps;
  conversationActions?:ReactNode; conversationFooter?:ReactNode; modelPicker:boolean; canChangePermissions?:boolean
  mobileThreadOpen:boolean; onMobileBack:()=>void
  deviceLabel:string
}) {
  const {transport,drafts,compact}=useWorkbench()
  const attempt=useRef(drafts?.get(channel)?.attempt)
  const [messages, setMessages] = useState<Message[]>([])
  const [draft, setDraft] = useState('')
  const [question,setQuestion]=useState<DshQuestion|null>(null)
  const [waitingMessage,setWaitingMessage]=useState('')
  const [running, setRunning] = useState(false)
  const [text, setText] = useState(drafts?.get(channel)?.text??'')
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
    return watch(transport,channel+'/stream', data => {
      const frame=JSON.parse(data) as Frame
      switch (frame.type) {
        case 'snapshot':
          liveTurn = frame.running === true
          setMessages(frame.messages)
          setDraft(frame.draft)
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
        case 'draft':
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
          setRunning(false)
          setTurnError(turnNotice(frame.result))
          break
      }
    },attempt=>{setConnected(false);setStreamAttempt(attempt)})
  }, [channel, online, transport,streamRevision])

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
  const modelInfo=models?.groups.find(group=>group.id===current?.provider)?.models.find(model=>model.id===current?.model)
  const modelName=modelInfo?.name??current?.model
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
      <span>模型</span><span>{modelName??'请选择模型'}</span>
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
    if (busy.current || modelSaving || !connected || !online || (!value.trim() && !attachments.hasFiles)) return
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
      if (attempt.current?.key!==key) attempt.current={id:chatRequestId(),key}
      saveDraft(drafts,channel,{attempt:attempt.current})
      const body={id:attempt.current.id,text:message}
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

  const history = useMemo<ChatMessage[]>(() =>
    messages.map(({ seq, role, text, files }) => ({ id: seq, role, text,
      files: files?.map((file, i) => ({ key: seq + '-' + i, name: file.name, byte: file.bytes })),
    })), [messages])
  const items: ChatMessage[] = draft
    ? [...history, { id: 'live-reply', role: 'assistant', text: draft, status: question || waitingMessage ? undefined : 'streaming' }]
    : running && connected && !question && !waitingMessage
      ? [...history, { id: 'live-reply', role: 'assistant', text: '', status: 'loading' }]
      : history
  const connectedToSession = connected && online
  const connectionLabel = connectedToSession ? '已连接' : !online ? '设备离线' : streamAttempt>3 ? '自动重连已停止' : streamAttempt ? `正在重连（${streamAttempt}/3）` : '正在连接'
  function refreshChoices(open:boolean) {
    if (open && !modelLoading) setModelRefresh(value=>value+1)
  }
  const modelButton = <Button size="small" type="text" className="dsh-model-menu-trigger"
    aria-label="模型与思考等级" title={[modelName,effortName].filter(Boolean).join(' · ')}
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
    conversationActions={conversationActions} conversationFooter={conversationFooter}
    composerFooter={(stats || compact) && <DshSessionTelemetry stats={stats ?? {}} online={connectedToSession} compact={compact}/>}
    header={compact ? <div className="dsh-mobile-heading">
      <div className="dsh-mobile-identity">
        <strong>{title || '原 DSH 会话'}</strong>
        <small><span className="dsh-connection" data-connected={connectedToSession}>{connectionLabel}</span>
          {groupName && <span className="dsh-group-name">{groupName}</span>}
        </small>
      </div>
      {streamAttempt>3 && <Button size="small" onClick={()=>retryStream(n=>n+1)}>重新连接</Button>}
      {traceButton}
    </div> : <Flex justify="space-between" align="center" gap={8} className="dsh-conversation-status">
      <Typography.Text ellipsis strong>{title ?? '原 DSH 会话'}</Typography.Text>
      <Flex align="center" gap={6} style={{flexShrink:0}}>
        <Tag color={connectedToSession ? 'green' : 'orange'}>{connectionLabel}</Tag>
        {streamAttempt>3 && <Button size="small" onClick={()=>retryStream(n=>n+1)}>重新连接</Button>}
      {traceButton}
      </Flex>
    </Flex>}
    empty={<Typography.Text type="secondary">
      {snapshot ? '暂无可显示的文本消息' : online ? '正在等待会话记录…' : '设备重新在线后会恢复会话'}
    </Typography.Text>}
    status={(question || waitingMessage || notice || turnError || modelError) && <Flex vertical gap={8}>
      {waitingMessage && <Alert type="info" title={waitingMessage} description={deviceLabel || undefined} showIcon/>}
      {question && <DshQuestionCard key={question.id} card={question} connected={connectedToSession}
        submit={answers=>api(channel+'/question','PUT',{id:question.id,answers})}/>}
      {modelError && <Alert type="warning" title={modelError} showIcon />}
      {notice && <Alert type="warning" title={notice} showIcon />}
      {turnError && <Alert type="warning" title={turnError} showIcon />}
    </Flex>}
    composer={question || waitingMessage ? undefined : { value: text, onChange: edit, onSubmit: value => void send(value), compact,
      disabled: !connected || !online || modelSaving, submitting: pending, placeholder: compact ? '输入消息…' : '给原会话发消息', maxLength: 8000,
      tools: <>
        {permissionEditable ? <Dropdown trigger={['click']} placement="topLeft" disabled={settingsDisabled}
          menu={{items:permissionItems,selectable:true,selectedKeys:permission?[permission]:[],onClick:({key})=>void savePermission(key)}}
          open={permissionMenu} onOpenChange={open=>{setPermissionMenu(open);refreshChoices(open)}}>
          <Button size="small" type="text" className="dsh-permission-trigger" aria-label={`DSH 权限，当前：${permissionName??'未读取'}`} aria-haspopup="menu"
            icon={compact ? <SafetyOutlined/> : undefined} disabled={settingsDisabled}><span>{permissionName??'DSH 权限'}</span>{!compact && <DownOutlined/>}</Button>
          </Dropdown>
          : permissionName && <Tooltip title="当前会话权限。设备所有者可在 DSH 的「Chat 授权」中授权成员切换。">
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
    {compact && modelPicker && <Drawer title="模型与思考等级" placement="bottom" size="auto" open={modelSheetOpen}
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
  </>
}
