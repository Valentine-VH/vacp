import { useState } from 'react'
import { Alert, Button, Drawer, Empty, Flex, Form, Input, Modal, Segmented, Select, Spin, Tag, Typography } from 'antd'
import { EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { useNativeBack } from '@vacp/mobile-ui'
import { MessageMarkdown } from './components/chat/MessageMarkdown'
import { TeamDeliverables } from './components/chat/TeamDeliverables'
import { chatRequestId, type Api, useWorkbench } from './mobile/transport'
import type { TeamMessage } from './mobile/team-room-feed'
import { usePolling } from './usePolling'
import './project-board.css'

export type PendingChat={id:string;group:string;deviceId:string;deviceName:string;title:string}
type Project={id:string;name:string;personal:boolean}
const labels={todo:'待执行',running:'执行中',review:'待验收',accepted:'已验收',failed:'执行失败',expired:'已过期',unknown:'状态未知'}
type Status=keyof typeof labels
type Task={id:string;title:string;projectId:string|null;status:Status;agentId:string;agentName:string|null
  roomName:string|null;roomId:string;revision:number;updatedAt:string;acceptedAt:string|null}
type Detail=Task & {goal:string;context:string;criteria:string;messages:TeamMessage[];projects:Project[]}
type Board={projects:Project[];tasks:Task[]}
type Room={id:string;name:string|null;personalLabel?:string;participants:{kind:string;id:string;name:string;canInvoke?:boolean}[]}
type Editor={projectId?:string|null;roomId:string;agentId:string;title:string;goal:string;criteria?:string;context?:string}
type Props={workspaceId:string;api:Api;writable:boolean;onChat:(chat:PendingChat)=>void}
const problem=(status:Status)=>['failed','expired','unknown'].includes(status)
const pending=(task:Task)=>task.status==='review'||problem(task.status)
const message=(error:unknown)=>error instanceof Error?error.message:'请求失败，请刷新后重试'
const displayDate=(value:string)=>new Date(value).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})
const projectOptions=(projects:Project[])=>projects.map(project=>({value:project.id,label:project.name+(project.personal?'':' · 空间')}))
const boardColumns=['todo','running','review','accepted'] as const
function State({status}:{status:Status}) {
  return <Tag color={problem(status)?'error':status==='review'?'orange':status==='running'?'blue':status==='accepted'?'green':undefined}>{labels[status]}</Tag>
}

export function ProjectBoard({workspaceId,api,writable,onChat}:Props) {
  const root='workspaces/'+workspaceId
  const base=root+'/agent-teams'
  const [board,setBoard]=useState<Board>()
  const [questions,setQuestions]=useState<PendingChat[]>([])
  const [warning,setWarning]=useState('')
  const [error,setError]=useState('')
  const [version,refresh]=useState(0)
  const [view,setView]=useState<'inbox'|'board'>('inbox')
  const [filter,setFilter]=useState('all')
  const [search,setSearch]=useState('')
  const [selected,setSelected]=useState<string>()
  const [project,setProject]=useState<{id?:string;name:string}>()
  const [projectError,setProjectError]=useState('')
  const [saving,setSaving]=useState(false)
  const reload=()=>refresh(v=>v+1)
  useNativeBack('popup',!!project,()=>{if(!saving)setProject(undefined)})
  usePolling(async signal=>{
    const data=await api<Board>(base+'/board')
    if (!signal.aborted) {setBoard(data);setError('')}
  },{interval:10000,pauseWhenHidden:true,restartKey:version,backoff:2,onError:e=>{setError(message(e));setBoard(undefined)}})
  usePolling(async signal=>{
    const data=await api<PendingChat[]>(root+'/dsh-conversations/pending')
    if (!signal.aborted) {setQuestions(data);setWarning('')}
  },{interval:15000,pauseWhenHidden:true,restartKey:version,enabled:writable,backoff:2,
    onError:e=>{setWarning('DSH 待确认列表加载失败 · '+message(e));setQuestions([])}})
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
  const inbox=tasks.filter(pending)
  const filtered=tasks.filter(t=>(filter==='all'||(t.projectId??'none')===filter) &&
    [t.title,t.agentName,t.roomName].join(' ').toLowerCase().includes(search.trim().toLowerCase()))
  function card(task:Task) {
    const name=projects.find(item=>item.id===task.projectId)?.name
    return <button type="button" className="project-item" key={task.id} onClick={()=>setSelected(task.id)}>
      <span><State status={task.status}/><time>{displayDate(task.updatedAt)}</time></span>
      <strong>{task.title}</strong>
      <small>{[name,task.roomName,task.agentName].filter(Boolean).join(' · ')||'Team'}</small>
    </button>
  }
  return <section className="project-board" aria-label="项目与待处理">
    <Flex align="center" justify="space-between" wrap gap={10}>
      <Segmented value={view} onChange={setView} options={[
        {value:'inbox',label:'待我处理 '+(inbox.length+questions.length)},{value:'board',label:'任务看板'}]}/>
      <Flex gap={6} wrap>
        <Button aria-label="刷新项目" icon={<ReloadOutlined/>} onClick={reload}/>
        {writable && <><Button onClick={()=>{setProjectError('');setProject({name:''})}}>新建项目</Button>
          <Button type="primary" icon={<PlusOutlined/>} onClick={()=>setSelected('new')}>新建任务</Button></>}
      </Flex>
    </Flex>
    {error && <Alert type="error" title={error} showIcon/>}
    {!board&&!error && <Spin/>}
    {view==='inbox' ? <>
      <Typography.Text type="secondary">当前工作空间的 DSH 待确认会话，以及我发起的 Team 交付和异常。</Typography.Text>
      {warning && <Alert type="warning" title={warning}/>}
      {(questions.length>0 || inbox.length>0) && <div className="project-inbox">
        {questions.map(q=><button className="project-item" key={q.deviceId+'/'+q.id} onClick={()=>onChat(q)}>
          <span><Tag color="purple">DSH 待确认</Tag>打开会话 →</span><strong>{q.title||'未命名会话'}</strong><small>{q.deviceName}</small>
        </button>)}
        {inbox.map(card)}
      </div>}
      {board && !warning && !questions.length && !inbox.length && <Empty description="暂无待处理事项"/>}
    </> : <>
      <Flex wrap gap={8}>
        <Select aria-label="按项目筛选" style={{width:200}} value={filter} onChange={setFilter}
          options={[{value:'all',label:'全部项目'},{value:'none',label:'未分组'},...projectOptions(projects)]}/>
        {writable && current?.personal && <Button icon={<EditOutlined/>} onClick={()=>{setProjectError('');setProject(current)}}>重命名</Button>}
        <Input.Search placeholder="搜索任务、会话或 Agent" allowClear value={search} onChange={e=>setSearch(e.target.value)} style={{maxWidth:300}}/>
      </Flex>
      <Typography.Text type="secondary">新发给 Team Agent 的任务会自动收录。点击任务可查看交付、调整项目或补充上下文。</Typography.Text>
      <div className="project-columns">{boardColumns.map(status=>{
        const items=filtered.filter(t=>t.status===status||(status==='todo' && problem(t.status)))
        return <div key={status} className="project-lane" data-stage={status}>
          <h3>{status==='todo'?'待执行与异常':labels[status]} <span>{items.length}</span></h3>
          {items.map(card)}{!items.length && <small>暂无任务</small>}
        </div>
      })}</div>
    </>}
    <Modal open={!!project} title={project?.id?'重命名个人项目':'新建个人项目'} confirmLoading={saving}
      okButtonProps={{disabled:!project?.name.trim()}} onOk={saveProject} onCancel={()=>{if(!saving)setProject(undefined)}}>
      {projectError && <Alert type="error" title={projectError}/>}
      <Input aria-label="项目名称" value={project?.name} maxLength={80} placeholder="输入项目名称" onPressEnter={saveProject}
        onChange={e=>setProject({...project,name:e.target.value})}/>
    </Modal>
    {selected && <TaskDrawer key={selected} id={selected} {...{api,base,projects,writable}} defaultProject={current?.id}
      close={()=>setSelected(undefined)} changed={id=>{reload();setSelected(id);if(selected==='new'){setView('board');setSearch('');setFilter('all')}}}/>}
  </section>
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
  const [error,setError]=useState('')
  const [saving,setSaving]=useState(false)
  const [version,refresh]=useState(0)
  const [form]=Form.useForm<Editor>()
  const roomId=Form.useWatch('roomId',form)
  const agents=(room:Room|undefined)=>room?.participants.filter(p=>p.kind==='agent'&&p.canInvoke!==false)??[]
  const cancel=()=>{if(saving)return;if(editing&&!creating)setEditing(false);else if(feedback!==undefined)setFeedback(undefined);else close()}
  useNativeBack('overlay',true,cancel)
  usePolling(async signal=>{
    if (creating) {
      const available=await api<Room[]>(base+'/rooms')
      if (!signal.aborted) setRooms(available.filter(room=>agents(room).length))
    } else {
      const data=await api<Detail>(path+'/'+id)
      if (!signal.aborted) {setTask(data);setError('')}
    }
  },{interval:8000,restartKey:version,enabled:!saving&&(creating?!rooms:!editing&&feedback===undefined&&(!task||['running','unknown'].includes(task.status))),
    pauseWhenHidden:true,backoff:2,onError:e=>{setTask(undefined);setError(message(e))}})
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
  function send() {
    if (!task) return
    void mutate(()=>api(base+'/rooms/'+task.roomId+'/messages','POST',{boardTaskId:id,agentId:task.agentId,
      content:feedback?.trim()||'开始执行',revision:task.revision,clientMessageId:chatRequestId()}))
  }
  const accepted=task?.status==='accepted'
  const actionable=writable&&task&&['todo','review','failed','expired'].includes(task.status)
  return <Drawer open title={creating?'新建任务':editing?'编辑任务':'任务详情'} size={compact?'100%':600} onClose={cancel}
    extra={!creating&&!editing && <Button aria-label="刷新任务" disabled={saving} icon={<ReloadOutlined/>}
      onClick={()=>{setTask(undefined);setFeedback(undefined);setError('');refresh(v=>v+1)}}/>}>
    <div className="project-detail">
      {error && <Alert type="error" title={error} showIcon/>}
      {editing ? <Form layout="vertical" clearOnDestroy form={form} onFinish={save} initialValues={task??{projectId:defaultProject}}>
        <Form.Item name="title" label="标题" rules={[{required:true,whitespace:true}]}><Input maxLength={100}/></Form.Item>
        <Form.Item name="projectId" label="所属项目"><Select allowClear placeholder="未分组" options={projectOptions(projects)}/></Form.Item>
        {creating && <>
          {rooms?.length===0 && <Alert type="info" title="请先在 Team 创建含可调用 Agent 的会话。"/>}
          <Form.Item name="roomId" label="Team 会话" rules={[{required:true}]}>
            <Select loading={!rooms} options={rooms?.map(r=>({value:r.id,label:r.personalLabel||r.name||agents(r)[0]?.name}))}
              onChange={()=>form.setFieldValue('agentId',undefined)}/>
          </Form.Item>
          <Form.Item name="agentId" label="执行 Agent" rules={[{required:true}]}><Select disabled={!roomId}
            options={agents(rooms?.find(r=>r.id===roomId)).map(a=>({value:a.id,label:a.name}))}/></Form.Item>
        </>}
        <Form.Item name="goal" label="任务目标" rules={[{required:true,whitespace:true}]}><Input.TextArea disabled={accepted} rows={3} maxLength={2000}/></Form.Item>
        <Form.Item name="criteria" label="验收标准"><Input.TextArea disabled={accepted} rows={2} maxLength={2000}/></Form.Item>
        <Form.Item name="context" label="长期上下文" extra="保存后仅自己可见。派发或请求修改时，以上执行要求会一并发送到 Team 会话。">
          <Input.TextArea disabled={accepted} rows={4} maxLength={2000} placeholder="记录关键决定、限制条件、文件位置等"/>
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={saving}>{creating?'保存为待执行':'保存任务'}</Button>
      </Form> : task ? <>
        <Flex justify="space-between" align="center"><span><State status={task.status}/>{[task.roomName,task.agentName].filter(Boolean).join(' · ')}</span>
          {writable && <Button disabled={saving||feedback!==undefined} onClick={()=>setEditing(true)}>编辑任务</Button>}</Flex>
        <h2>{task.title}</h2>
        <small>{projects.find(p=>p.id===task.projectId)?.name??'未分组'} · {task.acceptedAt?'验收于 '+displayDate(task.acceptedAt):'更新于 '+displayDate(task.updatedAt)}</small>
        <div className="project-brief"><strong>任务目标</strong><p>{task.goal}</p>
          {task.criteria && <><strong>验收标准</strong><p>{task.criteria}</p></>}
          {task.context && <><strong>长期上下文</strong><p>{task.context}</p></>}
        </div>
        {task.status==='unknown' && <Alert type="warning" title="执行结果尚未确认，请先在 Team 核实，避免重复派发。"/>}
        {task.messages.length>0 && <h3>执行与交付 · 最近 {task.messages.length} 轮</h3>}
        {[...task.messages].reverse().map((m,index)=><details key={m.id} open={index===0} className="project-round">
          <summary>{m.agentName} · {displayDate(m.createdAt)}</summary>
          <details><summary>查看派发内容</summary><p>{m.body}</p></details>
          {m.agentProcess?.length ? <details><summary>执行过程</summary>{m.agentProcess.map((step,i)=>
            <p key={i}>{step.kind==='thinking'?'模型推理':(step.kind==='tool'?'调用工具 · ':'')+step.text}</p>)}</details>:null}
          <TeamDeliverables delivery={{files:m.files?.filter(file=>file.taskId===m.taskId)??[],path:base+'/rooms/'+task.roomId+'/files'}}>
            <MessageMarkdown text={m.agentReply||m.agentDraft||'尚无回复'} live={false} collectLinks={false}/>
          </TeamDeliverables>
          {m.childTasks.map(c=><details key={c.id}><summary>{c.agentName} · {c.status==='succeeded'?'已完成':labels[c.status as Status]??'等待执行'}</summary>
            <TeamDeliverables delivery={{files:m.files?.filter(file=>file.taskId===c.id)??[],path:base+'/rooms/'+task.roomId+'/files'}}>
              <p>{c.result||c.draft||c.input}</p>
            </TeamDeliverables></details>)}
        </details>)}
        {actionable && <div className="project-actions">
          {feedback!==undefined && <Input.TextArea aria-label="修改要求" rows={3} value={feedback} disabled={saving} maxLength={2000}
            placeholder="说明需要修改或重新执行的内容" onChange={e=>setFeedback(e.target.value)}/>}
          <small>派发时，原 Team 会话中的成员将看到目标、验收标准、长期上下文和本次要求。合计限 2000 字符，附件不会重新发送。</small>
          <Flex gap={8} wrap>
            {task.status==='todo'?<Button type="primary" loading={saving} onClick={send}>派发给 Agent</Button>:
              feedback!==undefined?<><Button type="primary" loading={saving} disabled={!feedback.trim()} onClick={send}>发送要求并重新派发</Button>
                <Button disabled={saving} onClick={()=>setFeedback(undefined)}>取消</Button></>:
              <><Button disabled={saving} onClick={()=>setFeedback('')}>{task.status==='review'?'请求修改':'重新派发'}</Button>
                {task.status==='review' && <Button type="primary" loading={saving}
                  onClick={()=>mutate(()=>api(path+'/'+id,'PATCH',{action:'accept',revision:task.revision}))}>验收通过</Button>}</>}
          </Flex>
        </div>}
      </> : !error && <Spin/>}
    </div>
  </Drawer>
}
