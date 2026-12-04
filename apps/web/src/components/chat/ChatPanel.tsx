import type { ReactNode } from 'react'
import { Button, Flex, Typography } from 'antd'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { useMobileViewport, type PetState } from '@vacp/mobile-ui'
import { Conversations, Welcome, type ConversationsProps, type WelcomeProps } from '@ant-design/x'
import { useWorkbench } from '../../mobile/transport'
import { ChatComposer, type ChatComposerProps } from './ChatComposer'
import { ChatTranscript, type ChatTranscriptProps } from './ChatTranscript'

export type ChatPanelProps = ChatTranscriptProps & {
  composer?: ChatComposerProps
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

export function ChatHeading({title,subtitle,actions}:{title:string;subtitle?:ReactNode;actions?:ReactNode}) {
  return <div className="vacp-chat-heading">
    <div className="vacp-chat-identity"><strong title={title}>{title}</strong>{subtitle && <small>{subtitle}</small>}</div>
    {actions}
  </div>
}

export function ChatPanel({ composer, composerFooter, conversations, conversationActions, conversationFilter, conversationFooter, welcome, header, status, empty, sidePanel, backLabel='返回 Chat 会话列表',
  mobileThreadOpen, onMobileBack, petState, ...transcript }: ChatPanelProps) {
  const mobileViewport = useMobileViewport()
  const { compact } = useWorkbench()
  const compactThread = (mobileViewport || compact) && mobileThreadOpen
  const thread = <Flex vertical gap={12} className="vacp-chat-main">
      <div className="vacp-chat-thread-heading" hidden={!header}>
        {onMobileBack && <Button className="vacp-mobile-back" type="text" icon={<ArrowLeftOutlined />}
          aria-label={backLabel} onClick={onMobileBack} />}
        {header}
      </div>
      <ChatTranscript key={'messages-' + (conversations?.activeKey ?? '')} {...transcript} mobileStats={compactThread ? composerFooter : undefined} petState={compactThread ? petState : undefined} empty={welcome ? <Welcome {...welcome} /> : empty} />
      {status}
      {composer && <ChatComposer key={'composer-' + (conversations?.activeKey ?? '')} {...composer} />}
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
