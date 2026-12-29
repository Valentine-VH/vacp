import type { WebSocket } from 'ws'

import {chatProvider,type ChatPlugin} from './chat-providers.js'
// Chat 连接的协议类型与纯权限判定逻辑。
// 这里不持有运行状态：所有函数只依赖入参（device/access/session）。

export type {ChatPlugin} from './chat-providers.js'
export type Scope = { id: string; plugin?:ChatPlugin; userId: string; name: string; email: string; nickname?:string|null; serviceAlias?: string|null; joinedAt?:Date|null }
export type SharedSession = { id: string; title: string; updatedAt: number; groups: string[]; outcome?: 'completed'|'stopped'|'error'; running?: boolean; question?: boolean; questionAccess?:'owner'|'operate'|'desktop'
  blank?:boolean; preview?:string; lastSeq?:number; replySeqs?:number[]; readOnly?:boolean }
export type LocalGroup = { id: string; name: string; canCreate?: boolean; workspaceShared?: boolean; memberAccess?:'read'|'operate'; membersCanChangePermissions?: boolean }
export type ChatSettings = {webAllowed:boolean;groups:{id:string;name:string;enabled:boolean;memberAccess?:"off"|"read"|"operate";membersCanChangePermissions?:boolean;canCreate?:boolean}[]}
export type Delivery = 'pending' | 'accepted' | 'rejected' | 'unknown'
export type TeamSettings = {enabled:boolean;webAllowed:boolean}
export type FileCard = { name: string; bytes: number }
/** 逐回合 token 用量：仅保留安全非负整数（输入/输出必有，其余可省）。 */
export type TokenUsage = {inputTokens?:number;outputTokens?:number;reasoningTokens?:number;cacheReadTokens?:number;cacheWriteTokens?:number}
/** assistant 消息中 tool-call 块的有序摘要（detail 为参数摘要）。 */
export type ToolCallCard = {name:string;detail?:string}
export type Message = { seq: number; role: 'user' | 'assistant'; text: string; files?: (FileCard & {image?:number;file?:number})[]; wireId?:string
  turn?:number; tools?:boolean; thinking?:boolean; outputLimited?:boolean
  reasoning?:string; toolCalls?:ToolCallCard[]; usage?:TokenUsage; cacheTag?:string }
export type ModelSelection = { provider:string; model:string; reasoningEffort?:string }
export type Choice = {id:string;name:string}
export type PermissionSettings = { current:string; options:Choice[] }
export type ModelCatalogue = { teamwork?:boolean; current:ModelSelection|null; fallback:ModelSelection|null;
  modelIssue?:'gateway-empty'|'gateway-unavailable'|'catalogue-unavailable';
  groups:{id:string;name:string;models:(Choice & {supportsImage?:boolean;reasoning?:{efforts:Choice[];defaultEffort?:string}})[]}[];
  permissions?:PermissionSettings }
export const traceTypes=['turn/start','turn/end','step/start','step/end','request/header','tool/call',
  'tool/result','compaction/start','compaction/end','user/message','assistant/message','context/update',
  'command/run','command/done'] as const
export type TraceEntry = {seq:number;time:number;type:typeof traceTypes[number];turn?:number;step?:number;name?:string;result?:string;callId?:string;compactionId?:string;detail?:string}
/** DSH 会话仍在排队（next-turn）的一条消息，供 Web 队列条展示与引导。 */
export type QueuedItem = { id: string; text: string; placement: 'queued' | 'steering' | 'context' }
/** 会话级斜杠命令目录项（commands 帧）。 */
export type CommandItem = {name:string;description:string;hint?:string}
export const statFields=['turns','steps','totalTokens','tokensPerSecond','cachePercent','contextPercent'] as const
export type SessionStats = Partial<Record<typeof statFields[number],number>>
export type Subagent = {id:string; mode:'one-shot'|'continuable'|'external'|'unknown'; label?:string; name?:string;
  runs?:{turn?:number;start:number;end:number;live?:boolean}[];
  status:'running'|'completed'|'stopped'|'inactive'|'external'|'unavailable'; tokens?:number; duration?:number}
export type Frame = { type: 'snapshot'; messages: Message[]; retained?: {seq:number;cacheTag:string}[]; draft: string; running?: boolean; result?:string; thinking?:boolean; before?:number }
  | { type: 'subagents'; items:Subagent[]; current?:Subagent; total?:number; measuredAt?:number }
  | { type: 'subagent-unavailable' }
  | { type: 'message'; message: Message }
  | { type: 'draft'; text: string } | { type: 'draft'; reset: true } | { type:'draft'; thinking:true }
  | { type:'draft'; reasoning: string }
  | { type:'question'; pending:{id:string;kind?:'approval'|'plan-review'|'question';ownerOnly?:boolean;items:unknown[]}|null }
  | { type:'owner-action'|'desktop-action' }
  | { type: 'activity' }
  | { type: 'model'; current:ModelSelection|null }
  | { type: 'permission'; current:string }
  | { type: 'trace'; entry:TraceEntry }
  | { type: 'telemetry'; stats:SessionStats; trace?:TraceEntry[] }
  | { type: 'state'; result: string }
  | { type: 'queue'; items:QueuedItem[] }
  | { type: 'commands'; items:CommandItem[] }
export type StreamClient = { emit(frame: Frame):void; end():void }
export type Watch = { clients:Set<StreamClient>; replay:Frame[]; bytes:number; session: string; branch?:string; userId: string; writable:boolean; answerableQuestion?:string; emit: (frame: Frame) => void; end: () => void }
export type Device = Scope & {
  teamSettings?:TeamSettings; teamSync?:Promise<void>; teamCapabilities?:{files:boolean;members:boolean;delegation:boolean;nativeTeamwork:boolean;git:boolean}
  teamChange?:{id:string;finish:(settings?:TeamSettings)=>void}
  chatSettings?:ChatSettings
  chatChange?:{id:string;finish:(ok?:boolean)=>void}
  recoverImages?:boolean; imageRequest?:{id:string;finish:(files?:unknown[])=>void}
  routeId: string; instanceId?: string; hostName?: string; pluginVersion?: string; lastSeen: number; teamNode?:string
  workspace: string; ws: WebSocket; ready: boolean; files: boolean; largeFiles?: boolean; canCreate: boolean; sessions: Map<string, SharedSession>
  modelRouting: boolean
  modelPicker: boolean
  steer?: boolean
  chatImages?: boolean
  chatFileInfo?: boolean
  chatFiles?: boolean
  sessionChanges?: boolean
  renameChat?: boolean
  archiveChat?: boolean
  queueDock?: boolean
  stopChat?: boolean
  approvals?: boolean
  slashCommands?: boolean
  queueEdit?: boolean
  forkChat?: boolean
  modelQueries: Map<string,{session:string;archive?:boolean;approval?:string;finish:(result?:unknown)=>void}>
  historyQueries: Map<string,{session:string;branch?:string;finish:(result?:unknown)=>void}>
  subagents?: boolean
  commandQueries: Map<string,{session:string;finish:(result?:unknown)=>void}>
  forkQueries: Map<string,{session:string;finish:(result?:unknown)=>void}>
  statusAck?: boolean
  statusQueries: Map<string,(checked:boolean)=>void>
  history?: boolean
  /** 插件 v3：历史翻页按「轮」取数（一轮从用户消息开始），而非按消息条数。 */
  historyRounds?: boolean
  watches: Map<string, Watch>; prompts: Map<string, (status: Delivery) => void>
  catalogueAt?: number
  canContinue?: boolean
  pendingCatalogue?: Map<string, SharedSession>
  pendingGroups?: LocalGroup[]
  groups?: LocalGroup[]
  teamFiles: Map<string,(lease?:unknown)=>void>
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
  return chatProvider(device.plugin).ownerOnly || device.workspace===defaultScope ? [] : groups.filter(group=>memberAccess(group)!=='off')
}
export function canOperateSession(device:Device,userId:string,session?:SharedSession) {
  if (session?.readOnly) return false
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
  if (!chatProvider(device.plugin).remoteConfiguration) return false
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
    ...(owner && device.sessionChanges ? {sessionChanges:true} : {}),
    modelPicker:configurable && device.modelPicker,canChangePermissions:configurable && canChangePermissions(device,userId,session),
    queueDock:writable && device.queueDock===true,
    stop:writable && device.stopChat===true,
    slashCommands:writable && device.slashCommands===true,queueEdit:writable && device.queueEdit===true,
    forkChat:device.forkChat===true}
}
