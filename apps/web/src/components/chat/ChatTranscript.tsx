import { memo, useLayoutEffect, useRef, useState, type ComponentRef, type ReactNode } from 'react'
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

export type ChatLoadEarlier = { loading: boolean; available: boolean | undefined; onLoad: () => void }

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
      {message.summary}
    </Think>}
    {assistant && Boolean(message.steps?.length) && <ThoughtChain items={message.steps} />}
    {assistant && message.progress}
    {message.delivery ? <TeamDeliverables delivery={message.delivery}>{body}</TeamDeliverables> :
      assistant ? body : message.text && <div className="vacp-chat-plain">{message.text}</div>}
    {assistant && message.afterBody}
    {message.files?.length ? <TranscriptFiles files={message.files} /> : null}
    {message.sources?.length ? <MessageSources title="参考来源" items={message.sources} /> : null}
  </Flex>
})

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

export function ChatTranscript({ messages, assistantName = '助手', assistantAvatarSize = 34, empty, loadEarlier, onFeedback, onRetry }: ChatTranscriptProps) {
  const list = useRef<ComponentRef<typeof Bubble.List>>(null)
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const followLatest = useRef(true)
  const nearTop = useRef(false)
  const speech = useMessageSpeech(messages)
  const historyAnchor = useRef<{id:unknown; top:number; height:number} | null>(null)
  const hasMessages = messages.length > 0
  const scroller = () => list.current?.scrollBoxNativeElement ??
    list.current?.nativeElement.querySelector<HTMLElement>('.vacp-transcript-scroll')

  function loadHistory() {
    const el = scroller()
    if (!el || !loadEarlier || loadEarlier.loading || loadEarlier.available === false) return
    historyAnchor.current = {id:messages[0]?.id, top:el.scrollTop, height:el.scrollHeight}
    loadEarlier.onLoad()
  }
  useLayoutEffect(() => {
    const el = scroller()
    if (!el) return
    const anchor = historyAnchor.current
    if (anchor && messages.some(message=>message.id===anchor.id) && messages[0]?.id!==anchor.id) {
      el.scrollTop = anchor.top + el.scrollHeight - anchor.height
      followLatest.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 8
      setAwayFromLatest(!followLatest.current)
      historyAnchor.current = null
    } else if (followLatest.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [messages])
  useLayoutEffect(() => {
    const el = scroller()
    if (!el || !hasMessages) return
    const observer = new ResizeObserver(() => {
      if (followLatest.current) el.scrollTop = el.scrollHeight
    })
    observer.observe(el)
    if (el.lastElementChild) observer.observe(el.lastElementChild)
    return () => observer.disconnect()
  }, [hasMessages])
  const items: BubbleItemType[] = messages.map(message => {
    const assistant = message.role === 'assistant'
    const author = message.author ?? (assistant ? assistantName : '你')
    const live = message.status === 'streaming'
    const settled = !live && message.status !== 'loading'
    const feedback = assistant && onFeedback && settled && message.status !== 'error'
    const retry = assistant && onRetry && settled
    const actions: NonNullable<ActionsProps['items']> = [
      ...(retry ? [{ key: 'retry', label: '重新生成', icon: <ReloadOutlined />, onItemClick: () => onRetry(message) }] : []),
      ...(settled ? message.actions ?? [] : []),
    ]
    const footer = settled && (message.text || feedback || actions.length) ? <Flex align="center" gap={4} wrap className="vacp-message-actions">
      {message.text && <MessageTextActions message={message} speech={speech} />}
      {feedback && <Actions.Feedback value={message.feedback ?? 'default'}
        onChange={value => onFeedback(message, value)} />}
      {Boolean(actions.length) && <Actions items={actions.map(accessibleAction)} />}
    </Flex> : undefined
    const waiting = message.status === 'loading'
    const statusLabel = live ? '生成中' : waiting ? '正在处理' : message.status === 'error' ? '执行失败' : message.status === 'aborted' ? '已停止' : undefined
    return {
      key: message.id,
      role: message.role,
      content: <MessageContent message={message} />,
      status: message.status === 'streaming' ? 'updating' : message.status === 'aborted' ? 'abort' : message.status ?? 'success',
      streaming: live,
      loading: waiting && !message.text && !message.progress && !message.summary && !message.steps?.length && !message.files?.length && !message.sources?.length,
      loadingRender: () => <div className="vacp-message-pending" role="status"><span>{author}</span><LoadingOutlined /> 正在处理</div>,
      placement: assistant || message.own===false ? 'start' : 'end',
      shape: assistant ? 'default' : 'corner',
      variant: assistant ? 'borderless' : 'filled',
      avatar: message.avatar ?? (assistant ? <Avatar size={assistantAvatarSize} className="vacp-chat-avatar">{author.slice(0, 1)}</Avatar> : undefined),
      header: <Flex align="baseline" gap={8} wrap className="vacp-message-meta">
        <strong>{author}</strong>
        {message.timestamp && <time dateTime={message.timestamp}>{new Date(message.timestamp).toLocaleString('zh-CN')}</time>}
        {statusLabel && <span className="vacp-message-status" data-status={message.status} role="status">{statusLabel}</span>}
      </Flex>,
      classNames: { content: assistant ? 'vacp-chat-assistant' : 'vacp-chat-user' },
      footer,
    }
  })
  return <div role="region" aria-label="会话消息" className="vacp-chat-transcript">
    {items.length ? <div className="vacp-message-history">
      {loadEarlier && <div className="vacp-history-loader" role="status">
        {loadEarlier.available === false
          ? <Typography.Text type="secondary">已加载全部消息</Typography.Text>
          : <Button size="small" type="text" loading={loadEarlier.loading}
              aria-label="加载更早的消息" onClick={loadHistory}>加载更早的消息</Button>}
      </div>}
      <Bubble.List ref={list} items={items} autoScroll={false} classNames={{scroll:'vacp-transcript-scroll'}} tabIndex={-1}
        onScroll={event => {
          const el = event.currentTarget
          const extent = el.scrollHeight - el.clientHeight
          const fromBottom = extent - el.scrollTop
          followLatest.current = fromBottom <= 8
          setAwayFromLatest(!followLatest.current)
          if (historyAnchor.current?.height === el.scrollHeight) historyAnchor.current.top = el.scrollTop
          const atTop=extent>24 && el.scrollTop<=24
          if (atTop && !nearTop.current) loadHistory()
          nearTop.current=atTop
        }} />
      {awayFromLatest && <Button className="vacp-message-latest" size="small" shape="round" icon={<ArrowDownOutlined />}
        onClick={() => {
          list.current?.nativeElement.focus({ preventScroll: true })
          list.current?.scrollTo({ top: 'bottom', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' })
        }}>回到最新消息</Button>}
    </div>
      : <div className="vacp-chat-empty">{loadEarlier?.available
        ? <Button loading={loadEarlier.loading} onClick={loadEarlier.onLoad}>加载更早的消息</Button>
        : empty ?? <Typography.Text type="secondary">暂无消息</Typography.Text>}</div>}
  </div>
}
