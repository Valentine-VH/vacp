import { useNativeBack } from '@vacp/mobile-ui'
import { useEffect, useId, useImperativeHandle, useRef, useState, type ComponentPropsWithRef, type ComponentRef, type DragEvent, type ReactNode, type Ref } from 'react'
import { Badge, Button, Flex, Image, Input } from 'antd'
import { BulbOutlined, FileTextOutlined, OrderedListOutlined, PaperClipOutlined, PartitionOutlined } from '@ant-design/icons'
import { CameraOutlined, CloseOutlined, PictureOutlined, PlusOutlined } from '@ant-design/icons'
import { MobileSheet } from '../../mobile/MobileSheet'
import { Attachments, Prompts, Sender, Suggestion, type AttachmentsProps, type PromptsProps,
  type SenderProps, type SuggestionProps } from '@ant-design/x'
import './chat.css'
import './composer.css'

export type ChatSenderRef = ComponentRef<typeof Sender>

export type ChatComposerProps = {
  value: string
  onChange: (value: string) => void
  onSubmit: (value: string) => void
  placeholder?: string
  submitLabel?: string
  maxLength?: number
  disabled?: boolean
  submitting?: boolean
  compact?: boolean
  attachments?: AttachmentsProps
  prompts?: PromptsProps
  suggestions?: Pick<SuggestionProps, 'items' | 'onSelect'>
  suggestionTrigger?: ReactNode
  onOpenCommands?: () => void
  attachmentNotice?: string
  openAttachmentsRef?: Ref<() => void>
  speech?: SenderProps['allowSpeech']
  context?: ReactNode
  tools?: ReactNode
  endTools?: ReactNode
  /** 透传到输入框的键盘处理；返回 false 可拦截回车发送（用于斜杠命令菜单选中）。 */
  onKeyDown?: ComponentPropsWithRef<typeof Sender>['onKeyDown']
  /** 处理进行中且输入为空时发送按钮切换为终止按钮；一旦有草稿即恢复发送（发送即排队或引导）。 */
  stopping?: boolean
  onStop?: () => void
  senderRef?: Ref<ChatSenderRef>
}

function ComposerInput(props: ComponentPropsWithRef<typeof Input.TextArea>) {
  return <Input.TextArea {...props} aria-label="聊天消息" />
}

const composerComponents = { input: ComposerInput }
const noDropOverlay = () => null
/** 默认输入建议条目；导出供带命令目录的输入区（如 DSH 会话）与命令项合并展示。 */
export const defaultPromptItems: { key: string; label: string; value: string; icon: ReactNode }[] = [
  { key:'summarize', label: '总结对话', value: '请总结这段对话的重点。', icon: <FileTextOutlined /> },
  { key:'todos', label: '提取待办', value: '请列出目前的待办事项。', icon: <OrderedListOutlined /> },
  { key:'next', label: '规划下一步', value: '根据目前的进展，下一步可以怎么做？', icon: <PartitionOutlined /> },
]
const defaultSuggestions: NonNullable<ChatComposerProps['suggestions']> = { items: defaultPromptItems }

function supportsDictation() {
  if (typeof window === 'undefined' || !window.isSecureContext) return false
  const browser = window as Window & {
    SpeechRecognition?: unknown
    webkitSpeechRecognition?: unknown
    Capacitor?: { getPlatform?: () => string }
  }
  // The Android shell has no native speech service or microphone permission.
  if (browser.Capacitor?.getPlatform?.() === 'android') return false
  return typeof browser.SpeechRecognition === 'function' || typeof browser.webkitSpeechRecognition === 'function'
}

export function ChatComposer({ value, onChange, onSubmit, placeholder = '输入消息', submitLabel='发送消息', maxLength,
  disabled, submitting, compact = false, attachments, prompts, suggestions = defaultSuggestions,
  suggestionTrigger, onOpenCommands, attachmentNotice, openAttachmentsRef, speech = supportsDictation(), context, tools, endTools, onKeyDown, stopping, onStop, senderRef }: ChatComposerProps) {
  const inputRef = useRef<ChatSenderRef>(null)
  useImperativeHandle(senderRef, () => inputRef.current!, [])
  const attachmentsRef = useRef<ComponentRef<typeof Attachments>>(null)
  const camera=useRef<HTMLInputElement>(null)
  const gallery=useRef<HTMLInputElement>(null)
  const [actionsOpen,setActionsOpen]=useState(false)
  useNativeBack('popup',compact && actionsOpen,()=>setActionsOpen(false))
  const [attachmentOpen, setAttachmentOpen] = useState(false)
  const [imageOpen,setImageOpen]=useState(false)
  useNativeBack('popup',compact && imageOpen,()=>setImageOpen(false))
  const [suggestionOpen, setSuggestionOpen] = useState(false)
  useNativeBack('overlay', compact && attachmentOpen, () => setAttachmentOpen(false))
  useNativeBack('popup', compact && suggestionOpen, () => setSuggestionOpen(false))
  const [dragging,setDragging] = useState(false)
  const dragDepth = useRef(0)
  const detailsId = useId()
  // 生成中不禁用发送：执行中发送即排队，由队列条提供引导入口。
  const cannotSend = Boolean(disabled || submitting)
  const canAttach = Boolean(attachments && !cannotSend && !attachments.disabled)
  useImperativeHandle(openAttachmentsRef, () => () => { if (canAttach) setAttachmentOpen(true) }, [canAttach])
  const count = attachments?.items?.length ?? 0
  useEffect(()=>{ setAttachmentOpen(count>0) },[count])
  const pendingAttachments = attachments?.items?.some(file => file.status !== 'done')
  const readyAttachments = count > 0 && !pendingAttachments
  const overLimit = maxLength !== undefined && value.length > maxLength
  const showSuggestions = typeof suggestions.items === 'function' || suggestions.items.length > 0
  const bundledSuggestions=compact && !suggestionTrigger && suggestions===defaultSuggestions
  const more=compact && (attachments || onOpenCommands || bundledSuggestions)
  const nearLimit = maxLength !== undefined && value.length >= maxLength * 0.9
  const sendDisabled = cannotSend || overLimit || pendingAttachments || (!value.trim() && !readyAttachments)
  // 空文本时展示终止；输入文本后换回发送，以便排队或引导当前回合。
  const showStop = Boolean(stopping && onStop) && !value.trim() && !readyAttachments

  const selectSuggestion: NonNullable<SuggestionProps['onSelect']> = (phrase, path) => {
    if (cannotSend) return
    if (suggestions.onSelect) suggestions.onSelect(phrase, path)
    else onChange(value + (value && !/\s$/.test(value) ? '\n' : '') + phrase)
    inputRef.current?.focus({ cursor: 'end' })
  }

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
  function picked(input:HTMLInputElement) {
    addFiles(Array.from(input.files??[]))
    input.value=''
  }
  async function removeAttachment(file:NonNullable<AttachmentsProps['items']>[number]) {
    if(!canAttach || !attachments?.items || !attachments.onChange)return
    if(attachments.onRemove && await attachments.onRemove(file)===false)return
    attachments.onChange({file:{...file,status:'removed'},fileList:attachments.items.filter(item=>item.uid!==file.uid)})
  }
  function choose(key:string) {
    setActionsOpen(false)
    if(key==='selected'){setAttachmentOpen(true);return}
    if(cannotSend)return
    if(key==='commands')onOpenCommands?.()
    if(canAttach){
      if(key==='camera')camera.current?.click()
      if(key==='gallery')gallery.current?.click()
      if(key==='files')attachmentsRef.current?.fileNativeElement?.click()
    }
    const suggestion=defaultPromptItems.find(item=>item.key===key)
    if(suggestion && bundledSuggestions)selectSuggestion(suggestion.value,[suggestion])
  }
  function tile(key:string,icon:ReactNode,label:string,blocked=false) {
    return {key,disabled:blocked,icon,label}
  }
  function endDrag() {
    dragDepth.current=0
    setDragging(false)
  }

  return <Flex vertical gap={8} className={compact ? 'vacp-compose vacp-chat-input-dock' : 'vacp-compose'}>
    {more && <>
      {attachments && <>
        <input hidden ref={camera} type="file" aria-label="拍照" accept="image/*" capture="environment" onChange={e=>picked(e.currentTarget)}/>
        <input hidden ref={gallery} type="file" aria-label="选择图片" accept="image/*" multiple={attachments.multiple} onChange={e=>picked(e.currentTarget)}/>
      </>}
      <MobileSheet title="添加与工具" open={actionsOpen} onClose={()=>setActionsOpen(false)}>
        {actionsOpen && <Prompts classNames={{list:'mw-compose-grid',item:'mw-compose-tile'}} wrap
          items={[
            ...(attachments?[
              tile('gallery',<PictureOutlined/>,'相册',!canAttach),
              tile('camera',<CameraOutlined/>,'拍照',!canAttach),
              tile('files',<PaperClipOutlined/>,'文件',!canAttach),
            ]:[]),
            ...(onOpenCommands?[tile('commands',<BulbOutlined/>,'指令与建议',cannotSend)]:[]),
            ...(bundledSuggestions?defaultPromptItems.map(item=>tile(item.key,item.icon,item.label,cannotSend)):[]),
          ]} onItemClick={({data})=>choose(data.key)}/>}
        {actionsOpen && !!count && <section className="mw-compose-files" aria-label="已选附件">
          <strong>已选附件 · {count}</strong>
          {attachments?.items?.map(file=><div key={file.uid}>
            <button type="button" onClick={()=>choose('selected')}><PaperClipOutlined/><span>{file.name}</span></button>
            <Button type="text" icon={<CloseOutlined/>} disabled={!canAttach} aria-label={'移除 '+file.name}
              onClick={()=>void removeAttachment(file)}/>
          </div>)}
        </section>}
        {attachmentNotice && <p className="mw-compose-note">{attachmentNotice}</p>}
      </MobileSheet>
    </>}
    {Boolean(prompts?.items?.length) && <Prompts {...prompts} />}
    {overLimit && <div role="alert" style={{color:'var(--ant-color-error, #cf1322)'}}>
      已超出单条消息上限 {value.length-maxLength} 个字符，请分段发送。
    </div>}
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
    <Sender ref={inputRef} components={composerComponents} value={value} onChange={onChange} onKeyDown={onKeyDown} onSubmit={text => {
      if (!sendDisabled && (maxLength===undefined || text.length<=maxLength) && (text.trim() || readyAttachments)) {
        onSubmit(text)
      }
    }} disabled={disabled || undefined} loading={submitting}
      placeholder={placeholder} autoSize={{ minRows: 1, maxRows: compact ? 4 : 6 }}
      allowSpeech={speech} suffix={speech || nearLimit ? (_, { components: { SpeechButton } }) =>
        <Flex align="center" gap={4}>
          {nearLimit && <span className="vacp-compose-count" aria-label={`已输入 ${value.length} 字，上限 ${maxLength} 字`}>
            {value.length}/{maxLength}
          </span>}
          {speech && <SpeechButton aria-label="语音输入" title="语音输入" disabled={cannotSend || undefined} />}
        </Flex> : false}
      onPasteFile={attachments ? files=>addFiles(Array.from(files)) : undefined}
      header={<>
        {context && <Flex gap={6} align="center" wrap className="vacp-chat-compose-context">{context}</Flex>}
        {attachments && <Sender.Header title={count ? `附件 · ${count}` : '附件'}
          open={attachmentOpen} onOpenChange={setAttachmentOpen} forceRender>
          <div id={detailsId} aria-label="附件详情">
            <Image.PreviewGroup preview={{open:imageOpen,onOpenChange:setImageOpen}}>
            <Attachments beforeUpload={attachments.customRequest || attachments.action ? undefined : () => false}
              {...attachments} getDropContainer={noDropOverlay} ref={attachmentsRef} disabled={!canAttach} />
            </Image.PreviewGroup>
          </div>
        </Sender.Header>}
      </>}
      footer={(_, { components: { SendButton } }) =>
        <Flex justify="space-between" align="center" gap={compact ? 4 : 8} wrap={!compact} className="vacp-chat-toolbar">
          <Flex gap={compact ? 2 : 8} align="center" wrap={!compact} className="vacp-chat-start-tools">
            {more && <Badge count={count} size="small" offset={[-4,6]}>
              <Button type="text" shape="circle" className="mw-compose-add" icon={<PlusOutlined/>} disabled={cannotSend && !count}
                aria-label="添加与工具" title="添加与工具" aria-haspopup="dialog" aria-expanded={actionsOpen} onClick={()=>setActionsOpen(true)}/>
            </Badge>}
            {!compact && attachments && <Badge count={count} size="small">
              <Button size="small" type={attachmentOpen?'default':'text'} icon={<PaperClipOutlined />}
                disabled={!canAttach && !count} aria-label={count?'附件 · '+count:'附件'} title="附件"
                aria-expanded={attachmentOpen} aria-controls={detailsId} onClick={()=>setAttachmentOpen(open=>!open)}/>
            </Badge>}
            {!bundledSuggestions && !(compact && onOpenCommands) && (suggestionTrigger ?? (showSuggestions && <Suggestion items={suggestions.items} onSelect={selectSuggestion}
              open={suggestionOpen && !cannotSend} onOpenChange={setSuggestionOpen}
              classNames={{ popup: 'vacp-compose-suggestions' }}>
              {({ onTrigger, onKeyDown, open }) => <Button size="small" type={open ? 'default' : 'text'}
                icon={<BulbOutlined />} aria-label="输入建议" title="输入建议" disabled={cannotSend}
                aria-haspopup="menu" aria-expanded={open} onClick={() => onTrigger(!open)}
                onKeyDown={event => {
                  if (!open && ['Enter', ' ', 'ArrowDown'].includes(event.key)) {
                    event.preventDefault()
                    event.stopPropagation()
                    onTrigger(true)
                  } else onKeyDown(event)
                }}>
                {!compact && '输入建议'}
              </Button>}
            </Suggestion>))}
            {tools}
          </Flex>
          <Flex gap={compact ? 4 : 6} align="center" justify="flex-end" wrap={!compact} className="vacp-chat-end-tools">
            {!compact && <span className="vacp-chat-hint">Shift + Enter 换行</span>}
            {endTools}
            {showStop
              ? <Button aria-label="终止处理" title="终止当前处理" shape={compact ? 'circle' : 'default'} type="primary"
                  className={compact ? 'vacp-chat-send-icon' : 'vacp-compose-send'} onClick={onStop}>
                  <span className="vacp-chat-stop-icon" aria-hidden="true"/>{!compact && '终止'}
                </Button>
              : <SendButton aria-label={submitLabel} title={submitLabel} shape={compact ? 'circle' : 'default'}
                className={compact ? 'vacp-chat-send-icon' : 'vacp-compose-send'}
                disabled={sendDisabled} loading={submitting}>{!compact && (submitLabel==='发送消息'?'发送':submitLabel)}</SendButton>}
          </Flex>
        </Flex>} />
      {canAttach && dragging && <div className="vacp-chat-file-drop">
        松开即可添加附件
      </div>}
    </div>
  </Flex>
}
