import { useState } from 'react'
import { Alert, Button, Checkbox, Flex, Input, Select, Tag, Typography } from 'antd'
import { BranchesOutlined, ForkOutlined } from '@ant-design/icons'
import { useNativeBack } from '@vacp/mobile-ui'
import { useWorkbench } from './mobile/transport'
import { TeamDeliverables } from './components/chat/TeamDeliverables'
import type { TeamMessage } from './mobile/team-room-feed'
import { parallelChoices, previousDispatch, type DispatchTask, type GitReport, type HistoryInfo, type Report } from './task-dispatch'

export type { ExecutionInfo } from './task-dispatch'
export type DispatchOptions={agentId:string;handoff:boolean;modelAlias?:string;gitMode?:string;parallel?:{agentId:string;instruction:string}[]}

export function useTaskPicker() {
  const {compact}=useWorkbench()
  const [active,setActive]=useState<string>()
  useNativeBack('popup',compact && !!active,()=>setActive(undefined))
  return (name:string)=>compact ? {
    open:active===name,onOpenChange:(open:boolean)=>setActive(current=>open?name:current===name?undefined:current),
  } : {}
}

export function DispatchControls({task,loading,ready,onSend,cancel}:{
  task:DispatchTask
  loading:boolean;ready:boolean;onSend:(options:DispatchOptions)=>void;cancel:()=>void
}) {
  const [previous]=useState(()=>previousDispatch(task))
  const picker=useTaskPicker()
  const [agentId,setAgent]=useState(task.agentId)
  const [model,setModel]=useState(previous.model)
  const [mode,setMode]=useState<string>(previous.mode)
  const [peers,setPeers]=useState(previous.peers)
  const [instructions,setInstructions]=useState(previous.instructions)
  const [confirmed,setConfirmed]=useState(false)
  const selected=task.agents.find(agent=>agent.id===agentId)
  const handoff=task.agentId!==agentId
  const choices=parallelChoices(task.agents,selected)
  const parallel=mode==='parallel'?[agentId,...peers].map(id=>({agentId:id,instruction:instructions[id]?.trim()??''})):undefined
  const gitMode=parallel?'worktree':mode==='off'?undefined:mode
  const defaultAlias=task.models.find(m=>m.isDefault)?.alias
  const retry=task.status!=='todo'
  const leavingTree=!!selected && previous.isolated && gitMode!=='worktree'
  const valid=ready && !!selected && (!leavingTree || confirmed) && (!parallel || (parallel.length>=2 && parallel.every(p=>p.instruction)))
  function changeAgent(id:string) {
    const agent=task.agents.find(a=>a.id===id)
    setAgent(id)
    setConfirmed(false)
    setPeers(id===task.agentId?previous.peers:[])
    setMode(id===task.agentId?previous.mode:previous.isolated && agent?.ownDevice?'worktree':'off')
  }
  return <>
    {previous.last && <div className="project-brief">
      <strong>上轮执行</strong> · {previous.last.agentName||'原执行者'}{previous.last.modelAlias && ' · '+previous.last.modelAlias}
      {previous.workers.map(({name,branch},i)=><div key={i}>{name} · {branch
        ? <Typography.Text copyable code>{branch}</Typography.Text> : '独立工作树，未收到分支信息'}</div>)}
    </div>}
    <div className="dispatch-fields">
      <label>执行 Agent
        <Select {...picker('agent')} aria-label="执行 Agent" disabled={loading} value={selected?.id} placeholder="请重新选择执行者"
          options={task.agents.map(a=>({label:a.name+(a.online?'':' · 离线'),value:a.id}))}
          onChange={changeAgent}/>
      </label>
      {selected?.dsh && <label>本轮模型
        <Select {...picker('model')} aria-label="本轮模型" disabled={loading} value={model??''} onChange={setModel}
          options={[{value:'',label:defaultAlias?'默认 · '+defaultAlias:'设备默认'},...task.models.map(m=>({value:m.alias,label:m.alias}))]}/>
      </label>}
    </div>
    {selected?.dsh && task.requestedModel && !previous.model && !model && <Alert type="warning" showIcon
      title="上轮模型已不可用" description="本轮已选默认模型，可手动改选其他模型。"/>}
    {handoff && previous.last && <Alert type="warning" showIcon title="将任务交给新成员" description="新成员将收到本次要求、长期上下文和上次回复的前 3000 字。原执行者的本地改动和附件不会迁移。"/>}
    {!handoff && previous.missingPeers && <Alert type="warning" showIcon title="部分并行成员已不可用" description="请核对本轮执行者和分工，未参与的工作树会保留在设备上。"/>}
    {leavingTree && <Alert type="warning" showIcon title="本轮将离开独立工作树" description={<>
      <p>本轮可能直接修改房间目录，无法接续原工作树中尚未合并的改动。</p>
      <Checkbox disabled={loading} checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}>确认本轮不使用独立工作树</Checkbox>
    </>}/>}
    {selected?.ownDevice && <>
      <label className="dispatch-mode">工作目录
        <Select {...picker('mode')} aria-label="工作目录" value={mode} disabled={loading} onChange={value=>{setMode(value);setConfirmed(false)}}
          options={[{label:'常规执行',value:'off'},{label:'原目录执行并记录 Git 差异',value:'diff'},
            {label:'独立 Git 工作树',value:'worktree'},
            ...(choices.length && selected.duty!=='reviewer'?[{label:'多 Agent 并行开发',value:'parallel'}]:[])]}/>
      </label>
      {gitMode && <Alert type="warning" showIcon title="将文件名和代码差异保存到 VACP"
        description={'需要 DSH 插件构建 38 及以上，Team 工作目录须是已有提交的 Git 仓库。请先确认改动不含敏感信息。'+
          (gitMode==='worktree'?'每位成员使用独立分支，首次从 HEAD 开始，再次派发沿用原工作树。验收不会合并分支。':'原目录会被直接修改。')}/>}
      {parallel && <>
        <Select {...picker('peers')} aria-label="并行成员" mode="multiple" disabled={loading} placeholder="再选 1 至 3 名同设备成员" maxCount={3}
          value={peers} onChange={setPeers} options={choices.map(a=>({value:a.id,label:a.name}))}/>
        {parallel.map(p=><label className="dispatch-mode" key={p.agentId}>{task.agents.find(a=>a.id===p.agentId)?.name} · 分工
          <Input.TextArea disabled={loading} value={instructions[p.agentId]} autoSize={{minRows:2,maxRows:5}} maxLength={500}
            placeholder="说明负责的文件和交付目标" onChange={e=>setInstructions({...instructions,[p.agentId]:e.target.value})}/>
        </label>)}
        <small>各成员同时执行。成员结束后，主执行者以只读权限汇总结果。</small>
      </>}
    </>}
    <small>原 Team 会话中的成员可查看任务要求和交付。每人收到的目标、验收标准、上下文、修改要求和分工合计限 2000 字符。附件不会重新发送。</small>
    <Flex gap={8} wrap>
      <Button type="primary" loading={loading} disabled={!valid} onClick={()=>onSend({agentId,handoff,modelAlias:selected?.dsh && model || undefined,gitMode,parallel})}>
        {parallel?'开始并行开发':handoff?'交接并派发':retry?'发送要求并重新派发':'派发给 Agent'}
      </Button>
      {retry && <Button disabled={loading} onClick={cancel}>取消</Button>}
    </Flex>
  </>
}

const states:Record<string,string>={running:'执行中',waiting:'等待成员',queued:'排队中',offline:'等待上线',succeeded:'已完成',
  unknown:'结果待确认',failed:'失败',expired:'超时'}
function ExecutionNode({name,model,status}:{name:string;model?:string|null;status?:string|null}) {
  const error=['failed','expired','unknown'].includes(status??'')
  return <span className="execution-node"><strong>{name}</strong>
    {model && <small>{model}</small>}<Tag color={error?'error':status==='succeeded'?'green':'blue'}>{states[status??'']??'待确认'}</Tag>
  </span>
}

function UnconfirmedProgress({id,draft}:{id:string;draft?:string|null}) {
  return <div>
    <small>执行 ID　<Typography.Text code copyable>{id}</Typography.Text></small>
    {draft && <details><summary>失联前的草稿 · 尚未交付</summary><p>{draft}</p></details>}
  </div>
}

function GitChanges({entry,loadReport}:{entry?:Report;loadReport:HistoryInfo['loadReport']}) {
  const [loaded,setLoaded]=useState<GitReport>()
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  if (!entry?.mode) return null
  const data=entry.report
  if (!data) return <small>尚无 Git 报告</small>
  const count=data.files?data.files.length:data.fileCount
  const files=data.files??loaded?.files
  async function expand() {
    if (files || !count || loading || !entry) return
    setLoading(true)
    setError('')
    try {setLoaded(await loadReport(entry.id))}
    catch(e) {setError(e instanceof Error?e.message:'获取 Git 差异失败')}
    finally {setLoading(false)}
  }
  return <div className="execution-git">
    {data.branch && <Typography.Text copyable={{text:data.branch}} code><BranchesOutlined/> {data.branch}</Typography.Text>}
    <details onToggle={event=>{if(event.currentTarget.open) void expand()}}><summary>文件变更 · {count}　Git Diff</summary>
      <small>本轮基线 {data.base.slice(0,8)}{data.head && data.head!==data.base?' → '+data.head.slice(0,8):''}</small>
      {loading && <small>正在加载文件变更…</small>}
      {error && <Alert type="error" title={error} action={<Button onClick={expand} size="small">重试</Button>}/>}
      {files?.map((file,i)=><details key={file.name+i}>
        <summary><Tag color={file.status==='added'?'green':file.status==='deleted'?'red':'blue'}>
          {{added:'新增',deleted:'删除',modified:'修改'}[file.status]}</Tag>{file.name}</summary>
        {file.diff?<pre>{file.diff.split('\n').map((line,index)=><span key={index} data-prefix={line[0]}>{line+'\n'}</span>)}</pre>
          :<small>二进制文件或无可显示文本</small>}
      </details>)}
    </details>
    {!!data.skipped && <small>已跳过 {data.skipped} 项，可能是敏感文件、大文件或链接。</small>}
    {(data.incomplete||data.truncated) && <small>报告不完整，请在设备上核对完整差异。</small>}
  </div>
}

export function TaskTopology({m,info,previous,path}:{m:TeamMessage;info:HistoryInfo;previous?:TeamMessage;path:string}) {
  const entry=info.reports.find(item=>item.id===m.taskId)
  return <div className="execution-tree">
    {m.handoffFrom && <small>{previous?.agentName||'原执行者'} → 交接给 {m.agentName}</small>}
    <div className="execution-root"><ForkOutlined/>
      <ExecutionNode name={(m.agentName||'Agent')+(entry?.parallel?' · 汇总':'')} model={m.modelAlias} status={m.agentStatus}/></div>
    {m.agentStatus==='unknown' && m.taskId && <UnconfirmedProgress id={m.taskId} draft={m.agentDraft}/>}
    <GitChanges entry={entry} loadReport={info.loadReport}/>
    {m.childTasks.map(c=><div key={c.id} className="execution-child">
      <ExecutionNode name={c.agentName} model={c.modelAlias} status={c.status}/>
      {c.status==='unknown' && <UnconfirmedProgress id={c.id} draft={c.draft}/>}
      <GitChanges entry={info.reports.find(item=>item.id===c.id)} loadReport={info.loadReport}/>
      <details><summary>分工与交付</summary><p>{c.input}</p>
        <TeamDeliverables delivery={{files:m.files?.filter(file=>file.taskId===c.id)??[],path}}>
          <p>{c.result||(c.status==='unknown'?'执行结果待核实':c.draft||'尚无回复')}</p>
        </TeamDeliverables>
      </details></div>)}
  </div>
}

export function FileVersions({messages,path,totalRounds}:{messages:TeamMessage[];path:string;totalRounds:number}) {
  const [selected,select]=useState<string>()
  const picker=useTaskPicker()
  const offset=totalRounds-messages.length
  const files=messages.flatMap((m,index)=>(m.files??[]).filter(f=>f.taskId).map(file=>({file,round:offset+index+1,
    agent:file.taskId===m.taskId?m.agentName:m.childTasks.find(c=>c.id===file.taskId)?.agentName})))
  if (!files.length) return null
  const names=[...new Set(files.map(f=>f.file.name))]
  const current=names.find(name=>name===selected)??names[0]
  const versions=files.filter(f=>f.file.name===current)
  return <details className="project-round">
    <summary>交付文件 · {offset>0 && '已加载 '}{names.length} 个文件 · {files.length} 个版本</summary>
    <Select {...picker('file')} aria-label="交付文件" style={{width:'100%'}} value={current} onChange={select} options={names.map(name=>({label:name,value:name}))}/>
    {[...versions].reverse().map(({file,round,agent},i)=><details key={file.id}>
      <summary>{offset===0 && 'v'+(versions.length-i)+' · '}第 {round} 轮 · {agent} · {file.expired?'已过期':file.bytes+' B'}</summary>
      <TeamDeliverables delivery={{files:[file],path}}>{null}</TeamDeliverables>
    </details>)}
  </details>
}
