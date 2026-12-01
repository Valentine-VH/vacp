import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Card, Dropdown, Empty, Form, Input, List, Modal, Select, Space, Tag, Typography } from 'antd'
import { ArrowLeftOutlined, TeamOutlined } from '@ant-design/icons'
import { chatRequestId, useWorkbench, watch, saveDraft, useThreadBack } from './mobile/transport'
import { playPetCompletion, useNativeBack, useMobileViewport, type PetState } from '@vacp/mobile-ui'
import { ChatComposer, ChatTranscript, useChatAttachments, type ChatFileLimits, type ChatMessage, type ChatSenderRef } from './components/chat'
import './agent-teams.css'

type Participant = { id:string; name:string; kind:'human'|'agent'; online:boolean; runtime?:'mock'|'dsh'|null; canInvoke?:boolean }
type RoomSettings = { replyMode:'mention'|'leader'; leaderId:string|null }
type Room = RoomSettings & { id:string; kind:'group'|'direct'; name:string|null; participants:Participant[] }
type Message = { id:string; sender:string; senderId:string; body:string; createdAt:string; replyToMessageId:string|null;
  targetAgentId:string|null; agentName:string|null; agentStatus:string|null; agentReply:string|null; agentRuntime?:'mock'|'dsh';
  agentDraft?:string|null; files?:{id:string;name:string;bytes:number;expired?:boolean}[];
  childTasks:{id:string;agentName:string;status:string;result:string|null;draft?:string|null}[] }
type Api = <T>(path:string,method?:string,body?:object)=>Promise<T>
type Group = { name:string; userIds?:string[]; agentIds?:string[] }
type Enrollment = { id:string; name:string; token:string }

const taskStatus:Record<string,string> = {running:'正在处理',queued:'等待回复',offline:'等待 Agent 上线',
  expired:'等待已超时',waiting:'等待子任务',succeeded:'已完成',unknown:'执行结果待确认',failed:'执行失败'}

function agentBubble(id:string,author:string,state:string|null,result:string|null,draft?:string|null):ChatMessage {
  return {id,role:'assistant',author,text:result??draft??taskStatus[state??'']??'等待回复',
    status:draft?'streaming':state==='running'?'loading':state==='failed'||state==='expired'?'error':'success'}
}

const participantLabel=(item:Participant)=>item.name+(item.kind==='agent'
  ? ' · '+(item.runtime==='dsh'?'DSH':'Mock Agent')+(item.online?' 在线':' 离线') : '')

export function AgentTeams({ workspaceId,userId,userEmail,writable,canManage,api }: {
  workspaceId:string; userId:string; userEmail:string; writable:boolean; canManage:boolean; api:Api
}) {
  const base = 'workspaces/' + workspaceId + '/agent-teams'
  const [rooms,setRooms] = useState<Room[]>([])
  const [selected,setSelected] = useState('')
  const [mobileThreadOpen,setMobileThreadOpen] = useState(false)
  const [mobileMembersOpen,setMobileMembersOpen] = useState(false)
  const [messages,setMessages] = useState<Message[]>([])
  const [directory,setDirectory] = useState<Participant[]>([])
  const [creating,setCreating] = useState<'group'|'direct'>()
  const [creationPicker,setCreationPicker] = useState<'human'|'agent'>()
  const [enrolling,setEnrolling] = useState(false)
  const [enrollment,setEnrollment] = useState<Enrollment>()
  const [text,setText] = useState('')
  const [target,setTarget] = useState<string>()
  const [reply,setReply] = useState<Pick<Message,'id'|'sender'|'body'>>()
  const [settings,setSettings] = useState<Room>()
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [streamAttempt,setStreamAttempt]=useState(0)
  const [streamRevision,retryStream]=useState(0)
  const [refreshError,setRefreshError] = useState('')
  const [messageError,setMessageError] = useState('')
  const [fileLimits,setFileLimits] = useState<ChatFileLimits>()
  const {transport,compact,drafts}=useWorkbench()
  useNativeBack('overlay',Boolean(creating || settings || mobileMembersOpen),()=>{
    if(creationPicker)setCreationPicker(undefined)
    else if(creating)closeCreation()
    else if(settings){if(!busy)setSettings(undefined)}
    else setMobileMembersOpen(false)
  })
  const closeRoom=useThreadBack(mobileThreadOpen,selected??'',()=>{setMobileThreadOpen(false);setMobileMembersOpen(false);if(compact)setSelected('')})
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
  const mobile = useMobileViewport()
  const lastTask = messages.at(-1)
  const jobState = lastTask?.agentStatus
  let petState: PetState = 'idle'
  if (busy || jobState === 'queued') petState = 'thinking'
  if (jobState === 'running' || lastTask?.childTasks.some(task => task.status === 'running')) petState = 'working'
  if (jobState === 'unknown') petState = 'notification'
  if (jobState === 'failed' || jobState === 'expired') petState = 'error'

  useEffect(()=>{
    let active=true
    async function load() {
      try {
        const limits=await api<ChatFileLimits>(base+'/file-relay-settings')
        if(active)setFileLimits(limits)
      } catch { if(active)setFileLimits(undefined) }
    }
    void load()
    const timer=setInterval(load,5000)
    return ()=>{active=false;clearInterval(timer)}
  },[base,api])

  function title(room:Room) {
    return room.name ?? room.participants.find(part=>part.id!==userId)?.name ?? '私聊'
  }

  useEffect(()=>{
    let active=true
    let timer:ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next=await api<Room[]>(base+'/rooms')
        if (!active) return
        setRooms(next)
        setRefreshError('')
      } catch {
        if (active) setRefreshError('无法刷新会话列表，正在重试')
      }
      if (active) timer=setTimeout(poll,3000)
    }
    void poll()
    return ()=>{active=false;clearTimeout(timer)}
  },[base,api])

  const messagesRoom=useRef('')
  useEffect(()=>{
    setStreamAttempt(0)
    if(messagesRoom.current!==draftKey){setMessages([]);messagesRoom.current=draftKey}
    setMessageError('')
    setTarget(drafts?.get(draftKey)?.target)
    setReply(drafts?.get(draftKey)?.quote)
    pendingMessage.current=drafts?.get(draftKey)?.attempt??null
    setText(drafts?.get(draftKey)?.text??'')
    if (!selected) return
    let active=true
    let loading=false, refreshAgain=false
    let pendingTasks = new Set<string>()
    const path=base+'/rooms/'+selected
    async function refresh() {
      if (!active) return
      if (loading) {refreshAgain=true;return}
      loading=true
      try {
        const next=await api<Message[]>(path+'/messages')
        if (active) {
          if (next.some(item=>item.agentStatus==='succeeded' && pendingTasks.has(item.id))) playPetCompletion()
          pendingTasks = new Set(next.filter(item=>['queued','running','waiting','offline'].includes(item.agentStatus ?? '')).map(item=>item.id))
          setMessages(next)
          setMessageError('')
        }
      } catch (cause) {
        if (active) {
          if (cause instanceof Error && 'status' in cause && [401,403,404].includes(Number(cause.status))) setMessages([])
          setMessageError(cause instanceof Error ? cause.message : '无法读取消息，正在重试')
        }
      } finally {
        loading=false
        if(refreshAgain){refreshAgain=false;void refresh()}
      }
    }
    const resume=()=>{if (document.visibilityState!=='hidden' && navigator.onLine!==false) void refresh()}
    let paused=false
    const unsubscribe=watch(transport,path+'/updates',()=>{paused=false;setStreamAttempt(0);resume()},attempt=>{paused=attempt>0;setStreamAttempt(attempt)})
    const timer=setInterval(()=>{if(!paused)resume()},2500)
    document.addEventListener('visibilitychange',resume)
    window.addEventListener('online',resume)
    void refresh()
    return ()=>{
      active=false
      unsubscribe()
      clearInterval(timer)
      document.removeEventListener('visibilitychange',resume)
      window.removeEventListener('online',resume)
    }
  },[base,api,selected,transport,draftKey,drafts,streamRevision])

  async function run(action:()=>Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() }
    catch (cause) { setError(cause instanceof Error ? cause.message : '操作失败') }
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
      setRooms(await api(base+'/rooms'))
      openRoom(created.id)
      setCreating(undefined)
      setCreationPicker(undefined)
      setEnrolling(false)
      setEnrollment(undefined)
    })
  }

  function send(value:string) {
    if (!current || busy || sendingMessage.current || (!value.trim() && !attachments.hasFiles)) return
    sendingMessage.current=true
    return run(async ()=>{
      const files=await attachments.encode()
      const payload={content:value.trim(),agentId:targetAgent?.id,replyToMessageId:reply?.id,files}
      const key=JSON.stringify([current.id,payload])
      const previous=drafts?.get(draftKey)?.attempt ?? (activeRoom.current===current.id ? pendingMessage.current : undefined)
      const attempt=previous?.key===key ? previous : {key,id:chatRequestId()}
      if (activeRoom.current===current.id) pendingMessage.current=attempt
      saveDraft(drafts,draftKey,{attempt})
      const clientMessageId=attempt.id
      await api(base+'/rooms/'+current.id+'/messages','POST',{...payload,clientMessageId})
      if (activeRoom.current!==current.id) {
        saveDraft(drafts,draftKey,{attempt:undefined,target:undefined,quote:undefined,text:'',files:[]})
        return
      }
      edit('')
      saveDraft(drafts,draftKey,{attempt:undefined,target:undefined,quote:undefined})
      clearAttachments()
      setTarget(undefined)
      setReply(undefined)
      pendingMessage.current=null
    }).finally(()=>{sendingMessage.current=false})
  }

  function mention(participant?:Participant) {
    if (!writable || busy) return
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
    if (draft.length>2000) {
      setError('消息已接近 2000 字上限，无法插入点名')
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
        {replyMode:values.replyMode,leaderId:values.leaderId??null})
      setRooms(previous=>previous.map(room=>room.id===settings.id ? {...room,...saved} : room))
      setSettings(undefined)
    })
  }

  const options = (kind:'human'|'agent') => directory.filter(item=>item.kind===kind)
    .map(item=>({value:item.id,label:participantLabel(item)}))
  const peopleOptions=options('human')
  const agentOptions=options('agent')
  const connectorCommand=enrollment ? [
    "$env:VACP_URL='"+window.location.origin+"'",
    "$env:VACP_NODE_TOKEN='"+enrollment.token+"'",
    'node connectors/mock/worker.mjs',
  ].join('\n') : ''
  const agents=current?.participants.filter(item=>item.kind==='agent')??[]
  const leader=agents.find(agent=>agent.id===current?.leaderId)
  const targetAgent=agents.find(agent=>agent.id===target && agent.canInvoke!==false)
  const mentionAll={key:'all',label:'@ 全体',disabled:busy}
  const modeLabel=current?.replyMode==='leader' ? 'Leader 回复每条人类消息' : '点名回复'
  const messagesById=new Map(messages.map(message=>[message.id,message]))
  const transcript:ChatMessage[]=messages.flatMap(msg=>{
    const reference=msg.replyToMessageId ? messagesById.get(msg.replyToMessageId) : undefined
    const items:ChatMessage[]=[{id:msg.id,role:'user',text:msg.body,author:msg.sender,timestamp:msg.createdAt,own:msg.senderId===userId,
      quote:msg.replyToMessageId && <blockquote className="agent-teams-quote">
        {reference?.sender??'历史消息'} · {reference?.body.slice(0,140)||'附件或引用'}
      </blockquote>,
      files:msg.files?.map(file=>({key:file.id,name:file.expired?file.name+'（已过期）':file.name,byte:file.bytes,type:'file',
        downloadUrl:file.expired?undefined:'/api/v1/'+base+'/rooms/'+selected+'/files/'+file.id})),
      actions:writable ? [{key:'quote',label:'引用',onItemClick:()=>{
        const quote={id:msg.id,sender:msg.sender,body:msg.body}
        setReply(quote)
        saveDraft(drafts,draftKey,{quote})
      }}] : undefined,
    }]
    if (msg.agentName) items.push(agentBubble(msg.id+'-reply',msg.agentName,msg.agentStatus,msg.agentReply,msg.agentDraft))
    for (const child of msg.childTasks??[]) items.push(agentBubble(child.id,child.agentName+' · 子任务',child.status,child.result,child.draft))
    return items
  })
  function openRoom(id:string) {
    setError('')
    setSelected(id)
    setMobileMembersOpen(false)
    setMobileThreadOpen(true)
  }

  return <div className={`agent-teams${current && mobileThreadOpen ? ' mobile-thread-open' : ''}`}>
    <Card size="small" title={compact?<h1>团队会话</h1>:'会话'} className="agent-teams-sidebar">
      {writable && <Space wrap>
        <Button type="primary" disabled={busy} onClick={()=>void open('group')}>新建群聊</Button>
        <Button disabled={busy} onClick={()=>void open('direct')}>发起私聊</Button>
      </Space>}
      {refreshError && <Alert type="warning" title={refreshError} />}
      {compact && rooms.length>0 ? <div className="mw-room-list">{rooms.map(room=><button className="mw-row" key={room.id} disabled={busy} onClick={()=>openRoom(room.id)}>
        <TeamOutlined/><span><strong>{title(room)}</strong><small>{room.participants.map(p=>p.name).join('、')}</small></span><small>{room.kind==='group'?'群聊':'私聊'}</small></button>)}</div> :
      <List<Room> dataSource={rooms} locale={{emptyText:'暂无会话'}} renderItem={room=>
        <List.Item>
          <Button block type={selected===room.id?'primary':'text'} disabled={busy}
            aria-pressed={selected===room.id} onClick={()=>openRoom(room.id)}>
            <span className="agent-teams-room-name">{title(room)}</span><span>{room.kind==='group'?'群聊':'私聊'}</span>
          </Button>
        </List.Item>
      } />}
    </Card>
    <Card title={<div className="vacp-chat-thread-heading">
      <Button className="vacp-mobile-back" type="text" icon={<ArrowLeftOutlined />} aria-label="返回 Team 会话列表"
        onClick={closeRoom} />
      <Typography.Text ellipsis strong>{current ? title(current) : 'Team'}</Typography.Text>
    </div>} className="agent-teams-thread"
      extra={canManage && current?.kind==='group' && <Button size="small" disabled={busy} onClick={()=>{setError('');setSettings(current)}}>房间设置</Button>}>
      {error && <Alert type="error" title={error} showIcon />}
      {!current ? <Empty description="选择一个会话，或创建群聊与私聊" /> : <>
        {current.kind==='group' ? <Space wrap className="agent-teams-roster">
          <Tag color="geekblue">{modeLabel}</Tag>{leader && <Tag>Leader · {leader.name}
            {leader.canInvoke===false ? '（仅设备登录账号可调用）' : ''}</Tag>}
        </Space> : <Space wrap className="agent-teams-roster">{current.participants.map(part=>
          <Tag key={part.kind+part.id} color={part.kind==='agent'?'blue':undefined}>
            {participantLabel(part)}{part.id===userId?'（自己）':''}
          </Tag>
        )}
        </Space>}
        <div className={current.kind==='group' ? 'agent-teams-room-group' : 'agent-teams-room-direct'}>
          <div className="agent-teams-conversation">
            {streamAttempt>0 && <Alert type="info" title={streamAttempt>3 ? '自动重连已停止' : `正在重连（${streamAttempt}/3）…`} action={streamAttempt>3 && <Button onClick={()=>retryStream(n=>n+1)}>重新连接</Button>}/>}
            {!streamAttempt && messageError && <Alert type="warning" title={messageError} showIcon />}
            <ChatTranscript petState={mobile && mobileThreadOpen ? petState : undefined} messages={transcript} />
            {writable && <ChatComposer value={text} onChange={edit} onSubmit={value=>void send(value)}
              senderRef={composer} submitting={busy} disabled={busy} maxLength={2000}
              attachments={attachments.props} tools={<>
                {reply && <Space className="agent-teams-quote">
                  <Typography.Text>引用 {reply.sender} · {reply.body.slice(0,60)||'附件'}</Typography.Text>
                  <Button size="small" onClick={()=>{setReply(undefined);saveDraft(drafts,draftKey,{quote:undefined})}}>移除引用</Button>
                </Space>}
                {targetAgent && <Space wrap>
                  <Tag color="blue">@{targetAgent.name}</Tag>
                  <Button type="text" size="small" disabled={busy} onClick={()=>{setTarget(undefined);saveDraft(drafts,draftKey,{target:undefined})}}>取消点名</Button>
                </Space>}
                {fileLimits?.enabled===false && <Tag>附件中转已停用</Tag>}
              </>} />}
          </div>
          {current.kind==='group' && <aside className="agent-teams-members" aria-label="群成员"
            data-mobile-expanded={mobileMembersOpen || undefined}>
            <Button className="agent-teams-members-toggle" type="text" icon={<TeamOutlined />}
              aria-expanded={mobileMembersOpen} onClick={()=>setMobileMembersOpen(value=>!value)}>
              群成员 · {current.participants.length}
            </Button>
            <div className="agent-teams-members-heading">
              <h3>群成员 <span>{current.participants.length}</span></h3>
              {writable && <Dropdown trigger={['contextMenu','click']} destroyOnHidden
                menu={{items:[mentionAll],onClick:()=>mention()}}>
                <Button type="text" size="small" aria-haspopup="menu" aria-label="群成员操作">⋯</Button>
              </Dropdown>}
            </div>
            <ul>{current.participants.map(part=>{
              const isAgent=part.kind==='agent'
              const restricted=isAgent && part.canInvoke===false
              const label=part.name+(part.id===userId ? '（自己）' : '')
              const details=isAgent ? (part.runtime==='dsh'?'DSH':'Mock Agent')+
                (part.online?' · 在线':' · 离线')+(part.id===leader?.id?' · Leader':'') : null
              const identity=<>
                <span className={'agent-teams-member-avatar'+(isAgent?' is-agent':'')} aria-hidden="true">
                  {isAgent?'AI':part.name.slice(0,1).toUpperCase()}
                </span>
                <span className="agent-teams-member-identity">
                  <span className="agent-teams-member-name" title={label}>{label}</span>
                  {details && <span className="agent-teams-member-details">{details}</span>}
                </span>
              </>
              return <li key={part.kind+part.id}>{writable ? <Dropdown trigger={['contextMenu','click']} destroyOnHidden
                menu={{items:[{key:'mention',label:restricted?'仅设备登录账号可点名':'@ 提及',
                  disabled:busy || restricted},mentionAll],onClick:({key})=>mention(key==='all'?undefined:part)}}>
                <button className="agent-teams-member" type="button" aria-haspopup="menu" aria-label={label+'的操作'}>
                  {identity}
                  <span className="agent-teams-member-menu" aria-hidden="true">⋯</span>
                </button>
              </Dropdown> : <div className="agent-teams-member">{identity}</div>}</li>
            })}</ul>
          </aside>}
        </div>
      </>}
    </Card>
    <Modal title="房间设置" open={Boolean(settings)} footer={null} destroyOnHidden onCancel={()=>{if(!busy)setSettings(undefined)}}>
      {settings && <Form<RoomSettings> name="team-settings" initialValues={settings} layout="vertical" disabled={busy} onFinish={saveSettings}>
        {error && <Alert type="error" title={error} showIcon />}
        <Form.Item name="replyMode" label="回复模式" rules={[{required:true}]}><Select options={[
          {value:'mention',label:'只响应点名'}, {value:'leader',label:'Leader 回复每条人类消息'},
        ]}/></Form.Item>
        <Form.Item name="leaderId" label="Leader" dependencies={['replyMode']} rules={[({getFieldValue})=>({
          required:getFieldValue('replyMode')==='leader',message:'请选择 Leader',
        })]}><Select allowClear options={settings.participants.filter(part=>part.kind==='agent').map(part=>({
          value:part.id,label:part.name,
        }))}/></Form.Item>
        <Button type="primary" htmlType="submit" loading={busy}>保存设置</Button>
      </Form>}
    </Modal>
    <Modal title={creating==='group'?'新建群聊':'发起私聊'} open={Boolean(creating)} footer={null} destroyOnHidden
      onCancel={closeCreation}>
      {error && <Alert type="error" title={error} showIcon />}
      {(!peopleOptions.length || !agentOptions.length) && <Space orientation="vertical" style={{width:'100%',marginBottom:16}}>
        {!peopleOptions.length && <Alert type="info" showIcon title="当前工作空间只有你"
          description={canManage ? '你会自动加入会话。其他用户注册后，可在工作空间成员中添加。' : '你会自动加入会话。其他用户需由工作空间管理员添加。'}
          action={!compact && canManage && <Button size="small" href="#workspace" disabled={busy}>管理成员</Button>} />}
        {!agentOptions.length && <Alert type="info" showIcon title="当前工作空间暂无 Team 执行节点"
          description={compact?"在 DSH 插件中开启 Team 执行后即可邀请该客户端。":"可选择已开启 Team 执行的在线 DSH 客户端，或登记测试 Agent。"}
          action={!compact && canManage && !enrolling && <Button size="small" disabled={busy}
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
        <Form.Item name="name" label="群聊名称" rules={[{required:true,whitespace:true}]}><Input maxLength={80} /></Form.Item>
        <Form.Item label="默认成员"><Tag color="blue">{userEmail}（自己）</Tag></Form.Item>
        <Form.Item name="userIds" label="工作空间成员"><Select mode="multiple" options={peopleOptions}
          open={creationPicker==='human'}
          onOpenChange={open=>setCreationPicker(current=>open?'human':current==='human'?undefined:current)}
          onSelect={()=>setCreationPicker(undefined)}
          placeholder="选择其他成员" notFoundContent="暂无其他工作空间成员" /></Form.Item>
        <Form.Item name="agentIds" label="Agent"><Select mode="multiple" options={agentOptions}
          open={creationPicker==='agent'}
          onOpenChange={open=>setCreationPicker(current=>open?'agent':current==='agent'?undefined:current)}
          onSelect={()=>setCreationPicker(undefined)}
          placeholder="选择 Agent" notFoundContent="暂无 Team 执行节点" /></Form.Item>
        <Button type="primary" loading={busy} htmlType="submit" disabled={!directory.length}>创建群聊</Button>
      </Form> : <Form<{participant:string}> key="direct" name="team-direct" layout="vertical" disabled={busy} onFinish={create}>
        <Form.Item name="participant" label="私聊对象" rules={[{required:true}]}>
          <Select notFoundContent="暂无可选会话对象" options={directory.map(item=>({value:item.kind+':'+item.id,
            label:participantLabel(item)}))} />
        </Form.Item>
        <Button type="primary" loading={busy} htmlType="submit" disabled={!directory.length}>打开会话</Button>
      </Form>}
    </Modal>
  </div>
}
