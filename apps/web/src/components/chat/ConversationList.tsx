import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { Alert, Button, Input, Modal } from 'antd'
import { Conversations, Welcome } from '@ant-design/x'
import { EditOutlined, InboxOutlined, MessageOutlined, RollbackOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons'
import { useNativeBack } from '@vacp/mobile-ui'
import { useWorkbench } from '../../mobile/transport'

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

type RecentConversation = {id:string;title:string;updatedAt?:number|string;detail?:string;icon?:ReactNode}
export type ConversationAction =
  | {kind:'rename';run:(title:string)=>Promise<void>}
  | {kind:'archive'|'restore';detail:string;run:()=>Promise<void>}
const actionLabels={rename:'重命名会话',archive:'归档会话',restore:'恢复会话'}
const actionIcons={rename:EditOutlined,archive:InboxOutlined,restore:RollbackOutlined}

function ConversationSwipe({actions,open,onToggle,onAction,children}:{
  actions:ConversationAction[];open:boolean;onToggle:(open:boolean)=>void;onAction:(action:ConversationAction)=>void;children:ReactNode
}) {
  const touch=useRef<{id:number;x:number;y:number;horizontal:boolean;offset:number}|undefined>(undefined)
  const hideClick=useRef(false)
  const [offset,setOffset]=useState<number>()
  const width=actions.length*48
  function move(event:PointerEvent<HTMLDivElement>) {
    const state=touch.current
    if(!state || state.id!==event.pointerId)return
    const dx=event.clientX-state.x,dy=event.clientY-state.y
    if (!state.horizontal) {
      if(Math.abs(dy)>8 && Math.abs(dy)>=Math.abs(dx)){touch.current=undefined;return}
      if(Math.abs(dx)<9 || (!open && dx>0))return
      state.horizontal=true
      hideClick.current=true
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    state.offset=Math.min(width,Math.max(0,(open?width:0)-dx))
    setOffset(state.offset)
  }
  function finish(event:PointerEvent<HTMLDivElement>,cancelled=false) {
    const state=touch.current
    if(state?.id!==event.pointerId)return
    touch.current=undefined
    setOffset(undefined)
    if (state.horizontal && !cancelled) onToggle(open ? state.offset>width-24 : state.offset>=28)
  }
  return <div className="mw-conversation-swipe" onPointerDown={event=>{
    hideClick.current=false
    if(event.isPrimary && event.button===0 && !(event.target as HTMLElement).closest('.mw-conversation-controls')) {
      touch.current={id:event.pointerId,x:event.clientX,y:event.clientY,horizontal:false,offset:0}
    }
  }} onPointerMove={move} onPointerUp={event=>finish(event)} onPointerCancel={event=>finish(event,true)}
    onLostPointerCapture={event=>{if(event.target===event.currentTarget)finish(event,true)}}
    onClickCapture={event=>{
      if ((event.target as HTMLElement).closest('.mw-conversation-controls')) {hideClick.current=false;return}
      if (hideClick.current){hideClick.current=false;event.preventDefault();event.stopPropagation()}
      else if(open) {
        event.preventDefault();event.stopPropagation();onToggle(false)
      }
    }}
    onKeyDown={event=>{
      if(['ArrowLeft','ArrowRight','Escape'].includes(event.key)) {
        event.preventDefault();event.stopPropagation();onToggle(event.key==='ArrowLeft')
      }
    }}>
    <div className="mw-conversation-controls" aria-hidden={!open}>
      {actions.map(action=>{
        const Icon=actionIcons[action.kind]
        return <button key={action.kind} type="button" tabIndex={open?0:-1} data-kind={action.kind}
          aria-label={actionLabels[action.kind]} title={actionLabels[action.kind]}
          onClick={event=>{event.stopPropagation();onAction(action);onToggle(false)}}><Icon/></button>
      })}
    </div>
    <div className="mw-conversation-foreground" data-dragging={offset!==undefined}
      style={{transform:`translateX(-${offset??(open?width:0)}px)`}}>{children}</div>
  </div>
}

export function ConversationActionDialog({item,action,onClose}:{item:RecentConversation;action:ConversationAction;onClose:()=>void}) {
  const [title,setTitle]=useState(item.title)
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
    okButtonProps={{disabled:action.kind==='rename' && (!title.trim() || title.trim()===item.title)}}>
    {action.kind==='rename'?<Input autoFocus autoComplete="off" aria-label="会话名称" maxLength={80} disabled={busy}
      value={title} onChange={event=>setTitle(event.target.value)} onPressEnter={()=>{if(title.trim() && title.trim()!==item.title)void apply()}}/>
      :<p>「{item.title}」{action.detail}</p>}
    {error && <Alert showIcon type="error" title={error}/>}
  </Modal>
}

const clockFormat = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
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

export function RecentConversations({title,items,listKey,visible,actions,notice,footer,empty,onSelect,disabled,rowActions}:{
  title:string;items:RecentConversation[];listKey:string;visible:number;actions?:ReactNode;notice?:ReactNode;footer?:ReactNode
  empty:{title:string;description?:string};onSelect:(id:string)=>void;disabled?:boolean
  rowActions?:(id:string)=>ConversationAction[]
}) {
  const {navigation} = useWorkbench()
  const searchKey = listKey+'/search'
  const [query,setQuery] = useState(()=>navigation?.get(searchKey)??'')
  const [opened,setOpened]=useState<string>()
  const [pending,setPending]=useState<{item:RecentConversation;action:ConversationAction}>()
  useNativeBack('popup',Boolean(opened),()=>setOpened(undefined))
  const term = query.trim().toLocaleLowerCase()
  const matches = items.filter(item=>item.title.toLocaleLowerCase().includes(term))
  const today = new Date()
  const results = matches.slice(0,visible).map(item=>{
    const group = conversationDateGroup(item.updatedAt,today)
    const updated = item.updatedAt != null ? new Date(item.updatedAt) : undefined
    const available=disabled?[]:rowActions?.(item.id)??[]
    const row=<button type="button" disabled={disabled} className="mw-conversation">
        <span className="mw-conversation-icon" aria-hidden="true">{item.icon??<MessageOutlined/>}</span>
        <span className="mw-conversation-text"><strong>{item.title}</strong>{item.detail && <small>{item.detail}</small>}</span>
        {updated && Number.isFinite(updated.getTime()) && <time dateTime={updated.toISOString()} title={updated.toLocaleString('zh-CN')}>
          {(group==='今天' || group==='昨天' ? clockFormat : dateFormat).format(updated)}
        </time>}
        <RightOutlined aria-hidden="true"/>
      </button>
    return {
      key:item.id,group,disabled,
      label:available.length?<ConversationSwipe actions={available} open={opened===item.id}
        onToggle={open=>setOpened(open?item.id:undefined)} onAction={action=>setPending({item,action})}>{row}</ConversationSwipe>:row,
    }
  })
  return <section className="mw-recents" aria-label={title}>
    <div className="mw-section"><h2>{title}</h2>{actions}</div>
    {notice}
    {(items.length > pageSize || query) && <Input type="search" allowClear prefix={<SearchOutlined/>}
      className="mw-conversation-search" aria-label="搜索会话标题" placeholder="搜索会话标题" value={query}
      onChange={event=>{
        const next = event.target.value
        setQuery(next)
        if (next) navigation?.set(searchKey,next)
        else navigation?.delete(searchKey)
      }}/>}
    {results.length ? <Conversations groupable className="mw-conversations" aria-label={title}
      items={results} onActiveChange={id=>{setOpened(undefined);onSelect(id)}}/> : <Welcome variant="borderless" className="mw-list-empty" icon={<MessageOutlined/>}
        title={items.length && term ? '没有匹配的会话' : empty.title}
        description={items.length && term ? '试试其他标题关键词。' : empty.description}/>}
    {matches.length > visible && footer}
    {pending && <ConversationActionDialog key={pending.item.id+pending.action.kind} {...pending} onClose={()=>setPending(undefined)}/>}
  </section>
}
