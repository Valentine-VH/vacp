import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Alert, Button, Drawer, Empty, Flex, Form, Input, Modal, Select, Spin, Tag, Typography } from 'antd'
import { FilterSwitch } from './components/FilterSwitch'
import { EditOutlined, FolderAddOutlined, FolderOutlined, PlusOutlined, ReloadOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons'
import { useNativeBack } from '@vacp/mobile-ui'
import { MessageMarkdown } from './components/chat/MessageMarkdown'
import { TeamDeliverables } from './components/chat/TeamDeliverables'
import { DispatchControls, FileVersions, TaskTopology, useTaskPicker, type DispatchOptions, type ExecutionInfo } from './TaskExecution'
import { chatRequestId, type Api, useWorkbench } from './mobile/transport'
import type { TeamMessage } from './mobile/team-room-feed'
import type { GitReport, HistoryInfo } from './task-dispatch'
import { usePolling } from './usePolling'
import { useProjectFeed, problem, projectErrorMessage as message, type PendingChat, type Project, type Status, type Task } from './project-feed'
import { dshSessionTitle } from './dsh-catalogue'
import { ListSkeleton } from './mobile/RecentChats'
import './project-board.css'

export { useProjectFeed, type PendingChat } from './project-feed'
const labels={todo:'待执行',running:'执行中',review:'待验收',accepted:'已验收',failed:'执行失败',expired:'已过期',unknown:'待核实'} satisfies Record<Status,string>
type Detail=Task & ExecutionInfo & {goal:string;context:string;criteria:string;messages:TeamMessage[];projects:Project[]
  nextBefore:string|null;totalRounds:number;needsDispatch:boolean;lastMessageId:string|null}
type Room={id:string;name:string|null;personalLabel?:string;participants:{kind:string;id:string;name:string;canInvoke?:boolean}[]}
type Editor={projectId?:string|null;roomId:string;agentId:string;title:string;goal:string;criteria?:string;context?:string}
type Props={workspaceId:string;api:Api;writable:boolean;onChat:(chat:PendingChat)=>void}
const displayDate=(value:string)=>new Date(value).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
const projectLabel=(project:Project)=>(project.personal?'个人 · ':'空间 · ')+project.name
const projectOptions=(projects:Project[])=>projects.map(project=>({value:project.id,label:projectLabel(project)}))
const boardColumns=['todo','running','review','accepted'] as const
function State({status,closedAt}:{status:Status;closedAt?:string|null}) {
  if (closedAt) return <Tag>已核实结束</Tag>
  return <Tag color={problem(status)?'error':status==='review'?'orange':status==='running'?'blue':status==='accepted'?'green':undefined}>{labels[status]}</Tag>
}

export function ProjectBoard({workspaceId,api,writable,onChat,shared,initialTask}:Props & {
  shared?:ReturnType<typeof useProjectFeed>;initialTask?:string
}) {
  const {compact}=useWorkbench()
  const base='workspaces/'+workspaceId+'/agent-teams'
  const local=useProjectFeed(shared?'':workspaceId,api,writable)
  const {board,questions,inbox,counts,warning,error,denied,reload}=shared??local
  const [view,setView]=useState<'inbox'|'board'>('inbox')
  const [filter,setFilter]=useState('all')
  const [filterOpen,setFilterOpen]=useState(false)
  useNativeBack('popup',compact && filterOpen,()=>setFilterOpen(false))
  const [search,setSearch]=useState('')
  const [selected,setSelected]=useState(initialTask)
  const [project,setProject]=useState<{id?:string;name:string}>()
  const [projectError,setProjectError]=useState('')
  const [saving,setSaving]=useState(false)
  useNativeBack('popup',!!project,()=>{if(!saving)setProject(undefined)})
  // Completed tasks stop polling detail. Only a full board that previously
  // contained this task can confirm removal. Counts and an older snapshot
  // before a new task was created must never dismiss its drawer.
  const listed=useRef<string | undefined>(undefined)
  useLayoutEffect(()=>{
    if(denied){setSelected(undefined);setProject(undefined);listed.current=undefined;return}
    if(!selected || selected==='new'){listed.current=undefined;return}
    if(!board)return
    if(board.tasks.some(task=>task.id===selected))listed.current=selected
    else if(listed.current===selected)setSelected(undefined)
  },[board,selected,denied])
  async function saveProject() {
    if (!project?.name.trim() || saving) return
    setSaving(true)
    try {
      const saved=await api<Project>(base+'/board/projects'+(project.id?'/'+project.id:''),project.id?'PATCH':'POST',{name:project.name})
      setProject(undefined);setFilter(saved.id);setSearch('');setView('board');reload()
    } catch(e) {setProjectError(message(e))} finally {setSaving(false)}
  }
  const projects=board?.projects??[]
  const tasks=board?.tasks??[]
  const current=projects.find(p=>p.id===filter)
  const filtering=filter!=='all'||!!search.trim()
  const clearFilters=()=>{setFilter('all');setSearch('')}
  const filtered=tasks.filter(t=>(filter==='all'||(t.projectId??'none')===filter) &&
    [t.title,t.agentName,t.roomName].join(' ').toLowerCase().includes(search.trim().toLowerCase()))
  function card(task:Task) {
    const group=projects.find(item=>item.id===task.projectId)
    const showStatus=!compact || view==='inbox' || problem(task.status)
    const date=<time dateTime={task.updatedAt}>{displayDate(task.updatedAt)}</time>
    return <button type="button" className="project-item" key={task.id} onClick={()=>setSelected(task.id)}>
      {showStatus && <span><State status={task.status} closedAt={task.closedAt}/>{date}</span>}
      <strong>{task.title}</strong>
      <small>
        {group && <span className="project-group"><FolderOutlined/> {projectLabel(group)}</span>}
        {[task.roomName,task.agentName].filter(Boolean).join(' · ')||'Team'}
      </small>
      {compact && (!showStatus ? date : <RightOutlined aria-hidden/>)}
    </button>
  }
  const count=counts.total
  const create=writable && !denied && <div className={compact?'mw-inline-actions':'project-create'}>
    <Button type={compact?'text':'default'} icon={compact && <FolderAddOutlined/>}
      onClick={()=>{setProjectError('');setProject({name:''})}}>新建个人项目</Button>
    <Button type={compact?'text':'primary'} icon={<PlusOutlined/>} onClick={()=>setSelected('new')}>新建任务</Button>
  </div>
  return <section className="project-board" aria-label="项目与待处理">
    {compact && <div className="mw-heading"><h1>项目</h1>{create}</div>}
    <div className={compact?'mw-toolbar':'project-toolbar'}>
      <FilterSwitch aria-label="项目视图" value={view} onChange={setView} options={[
        {value:'inbox',label:compact ? <span>待我处理 <span className="mw-count">{count}</span></span> : '待我处理 '+count},
        {value:'board',label:'任务看板'}]}/>
      <Button type={compact?'text':'default'} aria-label="刷新项目" title="刷新项目" icon={<ReloadOutlined/>} onClick={reload}>{compact && '刷新'}</Button>
      {!compact && create}
    </div>
    {error && <Alert type="error" title={error} showIcon/>}
    {!board&&!error && (compact?<ListSkeleton/>:<Spin/>)}
    {view==='inbox' ? <>
      {warning && <Alert type="warning" title={warning}/>}
      {(questions.length>0 || inbox.length>0) && <div className="project-inbox">
        {questions.map(q=><button className="project-item" key={q.deviceId+'/'+q.id} onClick={()=>onChat(q)}>
          <span><Tag color="purple">DSH 待确认</Tag>打开会话 →</span><strong>{dshSessionTitle({...q,question:true})}</strong><small>{q.deviceName}</small>
        </button>)}
        {inbox.map(card)}
      </div>}
      {board && !warning && !questions.length && !inbox.length &&
        <Empty description="暂无待处理事项">
          <Button onClick={()=>setView('board')}>查看任务看板</Button>
        </Empty>}
    </> : <>
      <div className="project-filters">
        <Select aria-label="按项目筛选" value={filter} onChange={setFilter}
          open={compact?filterOpen:undefined} onOpenChange={open=>{if(compact)setFilterOpen(open)}}
          popupMatchSelectWidth={!compact} classNames={compact?{popup:{root:'mw-project-options'}}:undefined}
          options={[{value:'all',label:'全部项目'},{value:'none',label:'未分组'},...projectOptions(projects)]}/>
        {writable && current?.personal && <Button aria-label="重命名个人项目" icon={<EditOutlined/>} onClick={()=>{setProjectError('');setProject(current)}}>{!compact && '重命名'}</Button>}
        <Input aria-label="搜索任务、会话或 Agent" placeholder={compact?'搜索任务':'搜索任务、会话或 Agent'} prefix={<SearchOutlined/>}
          allowClear value={search} onChange={e=>setSearch(e.target.value)}/>
      </div>
      {board && !filtered.length && <Empty description={filtering?'没有符合条件的任务':'暂无任务'}>
        {filtering ? <Button onClick={clearFilters}>清除筛选</Button> :
          <Typography.Text type="secondary">你在 Team 中发给 Agent 的新任务会自动出现在这里。</Typography.Text>}
      </Empty>}
      {filtered.length>0 && <div className="project-columns">{boardColumns.map(status=>{
        const items=filtered.filter(t=>t.status===status||(status==='todo' && problem(t.status)))
        return <div key={status} className="project-lane" data-stage={status}>
          <h3>{status==='todo'?'待执行与异常':labels[status]} <span>{items.length}</span></h3>
          {items.map(card)}{!items.length && <small>暂无任务</small>}
        </div>
      })}</div>}
    </>}
    <Modal open={!!project} title={project?.id?'重命名个人项目':'新建个人项目'} confirmLoading={saving} okText={project?.id?'保存':'创建项目'}
      okButtonProps={{disabled:!project?.name.trim()}} onOk={saveProject} onCancel={()=>{if(!saving)setProject(undefined)}}>
      {projectError && <Alert type="error" title={projectError}/>}
      <p>个人项目仅自己可见，用于整理当前空间中的任务。</p>
      <Input aria-label="项目名称" value={project?.name} maxLength={80} placeholder="输入项目名称" onPressEnter={saveProject}
        onChange={e=>setProject({...project,name:e.target.value})}/>
    </Modal>
    {selected && !denied && <TaskDrawer key={selected} id={selected} {...{api,base,projects,writable}} defaultProject={current?.id}
      close={()=>setSelected(undefined)} changed={id=>{reload();setSelected(id);if(selected==='new'){setView('board');setSearch('');setFilter('all')}}}/>}
  </section>
}

function DeliveryRound({m,previous,info,round,latest,path}:{
  m:TeamMessage;previous?:TeamMessage;info:HistoryInfo;round:number;latest:boolean;path:string
}) {
  // Avoid mounting all markdown and diff rows when opening a long history.
  const [open,setOpen]=useState(latest)
  const {compact}=useWorkbench()
  const delivery=open && <TeamDeliverables delivery={{files:m.files?.filter(file=>file.taskId===m.taskId)??[],path}}>
    <MessageMarkdown text={m.agentReply||(m.agentStatus==='unknown'?'执行结果待核实':m.agentDraft||'尚无回复')} live={false} collectLinks={false}/>
  </TeamDeliverables>
  return <details open={open} onToggle={e=>setOpen(e.currentTarget.open)} className="project-round">
    <summary>{compact && latest && m.agentReply && '最新交付 · '}第 {round} 轮 · {m.agentName} · {displayDate(m.createdAt)}</summary>
    {open && <>
      {compact && delivery}
      <TaskTopology m={m} info={info} previous={previous} path={path}/>
      <details><summary>查看派发内容</summary><p>{m.body}</p></details>
      {m.agentProcess?.length ? <details><summary>执行过程</summary>{m.agentProcess.map((step,i)=>
        <p key={i}>{step.kind==='thinking'?'模型推理':(step.kind==='tool'?'调用工具 · ':'')+step.text}</p>)}</details>:null}
      {!compact && delivery}
    </>}
  </details>
}

function TaskHistory({task,api,base}:{task:Detail;api:Api;base:string}) {
  const [older,setOlder]=useState<Pick<Detail,'messages'|'reports'|'nextBefore'>>()
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const before=older?older.nextBefore:task.nextBefore
  const messages=older?[...older.messages,...task.messages]:task.messages
  const taskPath=base+'/board/tasks/'+task.id
  const info={...task,reports:older?[...older.reports,...task.reports]:task.reports,
    loadReport:(id:string)=>api<GitReport>(taskPath+'/reports/'+encodeURIComponent(id))}
  const total=task.totalRounds??messages.length
  const filesPath=base+'/rooms/'+task.roomId+'/files'
  async function earlier() {
    if (!before || loading) return
    setLoading(true)
    setError('')
    try {
      const page=await api<Detail>(taskPath+'?before='+encodeURIComponent(before)+'&reports=summary')
      if (page.revision!==task.revision || page.totalRounds!==total) throw new Error('任务已更新，请刷新任务后再查看历史。')
      setOlder({messages:[...page.messages,...(older?.messages??[])],reports:[...page.reports,...(older?.reports??[])],
        nextBefore:page.nextBefore})
    } catch(e) {setError(message(e))} finally {setLoading(false)}
  }
  return <>
    <FileVersions messages={messages} path={filesPath} totalRounds={total}/>
    <h3>执行与交付 · {before?'已加载 '+messages.length+' / ':''}{total} 轮</h3>
    {[...messages].reverse().map((m,index)=><DeliveryRound key={m.id} m={m} previous={messages[messages.length-index-2]}
      info={info} round={total-index} latest={index===0} path={filesPath}/>)}
    {error && <Alert type="error" title={error}/>}
    {before && <Button loading={loading} onClick={earlier}>加载更早的执行记录</Button>}
  </>
}

export function TaskDrawer({id,api,base,projects:initialProjects,defaultProject,writable,close,changed}:{
  id:string;api:Api;base:string;projects?:Project[];defaultProject?:string;writable:boolean;close:()=>void;changed:(id:string)=>void
}) {
  const {compact}=useWorkbench()
  const creating=id==='new'
  const path=base+'/board/tasks'
  const [task,setTask]=useState<Detail>()
  const projects=task?.projects??initialProjects??[]
  const [rooms,setRooms]=useState<Room[]>()
  const [editing,setEditing]=useState(creating)
  const [feedback,setFeedback]=useState<string>()
  const revisionForm=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    if(compact && feedback!==undefined)revisionForm.current?.scrollIntoView({block:'start'})
  },[compact,feedback!==undefined])
  const [closing,setClosing]=useState<{messageId:string;revision:number}>()
  useNativeBack('popup',!!closing,()=>setClosing(undefined))
  const [error,setError]=useState('')
  const [loadError,setLoadError]=useState('')
  const [saving,setSaving]=useState(false)
  const [version,refresh]=useState(0)
  const [form]=Form.useForm<Editor>()
  const pickerProps=useTaskPicker()
  const roomId=Form.useWatch('roomId',form)
  const agents=(room:Room|undefined)=>room?.participants.filter(p=>p.kind==='agent'&&p.canInvoke!==false)??[]
  const cancel=()=>{if(saving)return;if(editing&&!creating)setEditing(false);else if(feedback!==undefined)setFeedback(undefined);else close()}
  useNativeBack('overlay',true,cancel)
  usePolling(async signal=>{
    if (creating) {
      const available=await api<Room[]>(base+'/rooms')
      if (!signal.aborted) {setRooms(available.filter(room=>agents(room).length));setLoadError('')}
    } else {
      const data=await api<Detail>(path+'/'+id+'?reports=summary')
      if (!signal.aborted) {
        setTask(data)
        setClosing(current=>current && data.status==='unknown' && data.lastMessageId===current.messageId &&
          data.revision===current.revision ? current : undefined)
        setLoadError('')
      }
    }
  },{interval:8000,restartKey:version,enabled:!saving&&(creating?!rooms:!editing&&feedback===undefined&&(!task||['running','unknown'].includes(task.status))),
    pauseWhenHidden:true,backoff:2,onError:e=>{setTask(undefined);setClosing(undefined);setLoadError(message(e))}})
  async function mutate(request:()=>Promise<{id:string}>) {
    if (saving) return
    setSaving(true);setError('')
    try {
      const result=await request()
      setEditing(false);setFeedback(undefined);setTask(undefined);refresh(v=>v+1)
      changed(creating?result.id:id)
    } catch(e) {setError(message(e))} finally {setSaving(false)}
  }
  const save=(data:Editor)=>mutate(()=>api(path+(creating?'':'/'+id),creating?'POST':'PATCH',
    {...data,projectId:data.projectId??null,action:'edit',revision:task?.revision}))
  function send(options:DispatchOptions) {
    if (!task) return
    void mutate(()=>api(base+'/rooms/'+task.roomId+'/messages','POST',{boardTaskId:id,...options,
      content:feedback?.trim()||'开始执行',revision:task.revision,clientMessageId:chatRequestId()}))
  }
  const accepted=task?.status==='accepted'
  const activeChild=task?.messages.at(-1)?.childTasks.some(child=>child.status==='running')
  const taskProject=projects.find(p=>p.id===task?.projectId)
  const actionable=writable&&task&&['todo','review','failed','expired'].includes(task.status)
  const reviewBar=compact && actionable && task?.status==='review' && !editing && feedback===undefined
  const canHandoff=task?.agents.some(agent=>agent.id!==task.agentId||agent.dsh)
  const reviewActions=task && <>
    <Button disabled={saving} onClick={()=>setFeedback('')}>{task.status==='review'?'请求修改':'重新派发'}</Button>
    {canHandoff && <Button disabled={saving} onClick={()=>setFeedback('请接续上一轮工作，按验收标准完成剩余事项。')}>交接或换模型</Button>}
    {task.status==='review' && <Button type="primary" loading={saving} disabled={task.needsDispatch}
      onClick={()=>mutate(()=>api(path+'/'+id,'PATCH',{action:'accept',revision:task.revision}))}>验收通过</Button>}
  </>
  const brief=task && <div className="project-brief"><strong>任务目标</strong><p>{task.goal}</p>
    {task.criteria && <><strong>验收标准</strong><p>{task.criteria}</p></>}
    {task.context && <><strong>长期上下文</strong><p>{task.context}</p></>}
  </div>
  const deliveryFirst=compact && !!task?.messages.length && (task.status==='review'||accepted)
  return <Drawer open title={creating?'新建任务':editing?'编辑任务':'任务详情'} size={compact?'100%':600} onClose={cancel}
    footer={reviewBar?<>{error && <Alert type="error" title={error}/>}<div className="project-review-bar">{reviewActions}</div></>:undefined}
    styles={compact?{close:{width:44,height:44},body:{padding:'16px 18px max(24px, env(safe-area-inset-bottom))'},
      header:{padding:'max(8px, env(safe-area-inset-top)) 12px 8px'}}:undefined}
    extra={!creating&&!editing && <Button type={compact?'text':'default'} aria-label="刷新任务" disabled={saving} icon={<ReloadOutlined/>}
      onClick={()=>{setTask(undefined);setFeedback(undefined);setError('');refresh(v=>v+1)}}/>}>
    <div className="project-detail" data-compact={compact}>
      {(loadError||error) && !reviewBar && <Alert type="error" title={loadError||error} showIcon/>}
      {editing ? <Form layout="vertical" clearOnDestroy form={form} onFinish={save} initialValues={task??{projectId:defaultProject}}>
        <Form.Item name="title" label="标题" rules={[{required:true,whitespace:true}]}><Input maxLength={100} placeholder="输入任务标题"/></Form.Item>
        <Form.Item name="projectId" label="所属项目"><Select {...pickerProps('project')} allowClear placeholder="未分组" options={projectOptions(projects)}/></Form.Item>
        {creating && <>
          {rooms?.length===0 && <Alert type="info" title="请先在 Team 创建含可调用 Agent 的会话。"/>}
          <Form.Item name="roomId" label="Team 会话" rules={[{required:true}]}>
            <Select {...pickerProps('room')} placeholder="选择任务所在的会话" loading={!rooms} options={rooms?.map(r=>({value:r.id,label:r.personalLabel||r.name||agents(r)[0]?.name}))}
              onChange={()=>form.setFieldValue('agentId',undefined)}/>
          </Form.Item>
          <Form.Item name="agentId" label="执行 Agent" rules={[{required:true}]}><Select {...pickerProps('agent')} disabled={!roomId}
            placeholder={roomId?'选择执行任务的 Agent':'请先选择 Team 会话'}
            options={agents(rooms?.find(r=>r.id===roomId)).map(a=>({value:a.id,label:a.name}))}/></Form.Item>
        </>}
        <Form.Item name="goal" label="任务目标" rules={[{required:true,whitespace:true}]}><Input.TextArea disabled={accepted} rows={3} maxLength={2000}/></Form.Item>
        <Form.Item name="criteria" label="验收标准"><Input.TextArea disabled={accepted} rows={2} maxLength={2000}/></Form.Item>
        <Form.Item name="context" label="长期上下文" extra="保存后仅自己可见。派发或请求修改时，以上执行要求会一并发送到 Team 会话。">
          <Input.TextArea disabled={accepted} rows={4} maxLength={2000} placeholder="记录关键决定、限制条件、文件位置等"/>
        </Form.Item>
        <Button type="primary" block={compact} htmlType="submit" loading={saving}>{creating?'保存为待执行':'保存任务'}</Button>
      </Form> : task ? <>
        <Flex justify="space-between" align="center" gap={8} wrap><span><State status={task.status} closedAt={task.closedAt}/>{[task.roomName,task.agentName].filter(Boolean).join(' · ')}</span>
          {writable && <Button type={compact?'text':'default'} icon={compact && <EditOutlined/>} disabled={saving||feedback!==undefined} onClick={()=>setEditing(true)}>编辑任务</Button>}</Flex>
        <h2>{task.title}</h2>
        <small>{taskProject?projectLabel(taskProject):'未分组'} · {task.acceptedAt?'验收于 '+displayDate(task.acceptedAt):'更新于 '+displayDate(task.updatedAt)}</small>
        {deliveryFirst?<details className="project-requirements">
          <summary>任务目标{task.criteria?'与验收标准':''}{task.context?' · 长期上下文':''}</summary>
          {brief}
        </details>:brief}
        {task.needsDispatch && <Alert type="info" showIcon title="当前要求需要重新派发"
          description={task.status==='running'?'正在执行的仍是原要求。请等本轮结束后再派发新要求。':'当前要求与上轮派发内容无法匹配。请核对后重新派发，再验收新交付。'}/>}
        {task.status==='unknown' && <Alert type="warning" showIcon title="有执行结果尚未确认" description={<>
          <p>设备重连后可补报结果。请在 Team 和执行设备上核实进度，避免重复派发。</p>
          {activeChild && <p>仍有成员在执行，请等待其结束后再核实。</p>}
          {writable && !activeChild && task.lastMessageId && <Button disabled={saving} onClick={()=>setClosing({messageId:task.lastMessageId!,revision:task.revision})}>
            核实并结束本轮
          </Button>}
        </>}/>}
        <Modal open={!!closing && task.status==='unknown' && task.lastMessageId===closing.messageId && task.revision===closing.revision}
          title="确认所有执行都已停止？" okText="已核实，结束本轮" cancelText="继续等待"
          okButtonProps={{danger:true}} onCancel={()=>setClosing(undefined)} onOk={()=>{
            if (!closing || !writable) return
            setClosing(undefined)
            void mutate(()=>api(path+'/'+id,'PATCH',{action:'closeUnknown',confirmed:true,...closing}))
          }}>
          此操作不会停止设备上的进程。确认后将取消未开始的分工，不再接收本轮迟到的结果。已交付内容仍可查看，之后可以手动重新派发。
        </Modal>
        {task.messages.length>0 && <TaskHistory key={task.revision+'-'+task.nextBefore} task={task} api={api} base={base}/>}
        {actionable && !reviewBar && <div className="project-actions" ref={revisionForm}>
          {feedback!==undefined && <Input.TextArea aria-label="修改要求" rows={3} value={feedback} disabled={saving} maxLength={2000}
            placeholder="说明需要修改或重新执行的内容" onChange={e=>setFeedback(e.target.value)}/>}
          {task.status==='todo'||feedback!==undefined?
            <DispatchControls task={task} loading={saving} ready={feedback===undefined||!!feedback.trim()} onSend={send} cancel={()=>setFeedback(undefined)}/>:
            <Flex gap={8} wrap>{reviewActions}</Flex>}
        </div>}
      </> : !loadError && !error && <Spin/>}
    </div>
  </Drawer>
}
