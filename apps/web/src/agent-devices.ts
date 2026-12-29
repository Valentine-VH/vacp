import type {AgentTag} from './AgentTags'
import {chatPlugin,chatProvider,type ChatPlugin} from '../../server/src/chat-providers.ts'

export type Plugin = ChatPlugin | 'opencode'
export const names:Record<Plugin,string> = {dsh:'DeepSeek Harness',opencode:'OpenCode','va-harness':'Vector Agent Harness (VAH)'}
export const statuses:Record<string,string> = {active:'已登录',expired:'已过期',revoked:'已撤销'}
export type PluginLogin = {
  canManage:boolean; canEditChat?:boolean; closeScope:'workspace'|'all'; online?:boolean; id:string; userId:string; email:string; nickname?:string|null; plugin:Plugin; device:string; pluginVersion:string
  createdAt:string; lastSeen:string; expiresAt:string; status:string
  currentLogin?:boolean
  instances?: {currentInstance?:boolean;online?:boolean;canManage?:boolean;canEditChat?:boolean;inventoryOnly?:boolean;id:string;hostName:string;serviceAlias?:string;pluginVersion:string;lastSeen:string;joinedAt?:string|null;tags?:AgentTag[]}[]
}
export type DeviceRow = PluginLogin & { currentInstance?:boolean; instanceId:string; hostName?:string; serviceAlias?:string; inventoryOnly?:boolean; joinedAt?:string|null; tags?:AgentTag[] }

export function loginDevices(sessions:PluginLogin[]):DeviceRow[] {
  return sessions.flatMap(row =>
    row.instances?.length
      ? row.instances.map(instance => ({ ...row, online:instance.online,currentInstance:instance.currentInstance,instanceId:instance.id, hostName:instance.hostName, serviceAlias:instance.serviceAlias,
        canManage:instance.canManage??row.canManage,canEditChat:instance.canEditChat,inventoryOnly:instance.inventoryOnly,
        pluginVersion:instance.pluginVersion, lastSeen:instance.lastSeen,joinedAt:instance.joinedAt??row.createdAt,tags:instance.tags }))
      : [{ ...row, instanceId:row.id,joinedAt:row.createdAt }],
  ).sort((left,right)=>left.email.localeCompare(right.email) ||
    Number(Boolean(right.online))-Number(Boolean(left.online)) ||
    Date.parse(right.createdAt)-Date.parse(left.createdAt) ||
    left.id.localeCompare(right.id) || left.instanceId.localeCompare(right.instanceId))
}

export const loginKey=(row:DeviceRow)=>row.id+'/'+row.instanceId

export function showsConnection(row:DeviceRow) {
  const plugin=chatPlugin(row.plugin)
  return !!plugin && row.status==='active' && (!chatProvider(plugin).ownerOnly || row.online!==undefined)
}

export function deviceStatus(row:DeviceRow) {
  if(row.status!=='active')return statuses[row.status] ?? row.status
  if(row.inventoryOnly)return '未接入此空间'
  if(!showsConnection(row))return statuses.active
  return row.online?'在线':'离线'
}

export function isOnline(row:DeviceRow) {
  return showsConnection(row) && !row.inventoryOnly && Boolean(row.online)
}

// Only fold the directory view. Chat routes and management operations need the exact login/instance pair.
export type DeviceGroup<T extends DeviceRow=DeviceRow>={key:string;primary:T;records:T[];local:boolean}

function rank(row:DeviceRow) {
  return isOnline(row)?0:row.status!=='active'?3:row.inventoryOnly?2:1
}

function mostRecent(left:DeviceRow,right:DeviceRow) {
  return Date.parse(right.lastSeen)-Date.parse(left.lastSeen) ||
    Date.parse(right.createdAt)-Date.parse(left.createdAt) || loginKey(left).localeCompare(loginKey(right))
}

export function groupDevices<T extends DeviceRow>(rows:T[]):DeviceGroup<T>[] {
  const buckets=new Map<string,T[]>()
  for(const row of rows) {
    // A login without an instance has only a fallback login ID, never a shared device ID.
    const key=[row.userId,row.plugin,row.instances?.length?'instance':'login',row.instanceId].join('/')
    const records=buckets.get(key)
    if(records)records.push(row)
    else buckets.set(key,[row])
  }
  return Array.from(buckets,([key,records])=>{
    records.sort((a,b)=>rank(a)-rank(b) || Number(!!b.currentInstance)-Number(!!a.currentInstance) || mostRecent(a,b))
    return {key,primary:records[0],records,local:records.some(row=>row.currentInstance)}
  }).sort((a,b)=>Number(b.local)-Number(a.local) || rank(a.primary)-rank(b.primary) || mostRecent(a.primary,b.primary))
}

export function filterDevices<T extends DeviceRow>(groups:DeviceGroup<T>[],query:string,onlineOnly:boolean) {
  const needle=query.trim().replace(/^#/,'').toLowerCase()
  return groups.filter(({primary,records})=>(!onlineOnly || isOnline(primary)) && (!needle || records.some(row=>
    [row.serviceAlias,row.hostName,row.instanceId,row.id,row.device,row.plugin,names[row.plugin],row.email,row.nickname,
      ...(row.tags??[]).map(tag=>tag.name)].some(value=>value?.toLowerCase().includes(needle)))))
}
