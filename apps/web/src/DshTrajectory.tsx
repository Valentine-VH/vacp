import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Empty, Flex, Input, Segmented, Select, Spin, Tag, Typography } from 'antd'
import type { Api } from './mobile/transport'
import { layoutTraceTime, occupiedTime } from './dsh-trajectory-time'
import { agentEvents, lanes, timedRows, toTraceRows, type Lane, type TimedRow, type TraceEntry, type TraceMessage, type TraceRow } from './dsh-trajectory'
import type { SubagentCatalog } from './dsh-subagents'
import { toolDiagnostics } from './tool-diagnostics'

export { toTraceRows, type TraceEntry } from './dsh-trajectory'

const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})
const preciseClock=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3,hour12:false})
export const elapsed=(ms:number)=>ms<1000?Math.round(ms)+' ms':(ms/1000).toFixed(ms<10000?2:1)+' s'

function spanTime(ms:number) {
  if (ms<60000) return elapsed(ms)
  const seconds=Math.round(ms/1000)
  return Math.floor(seconds/60)+'分'+(seconds%60)+'秒'
}

function spanName(row:TimedRow) {
  if (row.lane==='turn' && row.turn!==undefined) return '第 '+row.turn+' 轮'
  if (row.lane==='wait') return '等待消息'
  return row.name??row.label
}

function TimedLanes({rows,visible,selected,onSelect}:{
  rows:TimedRow[];visible:TimedRow[];selected?:number;onSelect:(seq:number)=>void
}) {
  const {width,labels,intervals,ruler}=useMemo(()=>layoutTraceTime(rows),[rows])
  const percent=(offset:number)=>offset/width*100+'%'
  return <div className="dsh-trajectory-map dsh-time-map" role="group" aria-label="处理耗时泳道">
    <div className="dsh-time-axis">
      <span className="dsh-trajectory-lane dsh-trajectory-lane-head">用时</span>
      <div className="dsh-time-track dsh-time-ticks">
        {ruler.map(({ms,offset})=><span key={ms} style={{left:percent(offset)}}>{ms===0?'0 s':spanTime(ms)}</span>)}
      </div>
      {lanes.map(lane=>{
        const events=visible.filter(row=>row.lane===lane.id).sort((a,b)=>a.startTime-b.startTime || a.seq-b.seq)
        if (!events.length) return null
        const tracks:number[]=[]
        const segments=events.map(row=>{
          const {start,end}=intervals.get(row.seq)!
          const free=tracks.findIndex(last=>last<=row.startTime)
          const track=free<0?tracks.length:free
          tracks[track]=row.time
          return {row,start,end,track,first:free<0}
        })
        return <Fragment key={lane.id}>
          <span className="dsh-trajectory-lane dsh-time-name" data-lane={lane.id}>
            <span><i/>{lane.label}</span>
            <strong>{spanTime(occupiedTime(events))}</strong>
          </span>
          <div className="dsh-time-track" style={{height:tracks.length*28+14}}>
            {labels.map(label=><i key={label.offset} className="dsh-time-boundary"
              aria-hidden style={{left:percent(label.offset)}}/>)}
            {segments.map(({row,start,end,track,first})=>{
              const title=spanName(row)+' · '+spanTime(row.duration)+(row.live?' · 进行中':'')
              // On narrow screens label short runs in empty space, without
              // stretching the measured bar or covering a neighbouring run.
              const outside=lane.id!=='subagent'?undefined:tracks[track]===row.time && end<width*.6?'after':
                first && start>width*.4?'before':undefined
              return <button key={row.seq} type="button"
                className="dsh-trajectory-marker dsh-time-marker" data-lane={lane.id}
                data-failed={row.result==='error' || undefined}
                style={{left:percent(start),width:percent(end-start),top:track*28+9}}
                aria-pressed={selected===row.seq} aria-label={title} title={title} onClick={()=>onSelect(row.seq)}>
                <span data-outside={outside}>{spanName(row)}</span>
              </button>
            })}
          </div>
        </Fragment>
      })}
    </div>
  </div>
}

function TimeDetails({rows,visible,selected,onSelect}:{
  rows:TimedRow[];visible:TimedRow[];selected?:number;onSelect:(seq?:number)=>void
}) {
  const records=useRef<HTMLUListElement>(null)
  function focus(seq:number) {
    onSelect(seq)
    records.current?.querySelector('[data-seq="'+seq+'"]')?.scrollIntoView({block:'nearest'})
  }
  return <>
    <TimedLanes rows={rows} visible={visible} selected={selected} onSelect={focus}/>
    <div className="dsh-time-caption">轮间空闲已省略，同一泳道内并行的时间只计一次。
      {visible.some(row=>row.lane==='wait') && '等待消息不计入工具耗时。'}</div>
    <div className="dsh-time-section"><strong>耗时明细</strong><span>从长到短 · {visible.length} 项</span></div>
    <ul ref={records} className="dsh-trajectory-records dsh-time-records" aria-label="耗时明细">
      {visible.map(row=><li key={row.seq} data-seq={row.seq} data-selected={row.seq===selected || undefined}>
        <button type="button" onClick={()=>onSelect(selected===row.seq?undefined:row.seq)} aria-expanded={row.seq===selected}>
          <span className="dsh-time-record-title" data-lane={row.lane}>
            <strong>{row.label}</strong>
            {row.name && row.lane!=='wait' && <span title={row.name}>{row.name}</span>}
            {row.live && <Tag color="blue">进行中</Tag>}
            {row.result==='error' && <Tag color="red">失败</Tag>}
            {['canceled','cancelled','aborted'].includes(row.result??'') && <Tag>已取消</Tag>}
          </span>
          <strong className="dsh-time-value" title={row.duration+' ms'}>{spanTime(row.duration)}</strong>
          <span className="dsh-trajectory-clock">
            <span>{clock.format(row.startTime)} – {clock.format(row.time)}</span>
            {row.turn!==undefined && <span> · 第 {row.turn} 轮{row.step!==undefined && ' / '+row.step+' 步'}</span>}
            {row.includesPreparation && <span> · 含请求准备</span>}
          </span>
          {row.detail && <span className="dsh-trajectory-preview" title={row.detail}>{row.detail}</span>}
          {selected===row.seq && <span className="dsh-time-content">
            {preciseClock.format(row.startTime)} – {preciseClock.format(row.time)} · {row.duration} ms
          </span>}
          {selected===row.seq && row.lane==='wait' && <span className="dsh-time-content">
            等待智能体消息、任务完成通知或用户输入，也可能超时返回。该时段不计入工具耗时。
          </span>}
          {selected===row.seq && row.text && <span className="dsh-time-content">{row.text}</span>}
        </button>
      </li>)}
    </ul>
  </>
}

function ToolHistory({rows}:{rows:TraceRow[]}) {
  const {runs,summary}=toolDiagnostics(rows)
  const [filter,setFilter]=useState<string>()
  const name=filter && summary.has(filter) ? filter : undefined
  if (!runs.length) return <Empty description="当前轨迹没有工具调用"/>
  return <>
    <Flex wrap gap={6}>
      {[...summary].map(([key,count])=><button key={key} className="tool-count" aria-pressed={name===key}
        onClick={()=>setFilter(name===key?undefined:key)}>
        <strong>{key}</strong> {count.total} 次 · 成功 {count.completed} · 失败 {count.failed}
      </button>)}
    </Flex>
    <div className="tool-history">
      {runs.reverse().filter(run=>!name || run.name===name).map(run=><details key={run.seq}>
        <summary>
          <strong>{run.name}</strong> · {clock.format(run.time)}
          {run.duration!==undefined && ' · '+elapsed(run.duration)}
          {run.result==='error' ? <Tag color="red">{run.streak>=3?'连续失败 '+run.streak+' 次':'失败'}</Tag>
            : run.result==='completed'?<Tag color="green">成功</Tag>:<Tag>暂无结果</Tag>}
          {run.error && <Typography.Text type="danger">{run.error}</Typography.Text>}
        </summary>
        {run.input && <div>调用摘要　{run.input}</div>}
        {run.turn!==undefined && <div>第 {run.turn} 轮</div>}
        <div>事件 #{run.seq}　{run.callId}</div>
      </details>)}
    </div>
  </>
}

const fileOps={read:'读取',write:'写入',edit:'修改',create:'创建',delete:'删除',move:'移动'}
type FileChanges={truncated:boolean;files:{seq:number;path:string;op:keyof typeof fileOps;state:string;hunks:{before:string;after:string}[]}[]}
function SessionChanges({api,path}:{api:Api;path:string}) {
  const [data,setData]=useState<FileChanges>()
  const [error,setError]=useState('')
  const [revision,reload]=useState(0)
  useEffect(()=>{
    let current=true
    setData(undefined);setError('')
    void api<FileChanges>(path).then(result=>{if(current)setData(result)}).catch(e=>{if(current)setError(e instanceof Error?e.message:'读取失败')})
    return ()=>{current=false}
  },[api,path,revision])
  return <Flex vertical gap={10} className="tool-history">
    <Flex align="center" gap={8} wrap>
      <Typography.Text type="secondary">DSH 最近记录的文件操作 · 仅设备所有者可见</Typography.Text>
      <Button size="small" onClick={()=>reload(v=>v+1)}>刷新变更</Button>
    </Flex>
    {error?<Alert type="error" title={error}/>:!data?<Spin/>:!data.files.length?<Empty description="暂无文件操作"/>:
      data.files.map((item,index)=><details key={item.seq+'-'+index}>
        <summary><Tag color={item.state==='failed'?'error':item.op==='read'?'default':'blue'}>{fileOps[item.op]}</Tag>
          <strong>{item.path}</strong> · #{item.seq} {item.state==='failed'?'失败':item.state==='pending'?'暂无结果':''}</summary>
        {!item.hunks.length && <div>此操作没有可预览的修改片段。</div>}
        {item.hunks.map((h,i)=><div key={i} className="session-change">
          <span>修改前</span><pre>{h.before||'（空）'}</pre><span>修改后</span><pre>{h.after||'（空）'}</pre>
        </div>)}
      </details>)}
    {data?.truncated && <Typography.Text type="secondary">仅展示近期操作和部分片段，完整记录请在 DSH 查看。</Typography.Text>}
  </Flex>
}

export function DshTrajectory({trace,messages,toolsFirst,api,changesPath,catalog,running,connected=true}:{
  trace:TraceEntry[];messages:TraceMessage[];toolsFirst?:boolean;api:Api;changesPath?:string
  catalog?:Pick<SubagentCatalog,'items'|'measuredAt'|'receivedAt'>;running?:boolean;connected?:boolean
}) {
  const [query,setQuery]=useState('')
  const [lane,setLane]=useState<Lane>()
  const [selected,setSelected]=useState<number>()
  const [view,setView]=useState<'sequence'|'time'|'tools'|'files'>(toolsFirst?'tools':'time')
  const [round,setRound]=useState<number>()
  const nativeRows=useMemo(()=>toTraceRows(trace,messages),[trace,messages])
  const [clockNow,setClockNow]=useState(Date.now)
  const advancing=connected && (running || catalog?.items.some(item=>item.runs?.some(run=>run.live)))
  useEffect(()=>{
    if (!advancing || view!=='time') return
    setClockNow(Date.now())
    const timer=setInterval(()=>setClockNow(Date.now()),1000)
    return ()=>clearInterval(timer)
  },[advancing,view])
  const now=catalog?.measuredAt!==undefined ? catalog.measuredAt+Math.max(0,clockNow-(catalog.receivedAt??clockNow)) : undefined
  const rounds=[...new Set(nativeRows.flatMap(row=>row.turn===undefined?[]:[row.turn]))].sort((a,b)=>b-a)
  const activeRound=round!==undefined && rounds.includes(round)?round:undefined
  const filterRound=view==='sequence'?undefined:activeRound
  const agentRows=view==='tools'?[]:agentEvents(nativeRows,catalog?.items??[],now,filterRound)
  const rows:TraceRow[]=agentRows.length ? [...nativeRows,...agentRows].sort((a,b)=>a.time-b.time) : nativeRows
  const scoped=filterRound===undefined?rows:rows.filter(row=>row.turn===filterRound)
  const spans=timedRows(rows,now,running).filter(row=>filterRound===undefined || row.turn===filterRound)
  const options=lanes.filter(item=>(view==='time'?spans:rows).some(row=>row.lane===item.id))
  const activeLane=options.some(item=>item.id===lane)?lane:undefined
  const search=query.trim().toLowerCase()
  const matches=(row:TraceRow|TimedRow)=>(!activeLane || row.lane===activeLane) &&
    (!search || [row.label,row.name,row.text,row.detail,row.turn,'eventNames' in row ? row.eventNames : '']
      .some(value=>String(value??'').toLowerCase().includes(search)))
  const visible=scoped.filter(matches)
  const measured=spans.filter(matches)
  const rowElements=useRef(new Map<number,HTMLLIElement>())

  function focus(seq:number) {
    setSelected(seq)
    rowElements.current.get(seq)?.scrollIntoView({block:'nearest',inline:'nearest'})
  }

  return <Flex vertical gap={12}>
    <Flex gap={8} wrap>
      <Segmented size="small" aria-label="轨迹视图" value={view} onChange={setView}
        options={[{value:'tools',label:'工具诊断'},...(changesPath?[{value:'files' as const,label:'文件变更'}]:[]),{value:'sequence',label:'按事件'},{value:'time',label:'按耗时'}]}/>
      {view!=='files' && view!=='sequence' && rounds.length>0 && <Select<number|'all'> size="small" aria-label="选择轮次" value={activeRound??'all'}
        onChange={value=>setRound(value==='all'?undefined:value)}
        options={[{value:'all',label:'全部轮次'},...rounds.map(value=>({value,label:'第 '+value+' 轮'}))]}/>}
      {view!=='files' && view!=='tools' && <><Select allowClear size="small" aria-label="筛选轨迹泳道" placeholder="全部泳道" style={{minWidth:112}}
        value={activeLane} onChange={setLane} options={options.map(item=>({label:item.label,value:item.id}))}/>
      <Input allowClear size="small" aria-label="搜索轨迹" placeholder="搜索事件、模型、工具或消息"
        value={query} onChange={event=>setQuery(event.target.value)} style={{width:240,maxWidth:'100%'}}/></>}
    </Flex>
    {view==='time' && catalog?.items.some(item=>item.status==='completed' && !item.runs?.length) &&
      <Typography.Text type="secondary">部分子 Agent 缺少起止记录，仅显示已确认的执行区间。</Typography.Text>}
    {view==='files' && changesPath?<SessionChanges api={api} path={changesPath}/>:view==='tools' ? <ToolHistory rows={scoped}/> :
      view==='time' ? measured.length ?
        <TimeDetails rows={spans} visible={measured} selected={selected} onSelect={setSelected}/> :
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={!rows.length?'暂无执行记录':
          spans.length?'没有匹配的耗时区间':'当前记录缺少成对的起止事件，暂时无法计算耗时'}>
          {!!rows.length && <Button size="small" onClick={()=>{setView('sequence');setLane(undefined);setQuery('')}}>按事件查看</Button>}
        </Empty> :
      visible.length ? <>
      <div className="dsh-trajectory-map" aria-label="执行泳道">
        <div className="dsh-trajectory-axis" style={{gridTemplateColumns:`84px repeat(${visible.length}, 23px)`,
          gridTemplateRows:`22px repeat(${options.length},24px)`}}>
          <span className="dsh-trajectory-lane dsh-trajectory-lane-head" style={{gridRow:1}}>事件顺序</span>
          {options.map((item,index)=><span className="dsh-trajectory-lane" key={item.id} style={{gridRow:index+2}}>
            <i data-lane={item.id}/>{item.label}
          </span>)}
          {visible.map((row,index)=>{
            const gridColumn=index+2
            const boundary=index===0 || row.turn!==visible[index-1]?.turn
            const rowIndex=options.findIndex(item=>item.id===row.lane)+2
            return <div key={row.seq} className="dsh-trajectory-slot" data-boundary={boundary || undefined}
              style={{gridColumn,gridRow:'1 / '+(options.length+2)}}>
              {boundary && row.turn!==undefined && <span className="dsh-trajectory-turn">{row.turn}</span>}
              <button type="button" className="dsh-trajectory-marker" data-lane={row.lane} data-failed={row.result==='error' || undefined}
                style={{gridRow:rowIndex}} aria-label={row.label+(row.name && row.lane!=='wait'?' '+row.name:'')} aria-pressed={selected===row.seq}
                title={row.label+' · '+clock.format(row.time)} onClick={()=>focus(row.seq)}/>
            </div>
          })}
        </div>
      </div>
      <ul className="dsh-trajectory-records" aria-label="轨迹记录">
        {visible.map(row=><li key={row.seq} data-selected={row.seq===selected || undefined}
          ref={node=>{if(node) rowElements.current.set(row.seq,node);else rowElements.current.delete(row.seq)}}>
          <button type="button" onClick={()=>setSelected(row.seq)} aria-pressed={row.seq===selected}>
            <span className="dsh-trajectory-clock">{clock.format(row.time)}</span>
            <span className="dsh-trajectory-row-name" data-lane={row.lane}>{row.label}</span>
            {row.turn!==undefined && <Typography.Text type="secondary">{row.turn} 轮{row.step!==undefined && ' / '+row.step+' 步'}</Typography.Text>}
            {row.name && row.lane!=='wait' && <Typography.Text code>{row.name}</Typography.Text>}
            {row.detail && <Typography.Text type="secondary" className="dsh-trajectory-detail" title={row.detail}>{row.detail}</Typography.Text>}
            {row.result==='error' && <Tag color="red">失败</Tag>}
            {row.result==='completed' && <Tag color="green">完成</Tag>}
            {['canceled','cancelled','aborted'].includes(row.result??'') && <Tag>已取消</Tag>}
            {row.duration!==undefined && <Typography.Text type="secondary">
              {elapsed(row.duration)}
            </Typography.Text>}
            {row.text && <span className="dsh-trajectory-preview" title={row.text}>{row.text}</span>}
          </button>
        </li>)}
      </ul>
    </> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={rows.length?'没有匹配的轨迹事件':'暂无执行记录'}/>}
  </Flex>
}
