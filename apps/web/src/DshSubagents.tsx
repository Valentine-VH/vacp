import { useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Drawer, Popover, Spin, Typography } from 'antd'
import { ArrowLeftOutlined, CloseOutlined, DownOutlined, NodeIndexOutlined, RightOutlined, TeamOutlined } from '@ant-design/icons'
import { useNativeBack } from '@vacp/mobile-ui'
import { ChatTranscript, type ChatMessage } from './components/chat'
import { historyRounds } from './components/chat/history-cache'
import { DshReasoning, DshTurnProgress } from './DshTurnProgress'
import { DshTrajectory, toTraceRows } from './DshTrajectory'
import { dshProgress, dshThinking, groupDshRounds, progressKind, type RoundMessage } from './dsh-chat-rounds'
import { agentTime, agentTokens, childFrame, emptyChild, mergeChildMessages,
  type ChildFrame, type ChildState, type Subagent, type SubagentCatalog } from './dsh-subagents'
import { isAccessDenied } from './mobile/access-denied'
import { MobileSheet } from './mobile/MobileSheet'
import { useWorkbench } from './mobile/transport'
import { maxStreamRetries, mobileBackgroundGraceMs, watch } from './mobile/watch'
import './dsh-subagents.css'

const statusText={running:'运行中',completed:'已完成',inactive:'空闲',stopped:'已中止',unavailable:'不可用',external:'外部任务'}
const title=(agent:Subagent)=>agent.label || agent.name || agent.id

// One clock for the visible list. Measure from receipt, including the time
// the picker stayed closed, without assuming that host and phone clocks agree.
function useElapsed(enabled:boolean,receivedAt?:number) {
  const [now,setNow]=useState(Date.now)
  useEffect(()=>{
    if (!enabled) return
    setNow(Date.now())
    const timer=setInterval(()=>setNow(Date.now()),1000)
    return ()=>clearInterval(timer)
  },[enabled,receivedAt])
  return receivedAt===undefined ? 0 : now-receivedAt
}

function Metrics({agent,elapsed}:{agent:Subagent;elapsed:number}) {
  const {duration,tokens,status}=agent
  return <span className="dsh-agents-metrics">
    {tokens!==undefined && <span title={tokens.toLocaleString()+' tokens'}>{agentTokens(tokens)}</span>}
    {duration!==undefined && <span>{agentTime(duration,status==='running'?elapsed:0)}</span>}
  </span>
}

type PickerProps=Pick<SubagentCatalog,'items'|'total'|'receivedAt'> & {
  enter:(agent:Subagent)=>void;disabled?:boolean;depth?:number;branch?:string
}
function AgentPicker({items,total,receivedAt,enter,disabled,depth=0,branch=''}:PickerProps) {
  const {compact}=useWorkbench()
  const [open,setOpen]=useState(false)
  useNativeBack('popup',compact && open && !!items.length,()=>setOpen(false))
  const running=items.filter(item=>item.status==='running').length
  const elapsed=useElapsed(open && running>0 && !disabled,receivedAt)
  if (!items.length) return null
  const count=(total??items.length)+' 个子智能体'
  const label=count+(running?' · '+running+' 运行中':'')
  const trigger=<Button type="text" size="small" className="dsh-agents-trigger" disabled={disabled}
    aria-label={label} aria-expanded={open} title={label} icon={<TeamOutlined/>}
    onClick={compact?()=>setOpen(true):undefined}>
    {compact && !depth ? total??items.length : count}
    {!!running && <span className="dsh-agents-live">{(!compact || !!depth) && running+' 运行中'}</span>}
    {(!compact || !!depth) && <DownOutlined className="dsh-agents-chevron"/>}
  </Button>
  const list=<div className="dsh-agents-list" aria-label="子智能体列表">
    {!!total && total>items.length && <Typography.Text type="secondary">仅显示最近 {items.length} 个子智能体</Typography.Text>}
    {items.map(agent=>{
      const blocked=agent.status==='external' ? '无本地会话' : agent.status==='unavailable' ? '无法打开'
        : depth>=8 || branch.length+agent.id.length+(branch?1:0)>960 ? '已达查看层级上限' : ''
      const secondary=agent.name && agent.name!==title(agent) ? agent.name : ''
      return <button type="button" key={agent.id} disabled={!!blocked || disabled} className="dsh-agents-row"
        onClick={()=>{setOpen(false);enter(agent)}}>
        <span className="dsh-agent-dot" data-state={agent.status}/>
        <span className="dsh-agents-text">
          <strong title={title(agent)}>{title(agent)}</strong>
          <span>{[secondary,statusText[agent.status],blocked].filter(Boolean).join(' · ')}</span>
        </span>
        <Metrics agent={agent} elapsed={elapsed}/>
        {!blocked && <RightOutlined className="dsh-agents-chevron"/>}
      </button>
    })}
  </div>
  return compact ? <>{trigger}
    <MobileSheet title={label} open={open} onClose={()=>setOpen(false)}>{list}</MobileSheet>
  </> : <Popover trigger="click" placement="bottomLeft" arrow={false} open={open}
    onOpenChange={setOpen} destroyOnHidden content={list} styles={{container:{padding:6,
      boxShadow:'0 4px 24px rgb(22 36 66 / 12%), 0 0 0 1px rgb(130 144 166 / 14%)'}}}>{trigger}</Popover>
}

function childMessages(state:ChildState,compact:boolean):ChatMessage[] {
  const {messages,trace,running}=state
  const rows=toTraceRows(trace,messages)
  const users=messages.filter(message=>message.role==='user')
  const result:{position:number;message:ChatMessage}[]=users.map(message=>({position:message.seq,
    message:{id:'task-'+message.seq,role:'user',author:'任务',text:message.text}}))
  for (const round of groupDshRounds(messages,trace,running)) {
    const next=users.find(message=>message.seq>round.after)?.seq??Infinity
    const events=rows.filter(row=>row.seq>round.after && row.seq<next && row.turn===round.turn)
    const steps=dshProgress(round.replies,events,round.active)
    // Older history pages carry message summaries but no live trace window.
    const older=round.replies.filter(reply=>reply.seq<(trace[0]?.seq??Infinity)-1)
    steps.unshift(...older.flatMap(reply=>(reply.toolCalls??[]).map((call,i)=>({
      kind:progressKind(call.name),seq:-(reply.seq*16+i+1),name:call.name,detail:call.detail,
    }))))
    const draft=round.active?state.draft:''
    const reasoning=[...round.replies.map(reply=>reply.reasoning),round.active && state.reasoning].filter(Boolean).join('\n\n')
    const thinking=dshThinking(round.active,state.thinking,draft,state.reasoning)
    const text=[round.text,draft].filter(Boolean).join('\n\n')
    if (!round.active && !text && !steps.length && !reasoning && !round.outputLimited) continue
    result.push({position:round.position,message:{
      id:'child-'+round.id,role:'assistant',text,status:round.active ? draft?'streaming':'loading' : undefined,
      reasoning:reasoning && <DshReasoning compact={compact} streaming={thinking} text={reasoning}/>,
      progress:(!!steps.length || thinking) && <DshTurnProgress items={steps} compact={compact} thinking={thinking}
        running={round.active} waiting={false} start={events.find(event=>event.type==='turn/start')?.time}
        end={round.active?undefined:events.find(event=>event.type==='turn/end')?.time}/>,
      afterBody:round.outputLimited && <Typography.Text type="secondary">已达到输出 Token 上限</Typography.Text>,
    }})
  }
  return result.sort((a,b)=>a.position-b.position).map(row=>row.message)
}

function ChildSession({channel,agent,branch,depth,enter}:{
  channel:string;agent:Subagent;branch:string;depth:number;enter:PickerProps['enter']
}) {
  const {transport,compact}=useWorkbench()
  const path=channel+'/subagents/'+branch
  const [state,setState]=useState(emptyChild)
  const [retry,setRetry]=useState(0)
  const [lost,setLost]=useState<number>()
  const [loading,setLoading]=useState(false)
  const [failed,setFailed]=useState(false)
  const [traceOpen,setTraceOpen]=useState(false)
  const showTrace=traceOpen && !state.unavailable && !(lost!==undefined && lost>maxStreamRetries)
  useNativeBack('popup',compact && showTrace,()=>setTraceOpen(false))
  const revision=useRef(0)
  useEffect(()=>{
    if (state.unavailable) return
    const stop=watch(transport,path+'/stream',text=>{
      const frame=JSON.parse(text) as ChildFrame
      if (frame.type==='subagents') frame.receivedAt=Date.now()
      if (frame.type==='snapshot' || frame.type==='subagent-unavailable') {
        ++revision.current
        setLost(undefined)
        setLoading(false)
        setFailed(false)
      }
      setState(previous=>childFrame(previous,frame))
    },attempt=>setLost(attempt),{backgroundGraceMs:compact?mobileBackgroundGraceMs:0})
    return ()=>{++revision.current;stop()}
  },[transport,path,compact,retry,state.unavailable])

  async function loadEarlier() {
    const before=state.before
    if (loading || before===undefined) return
    const version=revision.current
    setLoading(true)
    setFailed(false)
    try {
      const page=await transport.api<{messages:RoundMessage[];before?:number;hasMore:boolean}>(path+'/history?before='+before+'&rounds='+historyRounds)
      if (version!==revision.current) return
      setState(previous=>({...previous,messages:mergeChildMessages(page.messages,previous.messages),
        before:page.hasMore && page.before!==undefined && page.before<before ? page.before : undefined}))
    } catch (error) {
      if (version!==revision.current) return
      if (isAccessDenied(error)) setState({...emptyChild,unavailable:true})
      else setFailed(true)
    } finally {
      if (version===revision.current) setLoading(false)
    }
  }
  const messages=useMemo(()=>childMessages(state,compact),[state,compact])
  const current=state.current??agent
  const elapsed=useElapsed(current.status==='running' && lost===undefined,state.receivedAt)
  const reconnect=()=>{setState(emptyChild);setLost(undefined);setRetry(n=>n+1)}
  if (state.unavailable) return <div className="dsh-child-notice" role="status">子会话已不可用或查看权限已变更。
    <Button onClick={reconnect}>重试</Button></div>
  if (lost!==undefined && lost>maxStreamRetries) return <div className="dsh-child-notice" role="status">
    无法连接子会话<Button onClick={reconnect}>重新连接</Button></div>
  return <>
    <div className="dsh-child-meta">
      <span className="dsh-agent-dot" data-state={lost===undefined ? current.status : 'inactive'}/>
      <span role="status">{lost===undefined ? statusText[current.status] : lost<0?'网络离线':'正在重连'}</span>
      <Metrics agent={current} elapsed={elapsed}/>
      {state.ready && <Button type="text" size="small" className="dsh-trace-trigger" icon={<NodeIndexOutlined/>}
        onClick={()=>setTraceOpen(true)} aria-label="子会话执行轨迹">{compact?'轨迹':'执行轨迹'}</Button>}
      <AgentPicker items={state.items} total={state.total} receivedAt={state.receivedAt}
        enter={enter} depth={depth} branch={branch} disabled={lost!==undefined}/>
    </div>
    {failed && <Alert type="warning" title="加载历史消息失败，请重试" showIcon/>}
    {state.result==='error' && <Alert type="error" title="子智能体执行出错" showIcon/>}
    <ChatTranscript messages={messages} assistantName={agent.name || '子智能体'} assistantAvatarSize={28}
      loadEarlier={state.before!==undefined ? {loading,available:true,onLoad:()=>void loadEarlier()} : undefined}
      empty={state.ready ? <Typography.Text type="secondary">暂无会话消息</Typography.Text> : <Spin aria-label="正在读取子会话"/>}/>
    <Drawer title="子会话执行轨迹" open={showTrace} push={false} onClose={()=>setTraceOpen(false)} size="min(860px, 100vw)">
      {showTrace && <DshTrajectory trace={state.trace} messages={state.messages} catalog={state}
        running={state.running} connected={lost===undefined} api={transport.api}/>}
    </Drawer>
  </>
}

export function DshSubagents({channel,catalog,connected}:{channel:string;catalog?:SubagentCatalog;connected:boolean}) {
  const {compact}=useWorkbench()
  const [path,setPath]=useState<Subagent[]>([])
  const branch=path.map(item=>item.id).join('.')
  const selected=path.at(-1)
  const enter=(agent:Subagent)=>setPath(previous=>[...previous,agent])
  const back=()=>setPath(previous=>previous.slice(0,-1))
  const close=()=>setPath([])
  useNativeBack('overlay',compact && !!selected,back)
  return <>
    {catalog && <AgentPicker items={catalog.items} total={catalog.total} receivedAt={catalog.receivedAt} enter={enter} disabled={!connected}/>}
    {selected && <Drawer open placement="right" className="dsh-child-drawer" closable={false}
      size={compact?'100%':'min(620px, 94vw)'} onClose={back} styles={{
        header:{padding:'max(10px, env(safe-area-inset-top)) 12px 10px'},
        body:{display:'flex',flexDirection:'column',padding:0,paddingBottom:'env(safe-area-inset-bottom)',overflow:'hidden'},
      }}
      title={<div className="dsh-child-heading">
        <Button type="text" icon={<ArrowLeftOutlined/>} aria-label={path.length>1?'返回上一级子会话':'返回主会话'} onClick={back}/>
        <span className="dsh-agents-text"><strong title={title(selected)}>{title(selected)}</strong>
          <span>{[selected.name!==title(selected) && selected.name,'子会话','只读'].filter(Boolean).join(' · ')}</span>
        </span>
        <Button type="text" icon={<CloseOutlined/>} aria-label="关闭子会话" onClick={close}/>
      </div>}>
      <ChildSession key={branch} channel={channel} agent={selected} branch={branch} depth={path.length} enter={enter}/>
    </Drawer>}
  </>
}
