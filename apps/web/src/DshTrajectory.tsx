import { useMemo, useRef, useState } from 'react'
import { Empty, Flex, Input, Segmented, Select, Tag, Typography } from 'antd'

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
  'context/update':['context','上下文更新'], 'compaction/start':['context','开始压缩'],
  'compaction/end':['context','压缩结束'],
} as const satisfies Record<string,readonly [Lane,string]>
export type TraceEntry = {
  seq:number;time:number;type:keyof typeof kinds;turn?:number;step?:number;name?:string;result?:string;callId?:string;compactionId?:string
}
type TraceMessage = {seq:number;text:string}
const clock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false})
export const elapsed=(ms:number)=>ms<1000?Math.round(ms)+' ms':(ms/1000).toFixed(ms<10000?2:1)+' s'

export function toTraceRows(trace:TraceEntry[],messages:TraceMessage[]) {
  const messageText=new Map(messages.map(message=>[message.seq,message.text]))
  const calls=new Map<string,TraceEntry>()
  const compactions=new Map<string,TraceEntry>()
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
    if (entry.type==='request/header') model=entry
    if (entry.type==='assistant/message' && model) {
      name=model.name
      start=model
      model=undefined
    }
    if (entry.type==='step/end' || entry.type==='turn/end') model=undefined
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

function timeSections(rows:TraceRow[]) {
  const sections:{turn?:number;rows:TraceRow[];start:number;end:number}[]=[]
  for (const row of rows) {
    const start=row.time-(row.duration??0)
    const last=sections.at(-1)
    if (row.turn!==undefined && last?.turn===row.turn) {
      last.rows.push(row)
      last.start=Math.min(last.start,start)
      last.end=Math.max(last.end,row.time)
    } else sections.push({turn:row.turn,rows:[row],start,end:row.time})
  }
  return sections
}

function TimedLanes({rows,visible,round,selected,onSelect}:{
  rows:TraceRow[];visible:TraceRow[];round?:number;selected?:number;onSelect:(seq:number)=>void
}) {
  const sections=timeSections(rows)
  const totalTime=sections.reduce((total,section)=>total+section.end-section.start,0)
  const scale=Math.min(0.052,4800/Math.max(totalTime,1))
  const paired=new Set(visible.map(row=>row.startSeq))
  const positions=new Map<number,number>()
  let axisWidth=0
  const groups=sections.filter(section=>round===undefined || section.turn===round).map(section=>{
    const offset=axisWidth
    const length=(section.end-section.start)*scale
    for (const row of section.rows) positions.set(row.seq,offset+(row.time-section.start)*scale)
    // A separator is visual spacing between rounds and is excluded from the duration bars.
    axisWidth+=length+14
    return {...section,offset,length}
  })
  const ends=visible.flatMap(row=>{
    const end=positions.get(row.seq)
    return end===undefined || paired.has(row.seq)?[]:[{row,end,begin:end-(row.duration??0)*scale}]
  })
  return <div className="dsh-trajectory-map" aria-label="处理耗时泳道">
    <div className="dsh-time-axis" style={{width:72+axisWidth}}>
      <div className="dsh-time-line">
        <span className="dsh-trajectory-lane dsh-trajectory-lane-head">实际耗时</span>
        <div className="dsh-time-track dsh-time-ticks">
          {groups.map(group=>group.turn!==undefined && <span key={group.rows[0].seq}
            style={{left:group.offset,width:group.length+12}} title={'第 '+group.turn+' 轮 · '+elapsed(group.end-group.start)}>
            {group.turn} 轮{group.length>78 && ' · '+elapsed(group.end-group.start)}
          </span>)}
        </div>
      </div>
      {lanes.map(lane=>{
        const tracks:number[]=[]
        const segments=ends.filter(({row})=>row.lane===lane.id).sort((a,b)=>a.begin-b.begin)
          .map(({row,begin,end})=>{
            const free=tracks.findIndex(last=>last+4<=begin)
            const track=free<0?tracks.length:free
            tracks[track]=Math.max(end,begin+8)
            return {row,begin,track}
          })
        return <div className="dsh-time-line" key={lane.id}>
          <span className="dsh-trajectory-lane"><i data-lane={lane.id}/>{lane.label}</span>
          <div className="dsh-time-track" style={{height:Math.max(tracks.length,1)*22+6}}>
            {groups.map(group=>group.turn!==undefined && <i key={group.rows[0].seq} className="dsh-time-boundary"
              aria-hidden style={{left:group.offset}}/>)}
            {segments.map(({row,begin,track})=><button key={row.seq} type="button"
              className="dsh-trajectory-marker dsh-time-marker" data-lane={lane.id}
              data-failed={row.result==='error' || undefined} data-point={!row.duration || undefined}
              style={{left:begin,width:row.duration?row.duration*scale:undefined,top:track*22+6}}
              aria-pressed={selected===row.seq}
              aria-label={row.label+(row.name?' '+row.name:'')+(row.duration!==undefined?' '+elapsed(row.duration):'')}
              title={row.label+(row.duration!==undefined?' · '+elapsed(row.duration):' · '+clock.format(row.time))}
              onClick={()=>onSelect(row.seq)}/>)}
          </div>
        </div>
      })}
    </div>
  </div>
}

export function DshTrajectory({trace,messages}:{trace:TraceEntry[];messages:TraceMessage[]}) {
  const [query,setQuery]=useState('')
  const [lane,setLane]=useState<Lane>()
  const [selected,setSelected]=useState<number>()
  const [view,setView]=useState<'sequence'|'time'>('time')
  const [round,setRound]=useState<number>()
  const rows=useMemo(()=>toTraceRows(trace,messages),[trace,messages])
  const rounds=[...new Set(rows.flatMap(row=>row.turn===undefined?[]:[row.turn]))].sort((a,b)=>b-a)
  const activeRound=round!==undefined && rounds.includes(round)?round:undefined
  const scoped=view==='time' && activeRound!==undefined?rows.filter(row=>row.turn===activeRound):rows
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
        options={[{value:'sequence',label:'按事件'},{value:'time',label:'按耗时'}]}/>
      {view==='time' && rounds.length>0 && <Select<number|'all'> size="small" aria-label="选择轮次" value={activeRound??'all'}
        onChange={value=>setRound(value==='all'?undefined:value)}
        options={[{value:'all',label:'全部轮次'},...rounds.map(value=>({value,label:'第 '+value+' 轮'}))]}/>}
      <Select allowClear size="small" aria-label="筛选轨迹泳道" placeholder="全部泳道" style={{minWidth:112}}
        value={lane} onChange={setLane} options={lanes.map(item=>({label:item.label,value:item.id}))}/>
      <Input allowClear size="small" aria-label="搜索轨迹" placeholder="搜索事件、模型、工具或消息"
        value={query} onChange={event=>setQuery(event.target.value)} style={{width:240,maxWidth:'100%'}}/>
    </Flex>
    {visible.length ? <>
      {view==='time' && <Typography.Text type="secondary" className="dsh-trajectory-scale">
        各轮共用同一比例 · 轮次之间的空闲时间已省略
      </Typography.Text>}
      {view==='time' ? <TimedLanes rows={rows} visible={visible} round={activeRound} selected={selected} onSelect={focus}/> :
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
