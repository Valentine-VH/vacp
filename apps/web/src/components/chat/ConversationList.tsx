import { useLayoutEffect, useRef, useState, useSyncExternalStore, type Ref, type ReactNode } from 'react'
import { Alert, Badge, Button, Input, Modal } from 'antd'
import { Conversations, Welcome } from '@ant-design/x'
import { EditOutlined, InboxOutlined, MessageOutlined, PushpinFilled, PushpinOutlined, RollbackOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons'
import { useNativeBack } from '@vacp/mobile-ui'
import { useWorkbench } from '../../mobile/transport'
import { hasDraft, pinFirst, unreadChat, unreadRoom, type DshTail, type RoomTail } from '../../mobile/conversation-index'
import { MobileSheet } from '../../mobile/MobileSheet'
import { SwipeActions } from '../SwipeActions'
import { chatClock } from './message-time'
import { ConversationStatus, type ConversationState } from './ConversationStatus'

const pageSize = 5

export function useConversationList(key:string, total:number, showingList:boolean) {
  const {compact,navigation}=useWorkbench()
  const countKey=key+'/count'
  const [visible,setVisible]=useState(()=>Number(navigation?.get(countKey))||pageSize)
  const scroll=useRef<number|null>(null)
  const activePage=()=>document.querySelector('.mw-page[data-active="true"]')
  function rememberPosition() {
    if (compact && showingList) scroll.current=activePage()?.scrollTop??0
  }
  useLayoutEffect(()=>{
    if (!compact || !showingList || scroll.current===null) return
    const page=activePage()
    if (page) page.scrollTop=scroll.current
    scroll.current=null
  },[compact,showingList])
  const footer=total>visible && <Button type="text" block onClick={()=>{
    const count=visible+pageSize
    setVisible(count)
    navigation?.set(countKey,String(count))
  }}>加载更多（5 条）</Button>
  return {visible,footer,rememberPosition}
}

/** 保持桌面行的原生按钮语义，点击由外层 Conversations 统一处理。 */
export function ConversationListButton({ title, status, active, disabled, sessionId }: {
  title: string; status?: ConversationState | null; active: boolean; disabled?: boolean; sessionId?: string
}) {
  return <button type="button" data-status-session={sessionId} className="vacp-chat-conversation-button vacp-session-row"
    title={title} aria-current={active || undefined} disabled={disabled}>
    <ConversationStatus part="dot" status={status}/>
    <span className="vacp-session-title">{title}</span>
    <ConversationStatus part="label" status={status}/>
  </button>
}

export type RecentConversation = {id:string;title:string;updatedAt?:number|string;detail?:string;icon?:ReactNode;status?:ConversationState|null
  channel?:string; roomTail?:RoomTail; chatTail?:DshTail; userId?:string; blank?:boolean; allowPin?:boolean}
const noop=()=>()=>{}
const emptySnapshot=()=>undefined
// A parent that needs the actual displayed rows (e.g. to refresh DSH
// statuses) can own the page and pass preparedPage to RecentConversations.
export function useConversationPage<T>(items:T[],key:(item:T)=>string,visible:number,trackPins=true) {
  const {conversations}=useWorkbench()
  const index=trackPins && items.length?conversations:undefined
  useSyncExternalStore(index?.subscribe??noop,index?.snapshot??emptySnapshot)
  return pinFirst(items,key,index,visible)
}
export type ConversationAction =
  | {kind:'rename';run:(title:string)=>Promise<void>}
  | {kind:'archive'|'restore';detail:string;run:()=>Promise<void>}
const actionLabels={rename:'重命名会话',archive:'归档会话',restore:'恢复会话'}
const actionIcons={rename:EditOutlined,archive:InboxOutlined,restore:RollbackOutlined}

export function ConversationActionDialog({item,action,onClose}:{item:RecentConversation;action:ConversationAction;onClose:()=>void}) {
  const originalTitle=item.blank?'':item.title
  const [title,setTitle]=useState(originalTitle)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  useNativeBack('popup',true,()=>{if(!busy)onClose()})
  async function apply() {
    if(busy)return
    setBusy(true);setError('')
    try {
      if(action.kind==='rename')await action.run(title.trim())
      else await action.run()
      onClose()
    } catch(cause){setError(cause instanceof Error?cause.message:'会话操作失败')}
    finally{setBusy(false)}
  }
  return <Modal title={actionLabels[action.kind]+(action.kind==='rename'?'':'？')} open
    okText={action.kind==='rename'?'保存':action.kind==='archive'?'确认归档':'恢复'} cancelText="取消"
    confirmLoading={busy} onCancel={()=>{if(!busy)onClose()}} onOk={apply}
    okButtonProps={{disabled:action.kind==='rename' && (!title.trim() || title.trim()===originalTitle)}}>
    {action.kind==='rename'?<Input autoFocus autoComplete="off" aria-label="会话名称" maxLength={80} disabled={busy}
      placeholder="输入会话名称" value={title} onChange={event=>setTitle(event.target.value)} onPressEnter={()=>{if(title.trim() && title.trim()!==originalTitle)void apply()}}/>
      :<p>「{item.title}」{action.detail}</p>}
    {error && <Alert showIcon type="error" title={error}/>}
  </Modal>
}

const dateFormat = new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric'})

function calendarDay(date:Date) {
  return Date.UTC(date.getFullYear(),date.getMonth(),date.getDate()) / 86400000
}

export function conversationDateGroup(value?:string|number,today = new Date()):string {
  if (value == null) return '日期未知'
  const age = calendarDay(today) - calendarDay(new Date(value))
  if (!Number.isFinite(age)) return '日期未知'
  if (age === 0) return '今天'
  if (age === 1) return '昨天'
  if (age > 1 && age < 7) return '近七天'
  return age < 0 ? '其他日期' : '更早'
}

export function RecentConversations({title,items,listKey,visible,actions,notice,footer,empty,onSelect,disabled,rowActions,searchable=true,containerRef,hideTitle=false,flat=false,preparedPage=false}:{
  containerRef?:Ref<HTMLElement>;hideTitle?:boolean;flat?:boolean;preparedPage?:boolean
  title:string;items:RecentConversation[];listKey:string;visible:number;actions?:ReactNode;notice?:ReactNode;footer?:ReactNode
  empty:{title:string;description?:string};onSelect:(id:string)=>void;disabled?:boolean
  rowActions?:(id:string)=>ConversationAction[];searchable?:boolean
}) {
  const {navigation,conversations,drafts} = useWorkbench()
  const [menuId,setMenuId]=useState<string>()
  const menu=items.find(item=>item.id===menuId)
  useNativeBack('overlay',!!menu,()=>setMenuId(undefined))
  const searchKey = listKey+'/search'
  const [query,setQuery] = useState(()=>navigation?.get(searchKey)??'')
  const [opened,setOpened]=useState<string>()
  const [pending,setPending]=useState<{item:RecentConversation;action:ConversationAction}>()
  useNativeBack('popup',Boolean(opened),()=>setOpened(undefined))
  const term = searchable?query.trim().toLocaleLowerCase():''
  const matches = term?items.filter(item=>item.title.toLocaleLowerCase().includes(term)):items
  const rows=useConversationPage(matches,item=>item.channel??'',visible,!preparedPage)
  function itemActions(item:RecentConversation){
    if(disabled)return []
    const key=item.channel
    const pinned=key && conversations?.get(key)?.pin
    return [
      ...(key && conversations && item.allowPin!==false && !item.blank ? [{
        kind:'pin',label:pinned?'取消置顶':'置顶会话',icon:pinned?PushpinFilled:PushpinOutlined,
        onSelect:()=>conversations.toggle(key),
      }]:[]),
      ...(rowActions?.(item.id)??[]).map(action=>({kind:action.kind,label:actionLabels[action.kind],icon:actionIcons[action.kind],
        onSelect:()=>setPending({item,action})})),
    ]
  }
  const today = new Date()
  const results = rows.map(item=>{
    const group = conversationDateGroup(item.updatedAt,today)
    const updated = item.updatedAt != null ? new Date(item.updatedAt) : undefined
    const available=itemActions(item)
    const entry=item.channel?conversations?.get(item.channel):undefined
    const draft=item.channel ? drafts?.get(item.channel):undefined
    const preview=hasDraft(draft) ? (draft?.text?.trim() || (draft?.files?.length?'[附件]':'引用消息')) : item.roomTail?.preview || item.chatTail?.preview
    const unread=item.roomTail?unreadRoom(item.roomTail,entry?.seen,item.userId??''):unreadChat(item.chatTail??{},entry?.seen)
    const row=<button data-status-session={item.status ? item.id : undefined} type="button" disabled={disabled} className="mw-conversation">
        <span className="mw-conversation-icon"><span aria-hidden="true">{item.icon??<MessageOutlined/>}</span><ConversationStatus part="dot" status={item.status}/></span>
        <span className="mw-conversation-text"><strong>{entry?.pin && <PushpinFilled className="mw-pin" aria-label="已置顶"/>}{item.title}</strong>
          {preview && <small className="mw-row-preview">{hasDraft(draft) && <b>草稿 · </b>}{preview}</small>}
          {item.detail && <small>{item.detail}</small>}
          <ConversationStatus part="label" status={item.status}/>
        </span>
        <span className="mw-row-aside">{!item.blank && updated && Number.isFinite(updated.getTime()) && <time dateTime={updated.toISOString()} title={updated.toLocaleString('zh-CN')}>
          {(group==='今天' || group==='昨天' ? chatClock : dateFormat).format(updated)}
        </time>}{!!unread && <Badge count={unread} overflowCount={99} aria-label={unread+' 条未读'}/>}</span>
        <RightOutlined aria-hidden="true"/>
      </button>
    return {
      key:item.id,group:entry?.pin?'置顶':item.blank?'未开始':group,disabled,
      label:available.length?<SwipeActions actions={available} open={opened===item.id}
        onLongPress={()=>{setOpened(undefined);setMenuId(item.id)}}
        onToggle={open=>setOpened(open?item.id:undefined)}>{row}</SwipeActions>:row,
    }
  })
  return <section ref={containerRef} className="mw-recents" aria-label={title}>
    {!hideTitle && <div className="mw-section"><h2>{title}</h2>{actions}</div>}
    {notice}
    {searchable && (items.length > pageSize || query) && <Input type="search" allowClear prefix={<SearchOutlined/>}
      className="mw-conversation-search" aria-label="搜索会话标题" placeholder="搜索会话标题" value={query}
      onChange={event=>{
        const next = event.target.value
        setQuery(next)
        if (next) navigation?.set(searchKey,next)
        else navigation?.delete(searchKey)
      }}/>}
    {results.length ? <Conversations groupable={!flat} className="mw-conversations" aria-label={title}
      items={results} onActiveChange={id=>{setOpened(undefined);onSelect(id)}}/> : <Welcome variant="borderless" className="mw-list-empty" icon={<MessageOutlined/>}
        title={items.length && term ? '没有匹配的会话' : empty.title}
        description={items.length && term ? '试试其他标题关键词。' : empty.description}/>}
    {(preparedPage || matches.length > visible) && footer}
    {menu && <MobileSheet title="会话操作" open onClose={()=>setMenuId(undefined)}>
      <div className="mw-row-actions"><strong>{menu.title}</strong>
        {itemActions(menu).map(({kind,icon:Icon,label,onSelect})=><Button key={kind} type="text" icon={<Icon/>}
          onClick={()=>{setMenuId(undefined);onSelect()}}>{label}</Button>)}
      </div>
    </MobileSheet>}
    {pending && <ConversationActionDialog key={pending.item.id+pending.action.kind} {...pending} onClose={()=>setPending(undefined)}/>}
  </section>
}
