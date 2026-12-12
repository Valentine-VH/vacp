import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Empty, Flex, Input, Segmented, Select, Spin, Tag, Typography } from 'antd'
import type { Api } from './mobile/transport'
import { layoutTraceTime } from './dsh-trajectory-time'
import { toolDiagnostics } from './tool-diagnostics'

const lanes = [
  {id:'input',label:'输入'},
  {id:'model',label:'模型'},
  {id:'tool',label:'工具'},
  {id:'context',label:'上下文'},
] as const
type Lane = typeof lanes[number]['id']
const kinds = {
  'user/message':['input','用户消息'], 'turn/start':['input','开始回复'], 'turn/end':['input','回复结束'],
  'step/start':['model','开始步骤'], 'step/end':['model','步骤结束'], 'request/header':['model','请求模型'],
  'assistant/message':['model','助手回复'],
  'tool/call':['tool','调用工具'], 'tool/result':['tool','工具返回'],
  'command/run':['tool','执行命令'], 'command/done':['tool','命令结束'],
  'context/update':['context','上下文更新'], 'compaction/start':['context','开始压缩'],
  'compaction/end':['context','压缩结束'],
} as const satisfies Record<string,readonly [Lane,string]>
export type TraceEntry = {
  seq:number;time:number;type:keyof typeof kinds;turn?:number;step?:number;name?:string;result?:string;detail?:string;callId?:string;compactionId?:string
}
type TraceMessage = {seq:number;text:string}
const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})
export const elapsed=(ms:number)=>ms<1000?Math.round(ms)+' ms':(ms/1000).toFixed(ms<10000?2:1)+' s'

export function toTraceRows(trace:TraceEntry[],messages:TraceMessage[]) {
  const messageText=new Map(messages.map(message=>[message.seq,message.text]))
  const calls=new Map<string,TraceEntry>()
  const compactions=new Map<string,TraceEntry>()
  const commandRuns=new Map<string,TraceEntry>()
  let model:TraceEntry|undefined, turn:number|undefined, turnStart:TraceEntry|undefined
  return [...trace].sort((a,b)=>a.seq-b.seq).map(entry=>{
    const call=entry.callId && calls.get(entry.callId)
    const [lane,label]=kinds[entry.type]
    let start:TraceEntry|undefined
    let name=entry.name
    if (entry.type==='tool/call' && entry.callId) calls.set(entry.callId,entry)
    if (entry.type==='tool/result' && call && entry.callId) {
      name=call.name
      start=call
      calls.delete(entry.callId)
    }
    if (entry.type==='command/run') commandRuns.set(entry.name??'',entry)
    if (entry.type==='command/done') {
      // 按命令名配对最近的 run；done 可能不带 name，退回最后一个未完成的 run。
      const run=commandRuns.get(entry.name??'') ?? [...commandRuns.values()].at(-1)
      if (run) {
        name=name??run.name
        start=run
        commandRuns.delete(run.name??'')
      }
    }
    if (entry.type==='request/header') model=entry
    if (entry.type==='assistant/message' && model) {
      name=model.name
      start=model
      model=undefined
    }
    if (entry.type==='step/end' || entry.type==='turn/end' || entry.type==='turn/start') model=undefined
    if (entry.turn!==undefined) turn=entry.turn
    if (entry.type==='turn/start') turnStart=entry
    if (entry.type==='turn/end' && turnStart?.turn===entry.turn) {
      start=turnStart
      turnStart=undefined
    }
    if (entry.type==='compaction/start' && entry.compactionId) compactions.set(entry.compactionId,entry)
    if (entry.type==='compaction/end' && entry.compactionId) {
      start=compactions.get(entry.compactionId)
      compactions.delete(entry.compactionId)
    }
    const duration=start && entry.time>=start.time ? entry.time-start.time : undefined
    const row={...entry,turn,lane,label,name,duration,startSeq:duration!==undefined?start?.seq:undefined,
      text:messageText.get(entry.seq)?.replace(/\s+/g,' ').trim().slice(0,500)}
    if (entry.type==='turn/end') turn=undefined
    return row
  })
}

type TraceRow = ReturnType<typeof toTraceRows>[number]

function TimedLanes({rows,visible,selected,onSelect}:{
  rows:TraceRow[];visible:TraceRow[];selected?:number;onSelect:(seq:number)=>void
}) {
  const {width,labels,intervals}=useMemo(()=>layoutTraceTime(rows),[rows])
  const paired=new Set(visible.map(row=>row.startSeq))
  const ends=visible.flatMap(row=>{
    const interval=intervals.get(row.seq)
    if (!interval || paired.has(row.seq)) return []
    const point=interval.start===interval.end
    const begin=point ? interval.start-4 : interval.start
    const width=point ? 8 : Math.max(2,interval.end-interval.start)
    return [{row,begin,width,point}]
  })
  return <div className="dsh-trajectory-map" aria-label="处理耗时泳道">
    <div className="dsh-time-axis" style={{width:`calc(var(--dsh-lane-width) + ${width}px)`}}>
        <span className="dsh-trajectory-lane dsh-trajectory-lane-head">实际耗时</span>
        <div className="dsh-time-track dsh-time-ticks">
          {labels.map(label=><span key={label.offset} style={{left:label.offset,width:label.width}}
            title={label.rounds.map(round=>'第 '+round.turn+' 轮 · '+elapsed(round.duration)).join(' / ')}>
            {label.rounds.map(round=>round.turn).join('/')} 轮
          </span>)}
        </div>
      {lanes.map(lane=>{
        const tracks:number[]=[]
        const segments=ends.filter(({row})=>row.lane===lane.id).sort((a,b)=>a.begin-b.begin)
          .map(segment=>{
            const {begin,width}=segment
            const free=tracks.findIndex(last=>last+4<=begin)
            const track=free<0?tracks.length:free
            tracks[track]=begin+width
            return {...segment,track}
          })
        return <Fragment key={lane.id}>
          <span className="dsh-trajectory-lane"><i data-lane={lane.id}/>{lane.label}</span>
          <div className="dsh-time-track" style={{height:Math.max(tracks.length,1)*22+6}}>
            {labels.map(label=><i key={label.offset} className="dsh-time-boundary"
              aria-hidden style={{left:label.offset}}/>)}
            {segments.map(({row,begin,width,track,point})=><button key={row.seq} type="button"
              className="dsh-trajectory-marker dsh-time-marker" data-lane={lane.id}
              data-failed={row.result==='error' || undefined} data-point={point || undefined}
              style={{left:begin,width,top:track*22+6}}
              aria-pressed={selected===row.seq}
              aria-label={row.label+(row.name?' '+row.name:'')+(row.duration!==undefined?' '+elapsed(row.duration):'')}
              title={row.label+(row.duration!==undefined?' · '+elapsed(row.duration):' · '+clock.format(row.time))}
              onClick={()=>onSelect(row.seq)}/>)}
          </div>
        </Fragment>
      })}
    </div>
  </div>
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

export function DshTrajectory({trace,messages,toolsFirst,api,changesPath}:{trace:TraceEntry[];messages:TraceMessage[];toolsFirst?:boolean;api:Api;changesPath?:string}) {
  const [query,setQuery]=useState('')
  const [lane,setLane]=useState<Lane>()
  const [selected,setSelected]=useState<number>()
  const [view,setView]=useState<'sequence'|'time'|'tools'|'files'>(toolsFirst?'tools':'time')
  const [round,setRound]=useState<number>()
  const rows=useMemo(()=>toTraceRows(trace,messages),[trace,messages])
  const rounds=[...new Set(rows.flatMap(row=>row.turn===undefined?[]:[row.turn]))].sort((a,b)=>b-a)
  const activeRound=round!==undefined && rounds.includes(round)?round:undefined
  const scoped=view!=='sequence' && activeRound!==undefined?rows.filter(row=>row.turn===activeRound):rows
  const visible=scoped.filter(row=>(!lane || row.lane===lane) &&
    (!query.trim() || [row.label,row.name,row.text,row.turn].some(value=>String(value??'').toLowerCase().includes(query.trim().toLowerCase()))))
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
        value={lane} onChange={setLane} options={lanes.map(item=>({label:item.label,value:item.id}))}/>
      <Input allowClear size="small" aria-label="搜索轨迹" placeholder="搜索事件、模型、工具或消息"
        value={query} onChange={event=>setQuery(event.target.value)} style={{width:240,maxWidth:'100%'}}/></>}
    </Flex>
    {view==='files' && changesPath?<SessionChanges api={api} path={changesPath}/>:view==='tools' ? <ToolHistory rows={scoped}/> : visible.length ? <>
      {view==='time' && <Typography.Text type="secondary" className="dsh-trajectory-scale">
        各轮共用同一比例 · 轮次之间的空闲时间已省略
      </Typography.Text>}
      {view==='time' ? <TimedLanes rows={scoped} visible={visible} selected={selected} onSelect={focus}/> :
      <div className="dsh-trajectory-map" aria-label="执行泳道">
        <div className="dsh-trajectory-axis" style={{gridTemplateColumns:`72px repeat(${visible.length}, 23px)`}}>
          <span className="dsh-trajectory-lane dsh-trajectory-lane-head" style={{gridRow:1}}>事件顺序</span>
          {lanes.map((item,index)=><span className="dsh-trajectory-lane" key={item.id} style={{gridRow:index+2}}>
            <i data-lane={item.id}/>{item.label}
          </span>)}
          {visible.map((row,index)=>{
            const gridColumn=index+2
            const boundary=index===0 || row.turn!==visible[index-1]?.turn
            const rowIndex=lanes.findIndex(item=>item.id===row.lane)+2
            return <div key={row.seq} className="dsh-trajectory-slot" data-boundary={boundary || undefined}
              style={{gridColumn,gridRow:'1 / 6'}}>
              {boundary && row.turn!==undefined && <span className="dsh-trajectory-turn">{row.turn}</span>}
              <button type="button" className="dsh-trajectory-marker" data-lane={row.lane} data-failed={row.result==='error' || undefined}
                style={{gridRow:rowIndex}} aria-label={row.label+(row.name?' '+row.name:'')} aria-pressed={selected===row.seq}
                title={row.label+' · '+clock.format(row.time)} onClick={()=>focus(row.seq)}/>
            </div>
          })}
        </div>
      </div>}
      <ul className="dsh-trajectory-records" aria-label="轨迹记录">
        {visible.map(row=><li key={row.seq} data-selected={row.seq===selected || undefined}
          ref={node=>{if(node) rowElements.current.set(row.seq,node);else rowElements.current.delete(row.seq)}}>
          <button type="button" onClick={()=>setSelected(row.seq)} aria-pressed={row.seq===selected}>
            <span className="dsh-trajectory-clock">{clock.format(row.time)}</span>
            <span className="dsh-trajectory-row-name" data-lane={row.lane}>{row.label}</span>
            {row.turn!==undefined && <Typography.Text type="secondary">{row.turn} 轮{row.step!==undefined && ' / '+row.step+' 步'}</Typography.Text>}
            {row.name && <Typography.Text code>{row.name}</Typography.Text>}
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
