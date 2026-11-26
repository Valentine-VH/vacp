import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Alert, Button, Card, Drawer, Dropdown, Flex, Modal, Select, Tag, Tooltip, Typography, type MenuProps } from 'antd'
import { CheckOutlined, DownOutlined, NodeIndexOutlined, PlusOutlined } from '@ant-design/icons'
import type { ConversationsProps } from '@ant-design/x'
import { ChatPanel, useChatAttachments, type ChatMessage, type ChatFileLimits } from './components/chat'
import { DshSessionTelemetry, type SessionStats } from './DshSessionTelemetry'
import { DshTrajectory, type TraceEntry } from './DshTrajectory'
import './dsh-conversations.css'

type Session = { id: string; title: string; scope:string; files:boolean; modelPicker:boolean }
type Device = { id: string; name: string; hostName?: string; instanceId?: string }
type Catalogue = { available:boolean; createScope?:string; sessions:Session[] }
type DiscoveredDevice = Device & { groups:{id:string;name:string}[]; supportsGroups:boolean }
type Message = { seq: number; role: 'assistant' | 'user'; text: string; files?: { name: string; bytes: number }[] }
type ModelSelection = {provider:string;model:string;reasoningEffort?:string}
type Choice = {id:string;name:string}
type ModelCatalogue = {current:ModelSelection|null;fallback:ModelSelection|null;
  groups:{id:string;name:string;models:(Choice & {reasoning?:{efforts:Choice[];defaultEffort?:string}})[]}[];
  permissions?:{current:string;options:Choice[]}}
type Frame = { type: 'snapshot'; messages: Message[]; draft: string; running?: boolean }
  | { type: 'message'; message: Message } | { type: 'draft'; text?: string; reset?: boolean }
  | { type: 'activity' }
  | { type: 'model'; current:ModelSelection|null }
  | { type: 'permission'; current:string }
  | { type: 'telemetry'; stats:SessionStats; trace?:TraceEntry[] }
  | { type: 'trace'; entry:TraceEntry }
  | { type: 'state'; result: string }
type Api = <T>(path: string, method?: string, body?: object) => Promise<T>
const scopePath = (scope:string) => scope==='default' ? 'dsh-conversations' : 'workspaces/'+scope+'/dsh-conversations'
const modelKey = ({provider,model}:ModelSelection) => JSON.stringify([provider,model])
const permissionLabels:Record<string,string> = {
  'read-only':'仅可查看','workspace-write':'工作区内修改','danger-full-access':'完全权限',auto:'自动审查',custom:'自定义',
}

export default function DshConversations({ api }: { api: Api }) {
  const [devices,setDevices] = useState<DiscoveredDevice[]>([])
  const [selectedDevice,setSelectedDevice] = useState<string>()
  const [selectedGroup,setSelectedGroup] = useState<string>()
  const [loading,setLoading] = useState(true)
  const [error,setError] = useState('')

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const discovered = await api<DiscoveredDevice[]>('dsh-conversations/devices')
        if (active) { setDevices(discovered); setError('') }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : '客户端列表加载失败')
      } finally {
        if (active) { setLoading(false); timer=setTimeout(load,2500) }
      }
    }
    void load()
    return () => { active=false; clearTimeout(timer) }
  },[api])

  const device = devices.find(item=>item.id===selectedDevice)
  const group = device?.groups?.find(item=>item.id===selectedGroup)
  const welcome = device ? device.groups?.length
    ? {title:'选择 DSH 工作区',description:'选择此客户端已授权的工作区或「未分组」。'}
    : {title:'暂无可选工作区',description:device.supportsGroups
      ? '请在 DSH 的「VACP → Chat 授权」打开工作区共享开关。'
      : '请将客户端的 VACP 插件更新到支持 DSH 工作区的版本。'}
    : {title:'先选 Agent 客户端',description:'请启动 DSH 客户端，并确认已连接 VACP。'}
  return <Card title="DSH 会话">
    <Flex vertical gap={16} className="dsh-conversations">
      <Flex align="center" wrap="wrap" gap={8}>
        <Typography.Text strong>Agent 客户端</Typography.Text>
        <Select aria-label="Agent 客户端" className="dsh-client-select" value={device?.id} loading={loading}
          placeholder={selectedDevice&&!device?'所选客户端离线':'选择在线客户端'} notFoundContent="暂无在线客户端"
          options={devices.map(item=>({value:item.id,
            label:[item.name,item.hostName,(item.instanceId??item.id).slice(0,8)].filter(Boolean).join(' · ')}))}
          onChange={id=>{setSelectedDevice(id);setSelectedGroup(undefined)}} />
      </Flex>
      <Flex align="center" wrap="wrap" gap={8}>
        <Typography.Text strong>DSH 工作区</Typography.Text>
        <Select aria-label="DSH 工作区" className="dsh-client-select" value={group?.id} disabled={!device}
          placeholder={!device?'请先选择 Agent 客户端':selectedGroup&&!group?'所选工作区暂不可用':'选择 DSH 工作区或未分组'}
          options={device?.groups?.map(item=>({value:item.id,label:item.name}))??[]} onChange={setSelectedGroup} />
      </Flex>
      {error && <Alert type="error" title={error} showIcon />}
      {selectedDevice && selectedGroup ? <ScopedChat key={selectedDevice+'/'+selectedGroup} group={selectedGroup} deviceId={selectedDevice} api={api} />
        : <ChatPanel messages={[]} conversations={{items:[]}} welcome={welcome} />}
    </Flex>
  </Card>
}

function ScopedChat({ group, deviceId, api }: { group: string; deviceId: string; api: Api }) {
  const [catalogue,setCatalogue] = useState<Catalogue>()
  const [fileRelay, setFileRelay] = useState<ChatFileLimits>()
  const [error, setError] = useState('')
  const [selectedSession,setSelectedSession] = useState('')
  const [visible,setVisible] = useState(5)
  const [creating,setCreating] = useState(false)
  const [creationError,setCreationError] = useState('')
  const creation = useRef<string | null>(null)
  const catalogueEpoch = useRef(0)

  useEffect(() => {
    let active = true
    let refresh: ReturnType<typeof setTimeout>
    async function load() {
      const epoch = catalogueEpoch.current
      try {
        const data = await api<Catalogue>('dsh-conversations/devices/'+encodeURIComponent(deviceId)+'/catalogue?group='+encodeURIComponent(group))
        if (active && epoch===catalogueEpoch.current) {
          setCatalogue(data)
          setError('')
          // Keep the selection while the same device reconnects.
          setSelectedSession(previous=>data.available && previous && !data.sessions.some(item=>item.id===previous) ? '' : previous)
        }
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : '会话列表加载失败')
      } finally {
        if (active) refresh = setTimeout(load, 2500)
      }
    }
    void load()
    void api<ChatFileLimits>('dsh-conversations/file-relay-settings')
      .then(settings=>{if(active) setFileRelay(settings)})
      .catch(()=>{if(active) setFileRelay(undefined)})
    return () => { active = false; clearTimeout(refresh) }
  }, [api, group, deviceId])

  const session = catalogue?.sessions.find(item => item.id === selectedSession)
  const channel = session
    ? scopePath(session.scope) + '/' + encodeURIComponent(deviceId) + '/' + encodeURIComponent(session.id)
    : ''
  const conversations: ConversationsProps = {
    items: catalogue?.sessions.slice(0,visible).map(session => ({ key: session.id, label: session.title })) ?? [],
    activeKey: selectedSession || undefined,
    onActiveChange(key) {
      if (catalogue?.sessions.some(session => session.id === key)) setSelectedSession(key)
    },
  }
  const conversationFooter = catalogue && catalogue.sessions.length>visible && <Button type="text" block
    onClick={()=>setVisible(previous=>previous+5)}>
    加载更多（5 条）
  </Button>

  async function create() {
    const scope=catalogue?.createScope
    if (!scope || !catalogue || creating) return
    creation.current ??= crypto.randomUUID()
    setCreating(true)
    setCreationError('')
    try {
      const created = await api<Omit<Session,'scope'>>(scopePath(scope)+'/'+encodeURIComponent(deviceId)+'/sessions','POST',{id:creation.current,group})
      const session = {...created,scope}
      catalogueEpoch.current++
      setCatalogue(previous=>{
        const current = previous ?? catalogue
        return {...current,sessions:[session,...current.sessions.filter(entry=>entry.id!==session.id)]}
      })
      setSelectedSession(session.id)
      creation.current=null
    } catch (cause) {
      setCreationError(cause instanceof Error ? cause.message : '新建会话失败，请重试')
    } finally { setCreating(false) }
  }
  const welcome = catalogue?.available
    ? catalogue.sessions.length
      ? { title: '选择会话', description: '在左侧选择此工作区的会话。' }
      : { title: '当前工作区暂无会话', description: catalogue.createScope ? '点击「新建会话」开始对话。' : undefined }
    : !catalogue && !error
      ? {title:'加载会话中'}
      : {title:'此范围暂不可用',description:'客户端重新连接到此范围后会恢复会话列表。'}
  const conversationActions = catalogue?.available && <Tooltip
    title={!catalogue.createScope ? '请在客户端「Chat 授权」中允许网页新建会话' : undefined}>
    <span><Button size="small" type="primary" icon={<PlusOutlined/>} disabled={!catalogue.createScope}
      loading={creating} onClick={()=>void create()}>新建会话</Button></span>
  </Tooltip>
  return <>
      {error && <Alert type="error" title={error} showIcon />}
      {creationError && <Alert type="warning" title={creationError} showIcon />}
      {channel ? <Conversation key={channel} channel={channel} online={Boolean(session)}
        modelPicker={session?.modelPicker===true}
        fileRelay={session?.files === true ? fileRelay : undefined} title={session?.title} conversations={conversations}
        conversationActions={conversationActions} conversationFooter={conversationFooter} api={api} />
        : <ChatPanel messages={[]} conversations={conversations} conversationActions={conversationActions}
          conversationFooter={conversationFooter} welcome={welcome} />}
  </>
}

function Conversation({ channel, online, api, fileRelay, title, conversations, conversationActions, conversationFooter, modelPicker }: {
  channel: string; online: boolean; api: Api; fileRelay?: ChatFileLimits; title?: string; conversations: ConversationsProps;
  conversationActions?:ReactNode; conversationFooter?:ReactNode; modelPicker:boolean
}) {
  const [messages, setMessages] = useState<Message[]>([])
  const [draft, setDraft] = useState('')
  const [running, setRunning] = useState(false)
  const [text, setText] = useState('')
  const [connected, setConnected] = useState(false)
  const [pending, setPending] = useState(false)
  const [notice, setNotice] = useState('')
  const [turnError, setTurnError] = useState('')
  const [snapshot, setSnapshot] = useState(false)
  const [stats,setStats]=useState<SessionStats>()
  const [trace,setTrace]=useState<TraceEntry[]>([])
  const [traceOpen,setTraceOpen]=useState(false)
  const [models,setModels]=useState<ModelCatalogue>()
  const [modelCurrent,setModelCurrent]=useState<ModelSelection|null>()
  const [permissionCurrent,setPermissionCurrent]=useState<string>()
  const [confirmFullAccess,setConfirmFullAccess]=useState(false)
  const [modelLoading,setModelLoading]=useState(false)
  const [modelSaving,setModelSaving]=useState(false)
  const [modelError,setModelError]=useState('')
  const [modelRefresh,setModelRefresh]=useState(0)
  const modelRevision=useRef(0)
  const permissionRevision=useRef(0)
  const busy = useRef(false)
  const attachments = useChatAttachments(fileRelay,pending,setNotice)

  useEffect(() => {
    setConnected(false)
    if (!online) {
      setMessages([])
      setDraft('')
      setRunning(false)
      setSnapshot(false)
      return
    }
    const source = new EventSource('/api/v1/' + channel + '/stream')
    let retry: ReturnType<typeof setTimeout>
    let active = source
    let stopped = false

    function listen(stream: EventSource) {
      stream.onerror = () => {
        if (stopped) return
        setConnected(false)
        stream.close()
        retry = setTimeout(() => {
          active = new EventSource('/api/v1/' + channel + '/stream')
          listen(active)
        }, 1800)
      }
      stream.onmessage = event => {
        if (stopped) return
        const frame = JSON.parse(event.data) as Frame
        switch (frame.type) {
          case 'snapshot':
            setMessages(frame.messages)
            setDraft(frame.draft)
            setRunning(frame.running === true)
            setConnected(true)
            setSnapshot(true)
            break
          case 'message':
            setMessages(previous => [...previous.filter(item => item.seq !== frame.message.seq), frame.message].slice(-40))
            if (frame.message.role === 'assistant') setDraft('')
            break
          case 'draft':
            setDraft(previous => frame.reset ? '' : (previous + (frame.text ?? '')).slice(0, 8000))
            break
          case 'activity':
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
            setDraft('')
            setRunning(false)
            setTurnError(frame.result === 'completed' ? '' : 'DSH 本轮未正常完成，请在原客户端查看详情。')
            break
        }
      }
    }

    listen(source)
    return () => { stopped = true; active.close(); clearTimeout(retry) }
  }, [channel, online])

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
      if (permissionAtStart===permissionRevision.current) setPermissionCurrent(data.permissions?.current)
    }).catch(error=>{
      if (active) setModelError(error instanceof Error?error.message:'无法读取 DSH 模型')
    }).finally(()=>{if(active) setModelLoading(false)})
    return ()=>{active=false}
  },[api,channel,connected,modelPicker,modelRefresh])

  const current=modelCurrent??models?.fallback
  const selected=current && modelKey(current)
  const modelInfo=models?.groups.find(group=>group.id===current?.provider)?.models.find(model=>model.id===current?.model)
  const modelName=modelInfo?.name??current?.model
  const reasoning=modelInfo?.reasoning
  const effort=current?.reasoningEffort??''
  const effortName=reasoning && (effort ? reasoning.efforts.find(option=>option.id===effort)?.name??effort : '默认')
  const permission=permissionCurrent??models?.permissions?.current
  const permissionOptions=models?.permissions?.options.map(option=>({value:option.id,label:permissionLabels[option.id]??option.name}))??[]
  if (permission && !permissionOptions.some(option=>option.value===permission)) {
    permissionOptions.unshift({value:permission,label:permissionLabels[permission]??permission})
  }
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
    if (settingsDisabled || !models?.permissions || preset===permission) return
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
    const body = { id: crypto.randomUUID(), text: value.trim() }
    try {
      let files
      try {
        files = await attachments.encode()
      } catch (error) {
        setNotice(error instanceof Error ? error.message : '附件读取失败')
        return
      }
      setText('')
      const result = await api<{ status: string }>(channel + '/messages', 'POST', { ...body, files })
      if (result.status === 'rejected') {
        setNotice('DSH 拒绝接收，请检查原会话状态。')
        setText(current => current || body.text)
      } else {
        attachments.clear()
        if (result.status !== 'accepted') setNotice('投递结果未知。重连后请先核对原会话记录。')
      }
    } catch (error) {
      if (error instanceof Error && 'status' in error && [400,403,404,409,413,429].includes(Number(error.status))) {
        setText(current => current || body.text)
        setNotice(error.message)
      } else {
        attachments.clear()
        setNotice('无法确认投递结果。请先核对原会话记录。')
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
    ? [...history, { id: 'live-reply', role: 'assistant', text: draft, status: 'streaming' }]
    : running && connected
      ? [...history, { id: 'live-reply', role: 'assistant', text: '', status: 'loading' }]
      : history
  return <><ChatPanel messages={items} assistantName="DSH" conversations={conversations}
    conversationActions={conversationActions} conversationFooter={conversationFooter}
    composerFooter={stats && <DshSessionTelemetry stats={stats} online={connected && online}/>}
    header={<Flex justify="space-between" align="center" gap={8} className="dsh-conversation-status">
      <Typography.Text ellipsis strong>{title ?? '原 DSH 会话'}</Typography.Text>
      <Flex align="center" gap={6} style={{flexShrink:0}}>
        <Tag color={connected && online ? 'green' : 'orange'}>{connected && online ? '已连接' : online ? '正在连接' : '设备离线'}</Tag>
        {stats && <Button size="small" type="text" icon={<NodeIndexOutlined/>} onClick={()=>setTraceOpen(true)}>执行轨迹</Button>}
      </Flex>
    </Flex>}
    empty={<Typography.Text type="secondary">
      {snapshot ? '暂无可显示的文本消息' : online ? '正在等待会话记录…' : '设备重新在线后会恢复会话'}
    </Typography.Text>}
    status={(notice || turnError || modelError) && <Flex vertical gap={8}>
      {modelError && <Alert type="warning" title={modelError} showIcon />}
      {notice && <Alert type="warning" title={notice} showIcon />}
      {turnError && <Alert type="warning" title={turnError} showIcon />}
    </Flex>}
    composer={{ value: text, onChange: setText, onSubmit: value => void send(value),
      disabled: !connected || !online || modelSaving, submitting: pending, placeholder: '给原会话发消息', maxLength: 8000,
      tools: <>
        {models?.permissions && <Select size="small" aria-label="DSH 权限" value={permission} options={permissionOptions}
          disabled={settingsDisabled} style={{minWidth:118}} onChange={preset=>void savePermission(preset)}/>}
        {fileRelay?.enabled===false && <Tag>附件中转已停用</Tag>}
      </>,
      endTools: modelPicker && <Dropdown trigger={['click']} placement="topRight" disabled={settingsDisabled}
        menu={{items:settingsItems,triggerSubMenuAction:'click'}}
        onOpenChange={open=>{if(open && !modelLoading) setModelRefresh(value=>value+1)}}>
        <Button size="small" type="text" className="dsh-model-menu-trigger" aria-label="模型与思考等级" aria-haspopup="menu"
          loading={modelSaving} aria-busy={modelLoading || modelSaving} disabled={settingsDisabled}>
          <span>{modelName??'请选择模型'}</span>
          {effortName && <Typography.Text type="secondary">{effortName}</Typography.Text>}
          <DownOutlined/>
        </Button>
      </Dropdown>,
      attachments: attachments.props,
    }} />
    <Drawer title="执行轨迹" open={traceOpen} onClose={()=>setTraceOpen(false)} size="min(860px, 100vw)"
      extra={<Typography.Text type="secondary">最近 {trace.length} 项</Typography.Text>}>
      {traceOpen && <DshTrajectory trace={trace} messages={messages}/>}
    </Drawer>
    <Modal open={confirmFullAccess} title="确认启用完全权限？"
      okText="启用完全权限" cancelText="取消" okButtonProps={{danger:true,disabled:settingsDisabled}}
      onCancel={()=>setConfirmFullAccess(false)} onOk={()=>{setConfirmFullAccess(false);void savePermission('danger-full-access',true)}}>
      完全权限允许本会话访问工作区之外的文件，并执行无需审批的操作。
    </Modal>
  </>
}
