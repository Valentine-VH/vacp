import { memo, useState } from 'react'
import { BulbOutlined, CheckCircleOutlined, ClockCircleOutlined, CodeOutlined, DownOutlined, EditOutlined,
  FileTextOutlined, LoadingOutlined, RobotOutlined, SearchOutlined, ToolOutlined, WarningOutlined } from '@ant-design/icons'
import { StepClock } from './StepClock'
import { groupActivities, type Activity } from './execution-timeline'
import './execution-timeline.css'

const icons={read:FileTextOutlined,search:SearchOutlined,command:CodeOutlined,agent:RobotOutlined,thinking:BulbOutlined,
  tool:ToolOutlined,progress:FileTextOutlined,edit:EditOutlined,wait:ClockCircleOutlined,compaction:ClockCircleOutlined}

function ActivityRow({group,current}:{group:Activity[];current:boolean}){
  const [expanded,setExpanded]=useState(false)
  const item=group.at(-1)!
  const Icon=icons[item.kind]
  const line=<><Icon aria-hidden/><span>{item.title}{group.length>1?' × '+group.length:''}</span>
    {item.detail && item.kind!=='thinking' && <span className="et-detail">{item.detail.slice(0,160)}</span>}
    {item.status==='error' && <b>失败</b>}
    {group.length===1 && item.duration!=null && <time>{(item.duration/1000).toFixed(1)}s</time>}</>
  return <li data-current={current} data-error={item.status==='error'}>
    {item.detail || group.length>1 ? <details onToggle={event=>setExpanded(event.currentTarget.open)}><summary>{line}<DownOutlined aria-hidden/></summary>
      {expanded && group.map(step=><pre key={step.seq}>{step.detail||step.title}</pre>)}</details> : <div>{line}</div>}
  </li>
}

export const ExecutionTimeline=memo(function ExecutionTimeline({events,running,waiting,paused,start,end,outcome}:{
  events:Activity[];running:boolean;waiting?:boolean;paused?:boolean;start?:number;end?:number;outcome?:string
}){
  const live=running || !!waiting || !!paused
  const [choice,choose]=useState<{live:boolean;open:boolean}>()
  const open=choice?.live===live?choice.open:live
  const latest=events.filter(event=>event.status==='loading').at(-1)??events.at(-1)
  const counts=new Map<string,number>()
  if(!live)for(const event of events){
    if(event.kind!=='thinking' && event.kind!=='progress')counts.set(event.title,(counts.get(event.title)??0)+1)
  }
  const totals=[...counts].map(([title,n])=>title+' × '+n).join(' · ')
  const errors=events.filter(event=>event.status==='error').length
  const failed=outcome==='error' || outcome==='failed'
  const done=outcome==='completed' || outcome==='succeeded'
  const stopped=['canceled','cancelled','aborted','stopped'].includes(outcome??'')
  const heading=waiting?'等待确认':paused?'等待重新连接':running?
    (latest?.kind==='progress'?latest.detail?.slice(0,90):
      latest?.status==='success' || latest?.status==='error'?'正在处理':
      latest?.kind==='thinking'?'正在思考':latest?'正在'+latest.title:'正在处理'):
    failed?'执行失败':stopped?'已停止':outcome==='max-tokens'?'达到输出上限':done?'已完成':'执行过程'
  const groups=open?groupActivities(events):[]
  const [all,expand]=useState(false)
  const omit=live && !all?Math.max(0,groups.length-5):0
  const Icon=waiting || paused?ClockCircleOutlined:running?LoadingOutlined:failed?WarningOutlined:done?CheckCircleOutlined:ClockCircleOutlined
  return <section className="vacp-timeline" data-live={live}>
    <button type="button" disabled={!events.length} aria-expanded={open && !!events.length} onClick={()=>choose({live,open:!open})}>
      <Icon aria-hidden/><strong>{heading}</strong>
      {!!events.length && <span>{events.length} 步</span>}
      {!!errors && <b>{errors} 次失败</b>}
      {!paused && <StepClock running={running} start={start} end={end}/>}
      {!!events.length && <DownOutlined aria-hidden/>}
    </button>
    {!open && totals && <div className="et-totals" title={totals}>{totals}</div>}
    {open && omit>0 && <button className="et-more" type="button" onClick={()=>expand(true)}>展开更早的 {omit} 组步骤</button>}
    {open && !!groups.length && <ol>{groups.slice(omit).map(group=>
      <ActivityRow key={group[0].kind+group[0].seq} group={group} current={running && group.includes(latest!)}/>)}</ol>}
  </section>
})
