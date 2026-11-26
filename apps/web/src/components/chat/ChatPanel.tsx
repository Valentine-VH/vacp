import type { ReactNode } from 'react'
import { Flex, Typography } from 'antd'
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
}

export function ChatPanel({ composer, composerFooter, conversations, conversationActions, conversationFooter, welcome, header, status, empty, ...transcript }: ChatPanelProps) {
  return <div className={conversations ? 'vacp-chat-layout' : undefined}>
    {conversations && <aside aria-label="会话列表" className="vacp-chat-conversations">
      <Flex align="center" justify="space-between" gap={8} wrap className="vacp-chat-list-heading">
        <Typography.Text strong>会话</Typography.Text>
        {conversationActions}
      </Flex>
      <Conversations {...conversations} />
      {conversationFooter}
    </aside>}
    <Flex vertical gap={12} className="vacp-chat-main">
      {header}
      <ChatTranscript {...transcript} empty={welcome ? <Welcome {...welcome} /> : empty} />
      {status}
      {composer && <ChatComposer {...composer} />}
      {composerFooter}
    </Flex>
  </div>
}
