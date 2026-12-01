import type { ReactNode } from 'react'
import { Button, Flex, Typography } from 'antd'
import { ArrowLeftOutlined } from '@ant-design/icons'
import { useMobileViewport, type PetState } from '@vacp/mobile-ui'
import { Conversations, Welcome, type ConversationsProps, type WelcomeProps } from '@ant-design/x'
import { ChatComposer, type ChatComposerProps } from './ChatComposer'
import { ChatTranscript, type ChatTranscriptProps } from './ChatTranscript'

export type ChatPanelProps = ChatTranscriptProps & {
  composer?: ChatComposerProps
  composerFooter?: ReactNode
  conversations?: ConversationsProps
  conversationActions?: ReactNode
  conversationFooter?: ReactNode
  welcome?: WelcomeProps
  header?: ReactNode
  status?: ReactNode
  mobileThreadOpen?: boolean
  onMobileBack?: () => void
  petState?: PetState
}

export function ChatPanel({ composer, composerFooter, conversations, conversationActions, conversationFooter, welcome, header, status, empty,
  mobileThreadOpen, onMobileBack, petState, ...transcript }: ChatPanelProps) {
  const mobile = useMobileViewport()
  return <div className={conversations ? `vacp-chat-layout${mobileThreadOpen ? ' mobile-thread-open' : ''}` : undefined}
    data-has-sessions={Boolean(conversations?.items?.length) || undefined}>
    {conversations && <aside aria-label="会话列表" className="vacp-chat-conversations">
      <Flex align="center" justify="space-between" gap={8} wrap className="vacp-chat-list-heading">
        <Typography.Text strong>会话</Typography.Text>
        {conversationActions}
      </Flex>
      <Conversations {...conversations} />
      {conversationFooter}
    </aside>}
    <Flex vertical gap={12} className="vacp-chat-main">
      <div className="vacp-chat-thread-heading" hidden={!header}>
        {onMobileBack && <Button className="vacp-mobile-back" type="text" icon={<ArrowLeftOutlined />}
          aria-label="返回 Chat 会话列表" onClick={onMobileBack} />}
        {header}
      </div>
      <ChatTranscript {...transcript} mobileStats={mobile && mobileThreadOpen ? composerFooter : undefined} petState={mobile && mobileThreadOpen ? petState : undefined} empty={welcome ? <Welcome {...welcome} /> : empty} />
      {status}
      {composer && <ChatComposer {...composer} />}
      {!(mobile && mobileThreadOpen) && composerFooter}
    </Flex>
  </div>
}
