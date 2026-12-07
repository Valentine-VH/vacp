import type { WebSocket } from 'ws'

// DSH 连接的协议类型与纯权限判定逻辑，从 dsh-conversations.ts 拆出。
// 这里不持有运行状态：所有函数只依赖入参（device/access/session）。

export type Scope = { id: string; userId: string; name: string; email: string; serviceAlias?: string|null }
export type SharedSession = { id: string; title: string; updatedAt: number; groups: string[] }
export type LocalGroup = { id: string; name: string; canCreate?: boolean; workspaceShared?: boolean; memberAccess?:'read'|'operate'; membersCanChangePermissions?: boolean }
export type ChatSettings = {webAllowed:boolean;groups:{id:string;name:string;enabled:boolean}[]}
export type Delivery = 'pending' | 'accepted' | 'rejected' | 'unknown'
export type TeamSettings = {enabled:boolean;webAllowed:boolean}
export type FileCard = { name: string; bytes: number }
export type Message = { seq: number; role: 'user' | 'assistant'; text: string; files?: (FileCard & {image?:number})[]; wireId?:string
  turn?:number; tools?:boolean; thinking?:boolean; outputLimited?:boolean }
export type ModelSelection = { provider:string; model:string; reasoningEffort?:string }
export type Choice = {id:string;name:string}
export type PermissionSettings = { current:string; options:Choice[] }
export type ModelCatalogue = { teamwork?:boolean; current:ModelSelection|null; fallback:ModelSelection|null;
  groups:{id:string;name:string;models:(Choice & {reasoning?:{efforts:Choice[];defaultEffort?:string}})[]}[];
  permissions?:PermissionSettings }
export const traceTypes=['turn/start','turn/end','step/start','step/end','request/header','tool/call',
  'tool/result','compaction/start','compaction/end','user/message','assistant/message','context/update'] as const
export type TraceEntry = {seq:number;time:number;type:typeof traceTypes[number];turn?:number;step?:number;name?:string;result?:string;callId?:string;compactionId?:string}
export const statFields=['turns','steps','totalTokens','tokensPerSecond','cachePercent','contextPercent'] as const
export type SessionStats = Partial<Record<typeof statFields[number],number>>
export type Frame = { type: 'snapshot'; messages: Message[]; draft: string; running?: boolean; result?:string; thinking?:boolean }
  | { type: 'message'; message: Message }
  | { type: 'draft'; text: string } | { type: 'draft'; reset: true } | { type:'draft'; thinking:true }
  | { type:'question'; pending:{id:string;kind?:'approval'|'plan-review'|'question';ownerOnly?:boolean;items:unknown[]}|null }
  | { type:'owner-action'|'desktop-action' }
  | { type: 'activity' }
  | { type: 'model'; current:ModelSelection|null }
  | { type: 'permission'; current:string }
  | { type: 'trace'; entry:TraceEntry }
  | { type: 'telemetry'; stats:SessionStats; trace?:TraceEntry[] }
  | { type: 'state'; result: string }
export type Watch = { session: string; userId: string; writable:boolean; answerableQuestion?:string; emit: (frame: Frame) => void; end: () => void }
export type Device = Scope & {
  teamSettings?:TeamSettings; teamSync?:Promise<void>; teamCapabilities?:{files:boolean;members:boolean;delegation:boolean;nativeTeamwork:boolean}
  teamChange?:{id:string;finish:(settings?:TeamSettings)=>void}
  chatSettings?:ChatSettings
  chatChange?:{id:string;finish:(ok?:boolean)=>void}
  recoverImages?:boolean; imageRequest?:{id:string;finish:(files?:unknown[])=>void}
  routeId: string; instanceId?: string; hostName?: string; pluginVersion?: string; lastSeen: number; teamNode?:string
  workspace: string; ws: WebSocket; ready: boolean; files: boolean; canCreate: boolean; sessions: Map<string, SharedSession>
  modelRouting: boolean
  modelPicker: boolean
  steer?: boolean
  chatImages?: boolean
  renameChat?: boolean
  archiveChat?: boolean
  interrupt?: boolean
  modelQueries: Map<string,{session:string;archive?:boolean;finish:(result?:unknown)=>void}>
  historyQueries: Map<string,{session:string;finish:(result?:unknown)=>void}>
  history?: boolean
  watches: Map<string, Watch>; prompts: Map<string, (status: Delivery) => void>
  catalogueAt?: number
  pendingCatalogue?: Map<string, SharedSession>
  pendingGroups?: LocalGroup[]
  groups?: LocalGroup[]
  teamFiles: Map<string,()=>void>
  creation?: { id: string; finish: (result?: SharedSession | false) => void }
}
export type ChatAccess = { userId: string; spaces: Map<string,string>; managedSpaces: Set<string> }

export const defaultScope = 'default'

export const memberAccess=(group:LocalGroup)=>group.memberAccess??(group.workspaceShared?'operate':'off')
export function canCreateIn(device: Device, group: string | undefined, userId=device.userId) {
  if (group===undefined) return device.canCreate
  const target = device.groups?.find(item=>item.id===group)
  return target && (device.userId===userId || memberAccess(target)==='operate') ? (target.canCreate ?? device.canCreate) : false
}
export function visibleGroups(device: Device, userId: string) {
  const groups = device.groups ?? []
  if (device.userId===userId) return groups
  return device.workspace===defaultScope ? [] : groups.filter(group=>memberAccess(group)!=='off')
}
export function canOperateSession(device:Device,userId:string,session?:SharedSession) {
  return device.userId===userId || visibleGroups(device,userId)
    .some(group=>memberAccess(group)==='operate' && session?.groups.includes(group.id))
}
export function canSeeSession(device: Device, userId: string, session?: SharedSession) {
  return Boolean(session && (device.userId===userId ||
    visibleGroups(device,userId).some(group=>session.groups.includes(group.id))))
}
export function canChangePermissions(device: Device, userId: string, session?: SharedSession) {
  return device.userId===userId || visibleGroups(device,userId)
    .some(group=>memberAccess(group)==='operate' && group.membersCanChangePermissions===true && session?.groups.includes(group.id))
}
export function canConfigureChat(device: Device, access: ChatAccess) {
  return device.userId===access.userId || access.managedSpaces.has(device.workspace)
}
export function canRenameChat(device:Device,access:ChatAccess) {
  return device.renameChat===true && (device.workspace===defaultScope
    ? device.userId===access.userId : access.managedSpaces.has(device.workspace))
}
export function sessionView(device: Device, access: ChatAccess, session: SharedSession) {
  const userId=access.userId
  const writable=canOperateSession(device,userId,session)
  const configurable=writable && canConfigureChat(device,access)
  const owner = device.userId===userId
  return {...session,groups:owner ? session.groups :
    visibleGroups(device,userId).filter(group=>session.groups.includes(group.id)).map(group=>group.id),
    files:device.files,steer:writable && device.steer===true,chatImages:device.chatImages===true,writable,
    canRename:writable && canRenameChat(device,access),canArchive:owner && device.archiveChat===true,
    modelPicker:configurable && device.modelPicker,canChangePermissions:configurable && canChangePermissions(device,userId,session),
    interrupt:writable && device.interrupt===true}
}
