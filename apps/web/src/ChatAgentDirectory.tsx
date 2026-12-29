import {SwipeActions} from './components/SwipeActions'
import {FilterSwitch} from './components/FilterSwitch'
import {AgentChatSettings} from './AgentChatSettings'
import type {Api} from './mobile/transport'
import {useEffect,useRef,useState,type KeyboardEvent,type ReactNode,type Ref} from 'react'
import {Button,Checkbox,Dropdown,Input,type InputRef} from 'antd'
import {EditOutlined,InfoCircleOutlined,CheckOutlined,FilterOutlined,ReloadOutlined,SearchOutlined,SortAscendingOutlined,StarFilled,StarOutlined} from '@ant-design/icons'
import {useNativeBack} from '@vacp/mobile-ui'
import {AgentDeviceViewSwitch,type AgentDeviceView} from './AgentPluginLogins'
import {AgentTagLabel} from './AgentTags'
import {ChatAgentDetails,ChatAgentSummary} from './ChatAgentSummary'
import {agentSortOptions,orderAgents,readAgentSort} from './dsh-agent-sort'
import {agentSourceOptions,matchesChatAgent,prioritizeAgents,readPinnedAgents,togglePinnedAgent,type ChatAgentOption} from './chat-agents'
import {AgentLogo} from './AgentLogo'
import {ListSkeleton} from './mobile/RecentChats'
import {useWorkbench,type useWorkbenchSelection} from './mobile/transport'
import './chat-agent-directory.css'

export const emptyAgentFilters={query:'',readyOnly:false,tag:'',source:''}

type Props={
  api:Api;workspaceId?:string
  view:AgentDeviceView;onView?:(mode:AgentDeviceView)=>void;dialog:boolean
  options:ChatAgentOption[];selected?:string;onChoose:(option:ChatAgentOption)=>void
  filters:typeof emptyAgentFilters;setFilters:(value:typeof emptyAgentFilters)=>void
  cache:ReturnType<typeof useWorkbenchSelection>;listRef?:Ref<HTMLUListElement>
  loading:boolean;refreshing:boolean;refresh:()=>void;error?:ReactNode;children?:ReactNode
}

export function ChatAgentDirectory({api,workspaceId,view,onView,dialog,options,selected,onChoose,filters,setFilters,
  cache,listRef,loading,refreshing,refresh,error,children}:Props) {
  const {compact}=useWorkbench()
  const [sort,setSort]=useState(()=>readAgentSort(cache.get('chat-agent-sort')))
  const pinKey='pinned-chat-agents/'+view
  const [pinned,setPinned]=useState(()=>readPinnedAgents(cache.get(pinKey)))
  const [details,setDetails]=useState<string>()
  const [swiped,setSwiped]=useState<string>()
  const [editing,setEditing]=useState<string>()
  const editor=options.find(option=>option.value===editing)
  useNativeBack('popup',!!swiped,()=>setSwiped(undefined))
  useEffect(()=>{setSwiped(undefined);setEditing(undefined)},[workspaceId,view])
  const detail=options.find(option=>option.value===details)
  const [menu,setMenu]=useState<'sort'|'tag'>()
  const root=useRef<HTMLElement>(null)
  const search=useRef<InputRef>(null)
  useNativeBack('popup',compact && !!menu,()=>setMenu(undefined))
  const last=cache.get('chat-agent/'+view)
  const tags=[...new Map(options.flatMap(item=>item.agent.tags??[]).map(tag=>[tag.id,tag])).values()]
    .sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'))
  const {query,readyOnly,source}=filters
  const missingSource=source && !options.some(item=>item.source===source)
  const activeTag=tags.find(tag=>tag.id===filters.tag)
  useEffect(()=>{
    if(filters.tag && !loading && !error && !activeTag)setFilters({...filters,tag:''})
  },[filters,loading,error,activeTag,setFilters])
  const filtered=Boolean(query.trim() || readyOnly || activeTag || source)
  const matches=options.filter(item=>(!source || item.source===source) && (!readyOnly || item.ready) && (!activeTag || item.agent.tags?.some(tag=>tag.id===activeTag.id))
    && matchesChatAgent(item,query))
  const ordered=sort==='default'?prioritizeAgents(matches,pinned,last):orderAgents(matches
    .map(item=>({item,option:{label:item.displayName},joinedAt:item.agent.joinedAt})),sort).map(({item})=>item)
  const count=filtered?ordered.length+' 项匹配':options.filter(item=>item.ready).length+' / '+options.length+' 可用'
  const sortLabel=agentSortOptions.find(item=>item.key===sort)?.label
  function choose(option:ChatAgentOption) {
    if(option.ready || (option.agent.online===false && option.agent.groups.length))onChoose(option)
    else setDetails(option.value)
  }
  function togglePin(option:ChatAgentOption) {
    const next=togglePinnedAgent(pinned,option.value)
    setPinned(next)
    cache.set(pinKey,JSON.stringify(next))
  }
  function navigate(event:KeyboardEvent) {
    if(event.nativeEvent.isComposing || menu || detail)return
    const rows=Array.from(root.current?.querySelectorAll<HTMLButtonElement>('button[data-agent-id]')??[])
    const index=rows.indexOf(event.target as HTMLButtonElement)
    const inSearch=event.target===search.current?.input
    if(!inSearch && index===-1)return
    if(inSearch && event.key==='Enter' && ordered.length===1){
      event.preventDefault()
      choose(ordered[0])
    } else if(event.key==='ArrowDown' || event.key==='ArrowUp'){
      event.preventDefault()
      if(event.key==='ArrowUp' && index===0)search.current?.focus()
      else rows[inSearch && event.key==='ArrowUp'?rows.length-1:index+(event.key==='ArrowDown'?1:-1)]?.focus()
    }
  }
  function clear(){
    setFilters(emptyAgentFilters)
    search.current?.focus()
  }
  return <section className="dsh-picker" ref={root} aria-label="选择 Agent" onKeyDown={navigate} data-mobile={compact}>
    <div className="dsh-picker-toolbar">
      {onView && <AgentDeviceViewSwitch value={view} onChange={onView} mineLabel="我的" size="small"/>}
      <Checkbox checked={readyOnly} onChange={event=>setFilters({...filters,readyOnly:event.target.checked})}>仅可用</Checkbox>
      <Dropdown trigger={['click']} open={menu==='sort'} onOpenChange={open=>setMenu(open?'sort':undefined)}
        menu={{items:[...agentSortOptions],selectable:true,selectedKeys:[sort],onClick:({key})=>{
          const next=readAgentSort(key)
          setMenu(undefined)
          setSort(next)
          cache.set('chat-agent-sort',next)
        }}}>
        <Button type="text" icon={<SortAscendingOutlined aria-hidden/>} aria-label={'Agent 排序，'+sortLabel}
          data-filtered={sort!=='default'} title={sortLabel}>排序</Button>
      </Dropdown>
      <Button type="text" icon={<ReloadOutlined/>} title="刷新 Agent" aria-label="刷新 Agent" loading={refreshing} onClick={refresh}/>
    </div>
    <div className="dsh-picker-search">
      <Input ref={search} id={compact?undefined:'dsh-desktop-client'} autoComplete="off" autoFocus={dialog}
        aria-label="搜索 Agent" placeholder="来源、别名、主机、工作区或 ID" allowClear prefix={<SearchOutlined/>}
        value={query} onChange={event=>setFilters({...filters,query:event.target.value})}/>
      {!!tags.length && <Dropdown trigger={['click']} open={menu==='tag'} onOpenChange={open=>setMenu(open?'tag':undefined)}
        menu={{selectable:true,selectedKeys:[activeTag?.id??''],items:[{key:'',label:'所有标签'},
          ...tags.map(tag=>({key:tag.id,label:<AgentTagLabel tag={tag}/>}))],onClick:({key})=>{
            setMenu(undefined)
            setFilters({...filters,tag:key})
          }}}>
        <Button icon={<FilterOutlined/>} data-filtered={!!activeTag} aria-label={'按标签筛选 Agent，'+(activeTag?.name??'所有标签')}>
          <span>{activeTag?.name??'标签'}</span>
        </Button>
      </Dropdown>}
    </div>
    {children && <div className="dsh-picker-recent" hidden={filtered}>{children}</div>}
    <div className="dsh-picker-caption">
      {!dialog && !filtered && <h2>选择 Agent</h2>}
      <span role="status">{!loading && count}</span>
      {filtered && <Button type="link" size="small" onClick={clear}>清除筛选</Button>}
      <FilterSwitch<string> className="dsh-source-filter" aria-label="选择 Agent 类型"
        value={source} options={[{label:'全部',value:''},...agentSourceOptions.map(({plugin,label})=>({
          value:label,label:<span className="agent-source-option"><AgentLogo plugin={plugin}/>{label}</span>
        }))]}
        onChange={value=>setFilters({...filters,source:value})}/>
    </div>
    {error}
    {loading?<ListSkeleton/>:ordered.length?<ul className="dsh-agent-directory" ref={listRef}>
      {ordered.map(option=>{
        const current=option.value===selected
        const star=pinned.includes(option.value)
        const marker=current?'已选':!selected && last===option.value?'上次使用':undefined
        const action=star?'取消收藏':'收藏'
        const edit=workspaceId && option.agent.editTarget
          ? {kind:'edit' as const,label:'编辑 '+option.sourceName+' 的 Chat 工作区',icon:EditOutlined,onSelect:()=>setEditing(option.value)}
          : undefined
        const row=<>
          <button type="button" className="dsh-agent-choice" aria-current={current||undefined}
            data-agent-id={option.value} onClick={()=>choose(option)}>
            <ChatAgentSummary option={option} showOwner={view==='space'} query={query} marker={marker}/>
            {current && <CheckOutlined className="dsh-agent-check" aria-hidden/>}
          </button>
          {!compact && edit && <Button type="link" size="small" icon={<EditOutlined/>}
            aria-label={edit.label} onClick={edit.onSelect}>编辑工作区</Button>}
          <button type="button" className="dsh-agent-star" aria-pressed={star} title={star?action:'收藏，默认排序优先显示'}
            aria-label={action+' '+option.label} onClick={()=>togglePin(option)}>
            {star?<StarFilled/>:<StarOutlined/>}
          </button>
        </>
        return <li key={option.value} data-current={current}>
          {compact?<SwipeActions open={swiped===option.value} onToggle={open=>setSwiped(open?option.value:undefined)}
            actions={[
              ...(edit?[edit]:[]),
              {kind:'details',label:'查看 '+option.sourceName+' 详情',icon:InfoCircleOutlined,onSelect:()=>setDetails(option.value)},
            ]}>{row}</SwipeActions>:row}
        </li>
      })}
    </ul>:!error && <div role="status" className="dsh-picker-empty">
      <strong>{missingSource?'暂无已接入的 '+source:
        filtered?'没有匹配的 Agent':view==='space'?'此空间暂无可用的 Agent':'暂无已接入的 Agent'}</strong>
      <span>{missingSource
        ? source==='VAH'?'在 VAH 的「VACP 账号 → 对话同步」选择自己的工作区，然后刷新。':'在 DSH 的「VACP → Chat / Team 授权」共享工作区，然后刷新。'
        : filtered?'试试其他关键词，或清除筛选。':'在 VAH「VACP 账号 → 对话同步」选择工作区，或在 DSH 中共享工作区，然后刷新。'}</span>
    </div>}
    {workspaceId && editor?.agent.editTarget && <AgentChatSettings key={workspaceId+'/'+editor.value} workspaceId={workspaceId}
      api={api} target={{...editor.agent.editTarget,label:editor.label}} onClose={()=>setEditing(undefined)} onSave={refresh}/>}
    {detail && <ChatAgentDetails option={detail} onClose={()=>setDetails(undefined)}/>}
  </section>
}
