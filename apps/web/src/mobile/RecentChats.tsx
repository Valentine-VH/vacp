import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Button, Skeleton } from 'antd'
import { FormOutlined, MessageOutlined, TeamOutlined } from '@ant-design/icons'
import { RecentConversations, type RecentConversation } from '../components/chat/ConversationList'
import { deletionPrefix } from '../components/chat/local-message-deletion'
import { deviceLabel } from '../components/device-label'
import { createCatalogueCache, loadCatalogues, mergeCatalogueSessions } from '../dsh-catalogue'
import { dshSessionStatus } from '../dsh-session-status'
import { usePolling } from '../usePolling'
import { useWorkbench, type Api } from './transport'
import { hasDraft, roomKey, roomMark, sessionKey, type DshTail, type RoomTail, type ChatTarget } from './conversation-index'

type Room={id:string;kind:'group'|'direct';createdBy?:string;memberChat?:boolean;name?:string|null;personalLabel?:string|null
  updatedAt?:string;activityStatus?:'running'|'error'|null;participants:{id:string;name:string}[];tail?:RoomTail|null}

type Device={id:string;name:string;serviceAlias?:string|null;hostName?:string|null;instanceId?:string;online?:boolean;catalogueBatch?:boolean;groups:{id:string;name:string}[]}
type Session=DshTail & {id:string;scope:string;title:string;updatedAt?:number;group?:string;blank?:boolean;writable?:boolean
  running?:boolean;outcome?:'completed'|'stopped'|'error';question?:boolean}
type HomeItem=RecentConversation & {target:ChatTarget|{kind:'room';id:string};channel:string}
const cache=createCatalogueCache<Session>()
const emptySnapshot=()=>undefined
const noop=()=>()=>{}

// A locally hidden DM must not reappear in a preview or an unread badge.
export function visibleTail(room:Pick<Room,'id'|'memberChat'|'tail'>,origin:string,user:string,workspace:string):RoomTail|undefined {
  if (!room.tail)return
  if (!room.memberChat)return room.tail
  try {return localStorage.getItem(deletionPrefix(origin,user,workspace,room.id)+room.tail.id)==='1'?undefined:room.tail}
  catch {return undefined}
}

export function ListSkeleton({rows=2}:{rows?:number}) {
  return <div className="mw-skeleton" role="status" aria-label="正在加载">
    {Array.from({length:rows},(_,i)=><Skeleton active key={i} avatar={{shape:'square'}} title={{width:'46%'}} paragraph={{rows:1,width:'72%'}}/>)}
  </div>
}

export function RecentChats({devices,workspace,user,source,api,view,origin,onOpen}:{
  devices:Device[];workspace?:string;user:string;source:string;api:Api;view:'mine'|'space';origin:string;onOpen:(target:ChatTarget)=>void
}) {
  const {conversations:index,drafts,openRoom,pullRefresh}=useWorkbench()
  const marks=useSyncExternalStore(index?.subscribe??noop,index?.snapshot??emptySnapshot)
  const [limit,setLimit]=useState(0)
  const [result,setResult]=useState<{key:string;items:HomeItem[]}>()
  // Prefer devices with a saved pin or visit. Limit cold discovery to three
  // devices and use versioned batch catalogues, never a stream per session.
  const ranked=useMemo(()=>{
    const order=new Map<string,number>()
    const pinned=new Set<string>()
    for(const mark of marks??[]){
      const id=mark.key.match(/(?:^|\/)dsh-conversations\/([^/]+)\//)?.[1]
      if(!id || order.has(id) || !(mark.at || mark.pin))continue
      if(mark.pin)pinned.add(id)
      order.set(id,order.size)
    }
    const rank=(d:Device)=>order.get(encodeURIComponent(d.id))??order.size
    return devices.filter(d=>d.groups.length && d.online!==false).sort((a,b)=>rank(a)-rank(b))
      .filter((d,i)=>i<3 || pinned.has(encodeURIComponent(d.id)))
  },[devices,marks])
  // Preserve room for the workspace name. Include the service alias when
  // two clients share a host name, or a client has no host name of its own.
  const labels=useMemo(()=>{
    const hosts=new Map<string,number>()
    for(const d of devices)if(d.hostName)hosts.set(d.hostName,(hosts.get(d.hostName)??0)+1)
    return new Map(ranked.map(d=>[d.id,d.hostName && hosts.get(d.hostName)===1 ? d.hostName : deviceLabel(d,d.name)]))
  },[devices,ranked])
  // Reordering pins on the same devices is local. Restart discovery only
  // when the selected set or a displayed label actually changes.
  const key=useMemo(()=>JSON.stringify([source,user,origin,workspace,view,
    [...ranked].sort((a,b)=>a.id.localeCompare(b.id)).map(d=>[d.id,labels.get(d.id),d.catalogueBatch,d.groups.map(g=>[g.id,g.name])]),
  ]),[source,user,origin,workspace,view,ranked,labels])
  const refresh=key+'-'+pullRefresh
  // React Activity retains hidden tabs. Revalidate access before showing a
  // title or a DM preview from a previously visible workspace.
  useLayoutEffect(()=>{
    setResult(undefined)
    const hide=()=>{if(document.hidden)setResult(undefined)}
    document.addEventListener('visibilitychange',hide)
    return ()=>document.removeEventListener('visibilitychange',hide)
  },[key])
  usePolling(async signal=>{
    const found=new Map<string,HomeItem>()
    const emptyRooms=new Set<string>()
    const readDevice=async(device:Device)=>{
      const path=source+'/devices/'+encodeURIComponent(device.id)+'/catalogue'
      const ids=device.groups.map(g=>g.id)
      const saved=cache.open(origin,user,path)
      try {
        const result=await loadCatalogues<Session>(api,path,ids,saved.versions(),!!device.catalogueBatch,signal)
        if(signal.aborted)return
        const sessions=mergeCatalogueSessions([],ids,saved.accept(result),false)
        const names=new Map(device.groups.map(g=>[g.id,g.name]))
        for (const item of sessions) {
          const channel=sessionKey(item.scope,device.id,item.id)
          if(!item.group || found.has(channel) || (item.blank && item.writable===false))continue
          const blank=item.blank && !hasDraft(drafts?.get(channel))
          found.set(channel,{id:channel,channel,blank:item.blank,chatTail:item,title:blank?'开始对话':item.title,
            detail:[labels.get(device.id),names.get(item.group)].filter(Boolean).join(' · '),
            icon:blank?<FormOutlined/>:<MessageOutlined/>,status:item.blank?undefined:dshSessionStatus(item),
            updatedAt:item.updatedAt,target:{kind:'chat',id:item.id,group:item.group,deviceId:device.id,view}})
        }
      } catch { if(!signal.aborted)saved.clear() }
    }
    const readRooms=async()=>{
      if (!workspace || !openRoom)return
      const rooms=await api<Room[]>('workspaces/'+workspace+'/agent-teams/rooms')
      if (signal.aborted)return
      for(const room of rooms){
        if(view==='mine' && room.kind!=='direct' && room.createdBy!==user)continue
        const channel=roomKey(workspace,room.id)
        const title=room.personalLabel || room.name || room.participants.find(p=>p.id!==user)?.name || '私聊'
        const tail=visibleTail(room,origin,user,workspace)
        if (room.memberChat && !tail && room.tail && !index?.get(channel)?.pin && !hasDraft(drafts?.get(channel)))continue
        if(room.tail===null)emptyRooms.add(channel)
        found.set(channel,{id:channel,channel,title,userId:user,roomTail:tail,updatedAt:room.updatedAt,
          detail:room.kind==='group'?'团队群聊':'私聊',icon:room.kind==='group'?<TeamOutlined/>:<MessageOutlined/>,
          status:room.activityStatus,target:{kind:'room',id:room.id}})
      }
    }
    // A user can pin conversations on many devices. Limit simultaneous
    // catalogue requests even when more than three devices have pins.
    const readDevices=async()=>{
      for(let i=0;i<ranked.length && !signal.aborted;i+=3)await Promise.all(ranked.slice(i,i+3).map(readDevice))
    }
    await Promise.allSettled([readRooms(),readDevices()])
    if (signal.aborted)return
    const items=Array.from(found.values(),row=>({row,
      at:Math.max(new Date(row.updatedAt??0).getTime()||0,index?.get(row.channel)?.at??0)
    })).sort((a,b)=>b.at-a.at || a.row.channel.localeCompare(b.row.channel)).map(({row})=>row)
    const actual=items.filter(row=>!row.blank || hasDraft(drafts?.get(row.channel)))
    index?.observe(items.flatMap(({channel,roomTail,chatTail,blank})=>{
      // Absent fields on old servers are unknown, not proof of an empty room.
      if(roomTail || emptyRooms.has(channel))return [{key:channel,seen:roomMark(roomTail)}]
      const seq=chatTail?.lastSeq??(blank?0:undefined)
      return seq==null?[]:[{key:channel,seen:{seq}}]
    }))
    setResult({key,items:actual.length?actual:items.slice(0,1)})
  },{interval:30000,pauseWhenHidden:true,restartKey:refresh})
  const rows=result?.key===key?result.items:[]
  const cap=Math.max(4,Math.min(12,rows.filter(r=>index?.get(r.channel)?.pin).length))
  const expanded=limit>cap
  if(!rows.length)return null
  const quickStart=rows[0].blank && !hasDraft(drafts?.get(rows[0].channel))
  return <div className={'mw-recent-home'+(quickStart?' mw-start-chat':'')}>
    <RecentConversations items={rows} title={quickStart?'快速开始':'最近会话'} listKey="home" visible={expanded?limit:cap}
      flat searchable={false} empty={{title:'暂无会话'}}
      actions={rows.length>cap?<Button type="link" onClick={()=>setLimit(expanded?0:cap+10)}>{expanded?'收起':'查看更多'}</Button>:undefined}
      footer={expanded && <Button type="text" block onClick={()=>setLimit(n=>n+10)}>加载更多</Button>}
      onSelect={key=>{
        const target=rows.find(item=>item.id===key)?.target
        if(target?.kind==='chat')onOpen(target)
        else if(target)openRoom?.(target.id)
      }}/>
  </div>
}
