import { useNativeBack } from '@vacp/mobile-ui'
import { useId, useRef, useState, type ComponentPropsWithRef, type ComponentRef, type DragEvent, type ReactNode, type Ref } from 'react'
import { Badge, Button, Flex, Input, Typography } from 'antd'
import { PaperClipOutlined } from '@ant-design/icons'
import { Attachments, Prompts, Sender, Suggestion, type AttachmentsProps, type PromptsProps,
  type SenderProps, type SuggestionProps } from '@ant-design/x'
import './chat.css'

export type ChatSenderRef = ComponentRef<typeof Sender>

export type ChatComposerProps = {
  value: string
  onChange: (value: string) => void
  onSubmit: (value: string) => void
  onStop?: () => void
  placeholder?: string
  maxLength?: number
  disabled?: boolean
  submitting?: boolean
  generating?: boolean
  compact?: boolean
  attachments?: AttachmentsProps
  prompts?: PromptsProps
  suggestions?: Pick<SuggestionProps, 'items' | 'onSelect'>
  speech?: SenderProps['allowSpeech']
  tools?: ReactNode
  endTools?: ReactNode
  senderRef?: Ref<ChatSenderRef>
}

function ComposerInput(props: ComponentPropsWithRef<typeof Input.TextArea>) {
  return <Input.TextArea {...props} aria-label="聊天消息" />
}

const composerComponents = { input: ComposerInput }
const noDropOverlay = () => null

export function ChatComposer({ value, onChange, onSubmit, onStop, placeholder = '输入消息', maxLength,
  disabled, submitting, generating, compact = false, attachments, prompts, suggestions, speech, tools, endTools, senderRef }: ChatComposerProps) {
  const attachmentsRef = useRef<ComponentRef<typeof Attachments>>(null)
  const [attachmentOpen,setAttachmentOpen] = useState(false)
  useNativeBack('overlay',compact && attachmentOpen,()=>setAttachmentOpen(false))
  const [dragging,setDragging] = useState(false)
  const dragDepth = useRef(0)
  const detailsId = useId()
  const cannotSend = Boolean(disabled || submitting || generating)
  const canAttach = Boolean(attachments && !cannotSend && !attachments.disabled)
  const count = attachments?.items?.length ?? 0
  const readyAttachments = attachments?.items?.some(file => file.status === 'done')
  const updateText = (text: string) => onChange(text.slice(0, maxLength))

  function addFiles(files:File[]) {
    const input = attachmentsRef.current?.fileNativeElement
    if (!canAttach || !files.length || !input) return
    const transfer = new DataTransfer()
    files.forEach(file=>transfer.items.add(file))
    input.files = transfer.files
    input.dispatchEvent(new Event('change',{bubbles:true}))
    setAttachmentOpen(true)
  }

  const hasFiles = (event:DragEvent<HTMLElement>) => event.dataTransfer.types.includes('Files')
  function endDrag() {
    dragDepth.current=0
    setDragging(false)
  }

  return <Flex vertical gap={8} className={compact ? 'vacp-chat-input-dock' : undefined}>
    {Boolean(prompts?.items?.length) && <Prompts {...prompts} />}
    <div className="vacp-chat-composer"
      onDragEnter={event=>{
        if (!canAttach || !hasFiles(event)) return
        event.preventDefault()
        dragDepth.current++
        setDragging(true)
      }}
      onDragOver={event=>{
        if (!hasFiles(event)) return
        event.preventDefault()
        event.dataTransfer.dropEffect=canAttach?'copy':'none'
      }}
      onDragLeave={()=>{
        if (dragDepth.current>0 && --dragDepth.current===0) endDrag()
      }}
      onDropCapture={event=>{
        if (!hasFiles(event)) return
        event.preventDefault()
        event.stopPropagation()
        endDrag()
        addFiles(Array.from(event.dataTransfer.files))
      }}>
    <Sender ref={senderRef} components={composerComponents} value={value} onChange={updateText} onSubmit={text => {
      if (!cannotSend && (text.trim() || readyAttachments)) {
        setAttachmentOpen(false)
        onSubmit(text)
      }
    }} disabled={disabled} loading={submitting} placeholder={placeholder} autoSize={{ minRows: compact ? 1 : 2, maxRows: compact ? 4 : 6 }}
      allowSpeech={speech} suffix={false}
      onPasteFile={attachments ? files=>addFiles(Array.from(files)) : undefined}
      header={attachments && <Sender.Header title={count?'附件 · '+count:'附件'}
        open={attachmentOpen} onOpenChange={setAttachmentOpen} forceRender>
        <div id={detailsId} aria-label="附件详情">
          <Attachments beforeUpload={attachments.customRequest || attachments.action ? undefined : () => false}
            {...attachments} getDropContainer={noDropOverlay} ref={attachmentsRef} disabled={!canAttach} />
        </div>
      </Sender.Header>}
      footer={(_, { components: { SendButton, SpeechButton } }) => <Flex vertical gap={6}>
        {!compact && <Typography.Text type="secondary" className="vacp-chat-hint">Enter 发送 · Shift + Enter 换行</Typography.Text>}
        <Flex justify="space-between" align="center" gap={compact ? 4 : 8} wrap={!compact} className="vacp-chat-toolbar">
          <Flex gap={compact ? 2 : 8} align="center" wrap={!compact} className="vacp-chat-start-tools">
            {attachments && <Badge count={count} size="small">
              <Button size="small" type={attachmentOpen?'default':'text'} icon={<PaperClipOutlined />}
                disabled={!canAttach && !count} aria-label={count?'附件 · '+count:'附件'} title="附件"
                aria-expanded={attachmentOpen} aria-controls={detailsId} onClick={()=>setAttachmentOpen(open=>!open)}/>
            </Badge>}
            {suggestions && <Suggestion items={suggestions.items} onSelect={suggestions.onSelect ?? updateText}>
              {({ onTrigger, onKeyDown, open }) => <Button size="small" type="text" disabled={disabled}
                aria-expanded={open} onKeyDown={onKeyDown} onClick={() => onTrigger(!open)}>输入建议</Button>}
            </Suggestion>}
            {tools}
          </Flex>
          <Flex gap={compact ? 4 : 6} align="center" justify="flex-end" wrap={!compact} className="vacp-chat-end-tools">
            {endTools}
            {speech && <SpeechButton aria-label="语音输入" disabled={disabled} />}
            {generating && onStop && <Button onClick={onStop}>停止生成</Button>}
            {compact ? <SendButton aria-label="发送消息" className="vacp-chat-send-icon"
              disabled={cannotSend || (!value.trim() && !readyAttachments)} loading={submitting} />
              : <SendButton type="primary" shape="default" icon={null} aria-label="发送消息"
                disabled={cannotSend || (!value.trim() && !readyAttachments)} loading={submitting}>发送消息</SendButton>}
          </Flex>
        </Flex>
      </Flex>} />
      {canAttach && dragging && <div className="vacp-chat-file-drop">
        松开即可添加附件
      </div>}
    </div>
  </Flex>
}
