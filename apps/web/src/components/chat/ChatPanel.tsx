import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { Button, Flex, Spin, Typography } from 'antd'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { PetCompanion, useMobileViewport, useServiceRecovering, type PetState } from '@vacp/mobile-ui'
import { Conversations, Welcome, type ConversationsProps, type WelcomeProps } from '@ant-design/x'
import { useWorkbench } from '../../mobile/transport'
import { maxStreamRetries, offlineAttempt } from '../../mobile/watch'
import { ChatComposer, type ChatComposerProps } from './ChatComposer'
import { ChatTranscript, type ChatTranscriptProps } from './ChatTranscript'

export type ChatPanelProps = ChatTranscriptProps & {
  composer?: ChatComposerProps
  /** 自带草稿状态的输入区（用于把键入重渲染隔离在输入框内）。提供时优先于 composer。 */
  composerNode?: ReactNode
  composerFooter?: ReactNode
  conversations?: ConversationsProps
  conversationActions?: ReactNode
  conversationFilter?: ReactNode
  conversationFooter?: ReactNode
  welcome?: WelcomeProps
  header?: ReactNode
  sidePanel?: ReactNode
  backLabel?: string
  status?: ReactNode
  mobileThreadOpen?: boolean
  onMobileBack?: () => void
  petState?: PetState
}

export function DesktopChatWorkbench({title, controls, children}:{
  title:string; controls?:ReactNode; children:ReactNode
}) {
  return <section className="desktop-chat-workbench" aria-label={title}>
    <header className="desktop-chat-controls">
      <h1>{title}</h1>
      {controls}
    </header>
    {children}
  </section>
}

export function ChatHeading({title,subtitle,actions}:{title:string;subtitle?:ReactNode;actions?:ReactNode}) {
  return <div className="vacp-chat-heading">
    <div className="vacp-chat-identity"><strong title={title}>{title}</strong>{subtitle && <small>{subtitle}</small>}</div>
    {actions}
  </div>
}

export function ChatReconnect({attempt,onRetry}:{attempt:number;onRetry:()=>void}) {
  const recovering=useServiceRecovering()
  if (recovering || attempt===0) return null
  if (attempt===offlineAttempt) return <Typography.Text type="secondary" role="status">网络离线</Typography.Text>
  const stopped=attempt>maxStreamRetries
  return stopped ? <Button size="small" onClick={onRetry}>已断开 · 重连</Button> :
    <span role="status" aria-label={`正在恢复会话（${attempt}/${maxStreamRetries}）`}><Spin size="small"/></span>
}

export function ChatPanel({ composer, composerNode, composerFooter, conversations, conversationActions, conversationFilter, conversationFooter, welcome, header, status, empty, sidePanel, backLabel='返回 Chat 会话列表',
  mobileThreadOpen, onMobileBack, petState, ...transcript }: ChatPanelProps) {
  const mobileViewport = useMobileViewport()
  const { compact } = useWorkbench()
  const compactThread = (mobileViewport || compact) && mobileThreadOpen
  const heading=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    if (compactThread) heading.current?.focus({preventScroll:true})
  },[compactThread,conversations?.activeKey])
  const thread = <Flex vertical gap={12} className="vacp-chat-main">
      <div className="vacp-chat-thread-heading" hidden={!header} ref={heading} tabIndex={compactThread?-1:undefined}>
        {onMobileBack && <Button className="vacp-mobile-back" type="text" icon={<ArrowLeftOutlined />}
          aria-label={backLabel} onClick={onMobileBack} />}
        {header}
      </div>
      <ChatTranscript key={'messages-' + (conversations?.activeKey ?? '')} {...transcript} empty={welcome ? <Welcome {...welcome} /> : empty} />
      {status && <div className="vacp-chat-status">{status}</div>}
      {!compactThread && petState && <div className="vacp-desktop-companion"><PetCompanion activity={petState} fitted /></div>}
      {compactThread && (composerFooter || petState) && <div className="vacp-chat-thread-footer">
        {composerFooter}
        {petState && <div className="vacp-chat-footer-pet"><PetCompanion activity={petState} fitted /></div>}
      </div>}
      {composerNode ?? (composer && <ChatComposer key={'composer-' + (conversations?.activeKey ?? '')} {...composer} />)}
      {!compactThread && composerFooter}
    </Flex>
  if (!conversations) return thread
  return <div className={`vacp-chat-layout${mobileThreadOpen ? ' mobile-thread-open' : ''}`}
    data-has-sessions={Boolean(conversations.items?.length) || undefined}>
    <aside aria-label="会话列表" className="vacp-chat-conversations">
      <Flex align="center" justify="space-between" gap={8} wrap className="vacp-chat-list-heading">
        <Typography.Text strong>会话</Typography.Text>
        {conversationActions}
      </Flex>
      {conversationFilter}
      <Conversations {...conversations} items={conversations.items?.map(item=>'label' in item && typeof item.label==='string' ? {
        ...item,label:<button type="button" className="vacp-chat-conversation-button" disabled={item.disabled}
          title={item.label} aria-current={item.key===conversations.activeKey || undefined}>{item.label}</button>,
      } : item)} />
      {conversationFooter}
    </aside>
    {thread}
    {sidePanel && <aside aria-label="群成员" className="vacp-chat-side-panel">{sidePanel}</aside>}
  </div>
}
