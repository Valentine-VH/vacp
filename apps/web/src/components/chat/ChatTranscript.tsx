import {MemberName} from '../MemberName'
import { createContext, memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState,
  type ComponentRef, type ReactNode, type RefObject } from 'react'
import { Avatar, Button, Flex, Typography } from 'antd'
import { ArrowDownOutlined, LoadingOutlined, ReloadOutlined } from '@ant-design/icons'
import {
  Actions, Bubble, FileCard, Think, ThoughtChain,
  type ActionsFeedbackProps, type ActionsProps, type BubbleItemType, type FileCardListProps,
  type SourcesProps, type ThoughtChainProps,
} from '@ant-design/x'
import { useWorkbench } from '../../mobile/transport'
import { MessageMarkdown, MessageSources } from './MessageMarkdown'
import { TeamDeliverables, type TeamDelivery } from './TeamDeliverables'
import { useMessageSpeech } from './useMessageSpeech'
import { InlineImage } from './InlineImage'
import { compactMessageTime } from './message-time'
import { bubbleLayout, readAnchor, sameLayout, scrollPosition, settleAnchor, type BubbleLayout } from './transcript-layout'
import './chat.css'
import './messages.css'

export type ChatFeedback = NonNullable<ActionsFeedbackProps['value']>
type ChatFile = NonNullable<FileCardListProps['items']>[number] & {downloadUrl?:string; previewPath?:string}

export type ChatMessage = {
  id: string | number
  role: 'user' | 'assistant'
  text: string
  status?: 'loading' | 'streaming' | 'success' | 'error' | 'aborted'
  author?: string
  timestamp?: string
  own?: boolean
  quote?: ReactNode
  avatar?: ReactNode
  summary?: ReactNode
  summaryLabel?: string
  progress?: ReactNode
  afterBody?: ReactNode
  /** 助手消息正文上方的内容（DSH 思考过程折叠块等）。 */
  reasoning?: ReactNode
  steps?: ThoughtChainProps['items']
  sources?: SourcesProps['items']
  files?: ChatFile[]
  delivery?: TeamDelivery
  feedback?: ChatFeedback
  actions?: ActionsProps['items']
}

export type ChatLoadEarlier = { loading: boolean; available: boolean | undefined; error?: string; onLoad: () => void }

export type ChatTranscriptProps = {
  messages: readonly ChatMessage[]
  assistantName?: string
  assistantAvatarSize?: number
  empty?: ReactNode
  loadEarlier?: ChatLoadEarlier
  onFeedback?: (message: ChatMessage, value: ChatFeedback) => void
  onRetry?: (message: ChatMessage) => void
}

function accessibleAction(action: NonNullable<ActionsProps['items']>[number]) {
  if (action.actionRender) return action
  if (action.subItems) return { ...action, icon: action.icon ?? action.label }
  return { ...action, actionRender: () => <Button type="text" size="small" danger={action.danger} icon={action.icon}
    onClick={() => action.onItemClick?.(action)}>{action.label}</Button> }
}

function TranscriptFiles({files}:{files:ChatFile[]}) {
  const {transport}=useWorkbench()
  const [error,setError]=useState('')
  const items:FileCardListProps['items'] = files.filter(file=>!file.previewPath || file.downloadUrl).map(({downloadUrl,previewPath:_,...file})=>({
    ...file,
    description:downloadUrl?.startsWith('/api/v1/') ? ({size})=><Flex align="center" gap={8}>
      <span>{size}</span>{transport.download ? <Button type="link" size="small" onClick={async()=>{
        try {setError('');await transport.download!(downloadUrl.slice(8),String(file.name??'attachment'))}
        catch(e){setError(e instanceof Error?e.message:'附件下载失败')}
      }}>下载</Button> : <a href={downloadUrl} download={file.name}>下载</a>}
    </Flex> : file.description,
  }))
  return <>
    {files.filter(file=>file.previewPath).map(file=><InlineImage key={file.key} name={String(file.name??'图片')} path={file.previewPath}/>)}
    {Boolean(items.length) && <FileCard.List items={items} size={files.some(file=>file.downloadUrl)?'default':'small'} overflow="wrap" />}
    {error&&<span role="alert">{error}</span>}
  </>
}

export const MessageContent = memo(function MessageContent({ message }: { message: ChatMessage }) {
  const assistant = message.role === 'assistant'
  const [summaryExpanded, setSummaryExpanded] = useState(false)
  const body=assistant && message.text ? <MessageMarkdown text={message.text} live={message.status==='streaming'}
    collectLinks={!message.sources?.length} teamFiles={Boolean(message.delivery)}/> : null
  return <Flex vertical gap={8}>
    {message.quote}
    {assistant && message.reasoning}
    {assistant && message.summary && <Think expanded={summaryExpanded} onExpand={setSummaryExpanded}
      title={<button type="button" className="vacp-chat-disclosure" aria-expanded={summaryExpanded}>{message.summaryLabel??'运行摘要'}</button>}>
      {summaryExpanded && message.summary}
    </Think>}
    {assistant && Boolean(message.steps?.length) && <ThoughtChain items={message.steps} />}
    {assistant && message.progress}
    {message.delivery ? <TeamDeliverables delivery={message.delivery}>{body}</TeamDeliverables> :
      assistant ? body : message.text && <div className="vacp-chat-plain">{message.text}</div>}
    {assistant && message.afterBody}
    {message.files?.length ? <TranscriptFiles files={message.files} /> : null}
    {message.sources?.length ? <MessageSources title="参考来源" items={message.sources} /> : null}
  </Flex>
},({message:a},{message:b})=>a===b || (
  a.id===b.id && a.role===b.role && a.text===b.text && a.status===b.status && a.quote===b.quote && a.reasoning===b.reasoning &&
  a.summary===b.summary && a.summaryLabel===b.summaryLabel && a.steps===b.steps && a.progress===b.progress &&
  a.afterBody===b.afterBody && a.delivery===b.delivery && a.sources===b.sources &&
  (a.files===b.files || (!a.files?.length && !b.files?.length))
))

export function MessageTextActions({message,speech}:{message:ChatMessage;speech:ReturnType<typeof useMessageSpeech>}) {
  const audioStatus=speech.playback?.id===message.id ? speech.playback.status : 'default'
  const audioLabel=audioStatus==='running' ? '停止朗读' : audioStatus==='error' ? '重试朗读' : '朗读回复'
  return <>
    <Actions.Copy text={message.text} aria-label="复制消息" />
    {message.role==='assistant' && speech.available && <>
      <button type="button" className="vacp-message-audio" title={audioLabel} aria-label={audioLabel}
        aria-pressed={audioStatus==='running'} onClick={()=>speech.toggle(message.id,message.text)}>
        <Actions.Audio status={audioStatus} aria-hidden="true" />
      </button>
      {audioStatus==='error' && <span role="status" className="vacp-message-status">朗读失败</span>}
    </>}
  </>
}

function messageTime(timestamp:string,compact:boolean,today:Date) {
  const date=new Date(timestamp)
  if(!Number.isFinite(date.getTime()))return null
  const full=date.toLocaleString('zh-CN')
  return <time dateTime={timestamp} title={full} aria-label={full}>{compact ? compactMessageTime(date,today) : full}</time>
}

type Speech=ReturnType<typeof useMessageSpeech>
type TranscriptData=Pick<ChatTranscriptProps,'messages'|'onFeedback'|'onRetry'> & {speech:Speech}
const TranscriptContext=createContext<TranscriptData|null>(null)

function ContentSlot({index}:{index:number}) {
  const {messages}=useContext(TranscriptContext)!
  return <MessageContent message={messages[index]}/>
}

const TextActions=memo(MessageTextActions,(a,b)=>a.speech===b.speech && a.message.id===b.message.id &&
  a.message.role===b.message.role && a.message.text===b.message.text)

function FooterSlot({index}:{index:number}) {
  const {messages,onFeedback,onRetry,speech}=useContext(TranscriptContext)!
  const message=messages[index]
  const assistant=message.role==='assistant'
  const actions: NonNullable<ActionsProps['items']> = [
    ...(assistant && onRetry ? [{key:'retry',label:'重新生成',icon:<ReloadOutlined/>,onItemClick:()=>onRetry(message)}] : []),
    ...(message.actions??[]),
  ]
  return <Flex align="center" gap={4} wrap className="vacp-message-actions">
    {message.text && <TextActions message={message} speech={speech}/>}
    {assistant && onFeedback && message.status!=='error' && <Actions.Feedback value={message.feedback??'default'}
      onChange={value=>onFeedback(message,value)}/>}
    {Boolean(actions.length) && <Actions items={actions.map(accessibleAction)}/>}
  </Flex>
}

type ListProps={
  rows:BubbleLayout;list:RefObject<ComponentRef<typeof Bubble.List>|null>
  compact:boolean;day:number;assistantName:string;assistantAvatarSize:number
}

// X rebuilds its per-bubble providers every time Bubble.List renders. Keep the
// list mounted during token updates. React updates its slots through context,
// including when the parent recreates message objects or action closures.
const TranscriptList=memo(function TranscriptList({rows,list,compact,day,assistantName,assistantAvatarSize}:ListProps) {
  const today=new Date(day)
  const items:BubbleItemType[]=rows.map((row,index)=>{
    const assistant=row.role==='assistant'
    const author=row.author??(assistant?assistantName:'你')
    const live=row.status==='streaming'
    const statusLabel=live?'生成中':row.status==='loading'?'正在处理':row.status==='error'?'执行失败':row.status==='aborted'?'已停止':undefined
    return {
      key:row.id,
      role:row.role,
      content:<ContentSlot index={index}/>,
      status:row.status==='streaming'?'updating':row.status==='aborted'?'abort':row.status??'success',
      streaming:live,
      loading:row.loading,
      loadingRender:()=><div className="vacp-message-pending" role="status"><span>{author}</span><LoadingOutlined aria-hidden/> 正在处理</div>,
      placement:assistant || row.own===false?'start':'end',
      shape:assistant?'default':'corner',
      variant:assistant?'borderless':'filled',
      avatar:row.avatar??(assistant?<Avatar size={assistantAvatarSize} className="vacp-chat-avatar">{author.slice(0,1)}</Avatar>:undefined),
      header:<Flex align="baseline" gap={8} wrap className="vacp-message-meta">
        <strong>{assistant ? author : <MemberName person={{nickname:author}}/>}</strong>
        {row.timestamp && messageTime(row.timestamp,compact,today)}
        {statusLabel && row.announce && <span className="vacp-message-status" data-status={row.status} role={row.announce?'status':undefined}>{statusLabel}</span>}
      </Flex>,
      classNames:{content:assistant?'vacp-chat-assistant':'vacp-chat-user'},
      footer:row.footer?<FooterSlot index={index}/>:undefined,
    }
  })
  return <Bubble.List ref={list} items={items} autoScroll={false} classNames={{scroll:'vacp-transcript-scroll'}} tabIndex={-1}/>
},(a,b)=>a.list===b.list && a.assistantName===b.assistantName && a.assistantAvatarSize===b.assistantAvatarSize &&
  a.compact===b.compact && a.day===b.day && sameLayout(a.rows,b.rows))

export function ChatTranscript({ messages, assistantName = '助手', assistantAvatarSize = 34, empty, loadEarlier, onFeedback, onRetry }: ChatTranscriptProps) {
  const list = useRef<ComponentRef<typeof Bubble.List>>(null)
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const followLatest = useRef(true)
  const nearTop = useRef(false)
  const {compact}=useWorkbench()
  const {available,playback,toggle}=useMessageSpeech(messages)
  // The selected local voice may change without changing 'available'.
  const currentToggle=useRef(toggle)
  useLayoutEffect(()=>{currentToggle.current=toggle},[toggle])
  const speak=useCallback<Speech['toggle']>((id,text)=>currentToggle.current(id,text),[])
  const speech=useMemo(()=>({available,playback,toggle:speak}),[available,playback,speak])
  const data=useMemo(()=>({messages,onFeedback,onRetry,speech}),[messages,onFeedback,onRetry,speech])
  const rows=useMemo(()=>bubbleLayout(messages,Boolean(onFeedback),Boolean(onRetry)),[messages,onFeedback,onRetry])
  const firstId=messages[0]?.id
  const hasMessages=messages.length>0
  const historyAnchor=useRef<ReturnType<typeof readAnchor>|null>(null)
  const [historyRequest,setHistoryRequest]=useState(0)
  const scroller = () => list.current?.scrollBoxNativeElement ??
    list.current?.nativeElement.querySelector<HTMLElement>('.vacp-transcript-scroll')

  function loadHistory() {
    const el=scroller()
    if (!el || !loadEarlier || loadEarlier.loading || loadEarlier.available===false || firstId===undefined) return
    historyAnchor.current=readAnchor(el,firstId)
    // Run the layout check even if an offline reader ignores the request.
    setHistoryRequest(n=>n+1)
    loadEarlier.onLoad()
  }
  function trackPosition(el:HTMLElement) {
    const {bottom,top}=scrollPosition(el)
    if (followLatest.current!==bottom) {
      followLatest.current=bottom
      setAwayFromLatest(!bottom)
    }
    if (historyAnchor.current) historyAnchor.current.top=el.scrollTop
    if (top && !nearTop.current) loadHistory()
    nearTop.current=top
  }

  useLayoutEffect(()=>{
    const el=scroller()
    const anchor=historyAnchor.current
    if (!anchor) return
    const top=settleAnchor(el,anchor,firstId,loadEarlier?.loading)
    if (top==='pending') return
    historyAnchor.current=null
    if (el && top!==undefined) {
      el.scrollTop=top
      followLatest.current=scrollPosition(el).bottom
      setAwayFromLatest(!followLatest.current)
    }
  },[historyRequest,firstId,loadEarlier?.loading])

  useLayoutEffect(()=>{
    const el=scroller()
    if (!el || !hasMessages) {
      followLatest.current=true
      nearTop.current=false
      setAwayFromLatest(false)
      return
    }
    // Deltas that do not affect layout need no scroll reads or writes.
    const follow=()=>{
      if (followLatest.current && !historyAnchor.current) el.scrollTop=el.scrollHeight
    }
    follow()
    const observer=new ResizeObserver(follow)
    observer.observe(el)
    if (el.lastElementChild) observer.observe(el.lastElementChild)
    return ()=>observer.disconnect()
  },[hasMessages])

  return <div role="region" aria-label="会话消息" className="vacp-chat-transcript">
    {hasMessages ? <div className="vacp-message-history" onScrollCapture={event=>{
      const el=scroller()
      if (el && event.target===el) trackPosition(el)
    }}>
      {loadEarlier && <div className="vacp-history-loader" role="status">
        {loadEarlier.available === false
          ? <Typography.Text type="secondary">已加载全部消息</Typography.Text>
          : <>
            {loadEarlier.error && <Typography.Text type="secondary">{loadEarlier.error}</Typography.Text>}
            <Button size="small" type={loadEarlier.error?'link':'text'} loading={loadEarlier.loading}
              aria-label="加载更早的消息" onClick={loadHistory}>{loadEarlier.error?'重试':'加载更早的消息'}</Button>
          </>}
      </div>}
      <TranscriptContext.Provider value={data}>
        <TranscriptList list={list} rows={rows} compact={compact} day={new Date().setHours(0,0,0,0)}
          assistantName={assistantName} assistantAvatarSize={assistantAvatarSize}/>
      </TranscriptContext.Provider>
      {awayFromLatest && <Button className="vacp-message-latest" size="small" shape="round" icon={<ArrowDownOutlined />}
        onClick={() => {
          historyAnchor.current=null
          list.current?.nativeElement.focus({preventScroll:true})
          const instant=window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
            messages.some(message=>message.status==='streaming' || message.status==='loading')
          list.current?.scrollTo({top:'bottom',behavior:instant?'instant':'smooth'})
        }}>回到最新消息</Button>}
    </div>
      : <div className="vacp-chat-empty">{loadEarlier?.available
        ? <Button loading={loadEarlier.loading} onClick={loadEarlier.onLoad}>加载更早的消息</Button>
        : empty ?? <Typography.Text type="secondary">暂无消息</Typography.Text>}</div>}
  </div>
}
