import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Button, Input } from 'antd'
import { Conversations, Welcome } from '@ant-design/x'
import { MessageOutlined, RightOutlined, SearchOutlined } from '@ant-design/icons'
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

export function RecentConversations({title,items,listKey,visible,actions,notice,footer,empty,onSelect,disabled}:{
  title:string;items:RecentConversation[];listKey:string;visible:number;actions?:ReactNode;notice?:ReactNode;footer?:ReactNode
  empty:{title:string;description?:string};onSelect:(id:string)=>void;disabled?:boolean
}) {
  const {navigation} = useWorkbench()
  const searchKey = listKey+'/search'
  const [query,setQuery] = useState(()=>navigation?.get(searchKey)??'')
  const term = query.trim().toLocaleLowerCase()
  const matches = items.filter(item=>item.title.toLocaleLowerCase().includes(term))
  const today = new Date()
  const results = matches.slice(0,visible).map(item=>{
    const group = conversationDateGroup(item.updatedAt,today)
    const updated = item.updatedAt != null ? new Date(item.updatedAt) : undefined
    return {
      key:item.id,group,disabled,
      label:<button type="button" disabled={disabled} className="mw-conversation">
        <span className="mw-conversation-icon" aria-hidden="true">{item.icon??<MessageOutlined/>}</span>
        <span className="mw-conversation-text"><strong>{item.title}</strong>{item.detail && <small>{item.detail}</small>}</span>
        {updated && Number.isFinite(updated.getTime()) && <time dateTime={updated.toISOString()} title={updated.toLocaleString('zh-CN')}>
          {(group==='今天' || group==='昨天' ? clockFormat : dateFormat).format(updated)}
        </time>}
        <RightOutlined aria-hidden="true"/>
      </button>,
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
      items={results} onActiveChange={onSelect}/> : <Welcome variant="borderless" className="mw-list-empty" icon={<MessageOutlined/>}
        title={items.length && term ? '没有匹配的会话' : empty.title}
        description={items.length && term ? '试试其他标题关键词。' : empty.description}/>}
    {matches.length > visible && footer}
  </section>
}
