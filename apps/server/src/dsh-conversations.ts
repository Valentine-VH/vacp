import { BadRequestException, ConflictException, Controller, Body, ForbiddenException, Get, Header, HttpCode,
  HttpException, HttpStatus, NotFoundException, Param, Post, Put, Query, Req, Res } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { accountHash, readInstance, rememberInstance } from './agent-plugin-sessions.js'
import {devices,deviceKey} from './agent-presence.js'
import { pool } from './database.js'
import { actor, uuid } from './identity.js'
import type { WorkspaceRequest } from './workspace-access.js'
import { readFileRelaySettings, promptFiles, reserveFileRelay, validFilename } from './file-relay-settings.js'
import { bindTeamDevice,disableTeamDevice,claimTeamDshTask,delegateTeamDshTask,finishTeamDshTask,missingTeamImages,restoreTeamImages,updateTeamDshDraft,type TeamProcess } from './team-dsh.js'

type Scope = { id: string; userId: string; name: string; email: string; serviceAlias?: string|null }
type SharedSession = { id: string; title: string; updatedAt: number; groups: string[] }
type LocalGroup = { id: string; name: string; canCreate?: boolean; workspaceShared?: boolean; memberAccess?:'read'|'operate'; membersCanChangePermissions?: boolean }
type ChatSettings = {webAllowed:boolean;groups:{id:string;name:string;enabled:boolean}[]}
type Delivery = 'pending' | 'accepted' | 'rejected' | 'unknown'
type TeamSettings = {enabled:boolean;webAllowed:boolean}
type FileCard = { name: string; bytes: number }
type Message = { seq: number; role: 'user' | 'assistant'; text: string; files?: (FileCard & {image?:number})[]; wireId?:string
  turn?:number; tools?:boolean; thinking?:boolean }
type ModelSelection = { provider:string; model:string; reasoningEffort?:string }
type Choice = {id:string;name:string}
type PermissionSettings = { current:string; options:Choice[] }
type ModelCatalogue = { teamwork?:boolean; current:ModelSelection|null; fallback:ModelSelection|null;
  groups:{id:string;name:string;models:(Choice & {reasoning?:{efforts:Choice[];defaultEffort?:string}})[]}[];
  permissions?:PermissionSettings }
const traceTypes=['turn/start','turn/end','step/start','step/end','request/header','tool/call',
  'tool/result','compaction/start','compaction/end','user/message','assistant/message','context/update'] as const
type TraceEntry = {seq:number;time:number;type:typeof traceTypes[number];turn?:number;step?:number;name?:string;result?:string;callId?:string;compactionId?:string}
const statFields=['turns','steps','totalTokens','tokensPerSecond','cachePercent','contextPercent'] as const
type SessionStats = Partial<Record<typeof statFields[number],number>>
type Frame = { type: 'snapshot'; messages: Message[]; draft: string; running?: boolean; result?:string; thinking?:boolean }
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
type Watch = { session: string; userId: string; writable:boolean; answerableQuestion?:string; emit: (frame: Frame) => void; end: () => void }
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
  modelQueries: Map<string,{session:string;archive?:boolean;finish:(result?:unknown)=>void}>
  watches: Map<string, Watch>; prompts: Map<string, (status: Delivery) => void>
  catalogueAt?: number
  pendingCatalogue?: Map<string, SharedSession>
  pendingGroups?: LocalGroup[]
  groups?: LocalGroup[]
  teamFiles: Map<string,()=>void>
  creation?: { id: string; finish: (result?: SharedSession | false) => void }
}

const sessionId = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9_-]{1,160}$/i.test(id)
const wireLimit = 512 * 1024
const defaultScope = 'default'
const createdSessionId = (scope: string, id: string) => 'session-vacp-chat-' + scope + '-' + id
function canCreateIn(device: Device, group: string | undefined, userId=device.userId) {
  if (group===undefined) return device.canCreate
  const target = device.groups?.find(item=>item.id===group)
  return target && (device.userId===userId || memberAccess(target)==='operate') ? (target.canCreate ?? device.canCreate) : false
}
const memberAccess=(group:LocalGroup)=>group.memberAccess??(group.workspaceShared?'operate':'off')
function visibleGroups(device: Device, userId: string) {
  const groups = device.groups ?? []
  if (device.userId===userId) return groups
  return device.workspace===defaultScope ? [] : groups.filter(group=>memberAccess(group)!=='off')
}
function canOperateSession(device:Device,userId:string,session?:SharedSession) {
  return device.userId===userId || visibleGroups(device,userId)
    .some(group=>memberAccess(group)==='operate' && session?.groups.includes(group.id))
}
function canSeeSession(device: Device, userId: string, session?: SharedSession) {
  return Boolean(session && (device.userId===userId ||
    visibleGroups(device,userId).some(group=>session.groups.includes(group.id))))
}
function canChangePermissions(device: Device, userId: string, session?: SharedSession) {
  return device.userId===userId || visibleGroups(device,userId)
    .some(group=>memberAccess(group)==='operate' && group.membersCanChangePermissions===true && session?.groups.includes(group.id))
}
function canConfigureChat(device: Device, access: ChatAccess) {
  return device.userId===access.userId || access.managedSpaces.has(device.workspace)
}
function canRenameChat(device:Device,access:ChatAccess) {
  return device.renameChat===true && (device.workspace===defaultScope
    ? device.userId===access.userId : access.managedSpaces.has(device.workspace))
}
function sessionView(device: Device, access: ChatAccess, session: SharedSession) {
  const userId=access.userId
  const writable=canOperateSession(device,userId,session)
  const configurable=writable && canConfigureChat(device,access)
  const owner = device.userId===userId
  return {...session,groups:owner ? session.groups :
    visibleGroups(device,userId).filter(group=>session.groups.includes(group.id)).map(group=>group.id),
    files:device.files,steer:writable && device.steer===true,chatImages:device.chatImages===true,writable,
    canRename:writable && canRenameChat(device,access),canArchive:owner && device.archiveChat===true,
    modelPicker:configurable && device.modelPicker,canChangePermissions:configurable && canChangePermissions(device,userId,session)}
}
function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function readTeamProcess(value:unknown):TeamProcess|undefined {
  if (!Array.isArray(value)) return
  return value.slice(0,24).flatMap<TeamProcess[number]>(item=>{
    const {kind,text}=object(item)
    if (typeof text!=='string' || !text.trim() || text.length>1500) return []
    if (kind==='tool' && /^[\w./:-]{1,100}$/.test(text)) return [{kind,text}]
    if (kind==='thinking') return [{kind,text:'模型推理'}]
    return kind==='progress' ? [{kind,text}] : []
  })
}

const modelField = (value:unknown):value is string =>
  typeof value==='string' && value.length>0 && value.length<=200 && !/[\u0000-\u001f\u007f]/u.test(value)

function readModel(value:unknown):ModelSelection|undefined {
  const {provider,model,reasoningEffort}=object(value)
  if (modelField(provider) && modelField(model) && (reasoningEffort===undefined || modelField(reasoningEffort))) {
    return {provider,model,...(reasoningEffort===undefined?{}:{reasoningEffort})}
  }
}

function readChoices(values:unknown):Choice[] {
  return Array.isArray(values)?values.flatMap(value=>{
    const {id,name}=object(value)
    return modelField(id) && modelField(name) ? [{id,name}] : []
  }):[]
}

function readTrace(value:unknown):TraceEntry|undefined {
  const {seq,time,type,turn,step,name,result,callId,compactionId}=object(value)
  const kind=traceTypes.find(entry=>entry===type)
  if (!kind || typeof seq!=='number' || !Number.isSafeInteger(seq) || seq<0 ||
    typeof time!=='number' || !Number.isSafeInteger(time) || time<0 || time>8.64e15) return
  return {seq,time,type:kind,
    ...(typeof turn==='number' && Number.isSafeInteger(turn) && turn>=0?{turn}:{}),
    ...(typeof step==='number' && Number.isSafeInteger(step) && step>=0?{step}:{}),
    ...(typeof name==='string' && /^[\w./:-]{1,100}$/.test(name) && (kind==='request/header' || kind==='tool/call')?{name}:{}),
    ...(typeof callId==='string' && /^[\w./:-]{1,100}$/.test(callId) && (kind==='tool/call' || kind==='tool/result')?{callId}:{}),
    ...(typeof compactionId==='string' && /^[\w./:-]{1,100}$/.test(compactionId) &&
      (kind==='compaction/start' || kind==='compaction/end')?{compactionId}:{}),
    ...(typeof result==='string' && ['completed','error','canceled','cancelled','aborted'].includes(result)?{result}:{}),
  }
}

function readModelCatalogue(value:unknown):ModelCatalogue|undefined {
  const {current,fallback,groups,permissions,teamwork}=object(value)
  if (!Array.isArray(groups)) return
  const permission=object(permissions)
  return { ...(typeof teamwork==='boolean'?{teamwork}:{}),current:readModel(current)??null,fallback:readModel(fallback)??null,
    ...(modelField(permission.current)?{permissions:{current:permission.current,options:readChoices(permission.options)}}:{}),
    groups:groups.flatMap(value=>{
      const {id,name,models}=object(value)
      if (!modelField(id) || !modelField(name) || !Array.isArray(models)) return []
      return [{id,name,models:models.flatMap(value=>{
        const {id,name,reasoning}=object(value)
        if (!modelField(id) || !modelField(name)) return []
        const {efforts:raw,defaultEffort}=object(reasoning)
        const efforts=readChoices(raw)
        return [{id,name,...(efforts.length?{reasoning:{efforts,
          ...(efforts.some(effort=>effort.id===defaultEffort)?{defaultEffort:defaultEffort as string}:{})}}:{})}]
      })}]
    }) }
}

function readMessage(value: unknown): Message | undefined {
  const {seq, role, text, files: rawFiles, wireId, turn, tools, thinking} = object(value)
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 ||
    (role !== 'user' && role !== 'assistant') || typeof text !== 'string' || text.length > 8000) return
  const files = Array.isArray(rawFiles) ? rawFiles.slice(0, 12).flatMap(item => {
    const { name, bytes, image } = object(item)
    return validFilename(name) && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0
      ? [{ name, bytes, ...(typeof image==='number' && Number.isInteger(image) && image>=0 && image<12 ? {image} : {}) }] : []
  }) : []
  return {seq, role, text, ...(files.length ? { files } : {}),
    ...(typeof turn==='number' && Number.isSafeInteger(turn) && turn>=0 ? {turn} : {}),
    ...(tools===true ? {tools} : {}), ...(thinking===true ? {thinking} : {}),
    ...(role==='user' && typeof wireId==='string' && uuid.test(wireId) ? {wireId} : {})}
}


function readFrame(value: unknown): Frame | undefined {
  const frame = object(value)
  if (frame.type==='owner-action' || frame.type==='desktop-action') return {type:frame.type}
  if (frame.type === 'snapshot' && Array.isArray(frame.messages) && frame.messages.length <= 32 &&
    typeof frame.draft === 'string' && frame.draft.length <= 8000) {
    return { type: 'snapshot', messages: frame.messages.map(readMessage).filter(message => message !== undefined),
      draft: frame.draft, ...(frame.running === true ? { running: true } : {}),
      ...(frame.thinking===true ? {thinking:true} : {}),
      ...(typeof frame.result==='string' && frame.result.length<=40 ? {result:frame.result} : {}) }
  }
  if (frame.type==='question') {
    if (frame.pending===null) return {type:'question',pending:null}
    const {id,items,kind,ownerOnly}=object(frame.pending)
    if (typeof id!=='string' || !uuid.test(id) || !Array.isArray(items) || !items.length ||
        items.length>32 || JSON.stringify(items).length>120000) return
    for (const item of items) {
      const q=object(item)
      if (typeof q.id!=='string' || typeof q.question!=='string' || q.intent ||
          (q.header!==undefined && typeof q.header!=='string') ||
          (q.detail!==undefined && typeof q.detail!=='string') ||
          (q.options!==undefined && (!Array.isArray(q.options) || !q.options.every(opt=>
            typeof object(opt).label==='string' && (object(opt).description===undefined || typeof object(opt).description==='string'))))) return
    }
    if (kind!==undefined && kind!=='question' && kind!=='plan-review' && kind!=='approval') return
    return {type:'question',pending:{id,items,kind,ownerOnly:ownerOnly===true || kind==='approval' || kind==='plan-review'}}
  }
  if (frame.type === 'activity') return { type: 'activity' }
  if (frame.type === 'model') {
    const current=frame.current===null ? null : readModel(frame.current)
    if (current!==undefined) return {type:'model',current}
  }
  if (frame.type==='permission' && modelField(frame.current)) return {type:'permission',current:frame.current}
  if (frame.type==='trace') {
    const entry=readTrace(frame.entry)
    if (entry) return {type:'trace',entry}
  }
  if (frame.type==='telemetry') {
    const raw=object(frame.stats)
    const stats:SessionStats={}
    for (const key of statFields) {
      const value=raw[key]
      if (typeof value==='number' && Number.isFinite(value) && value>=0) stats[key]=value
    }
    return {type:'telemetry',stats,...(Array.isArray(frame.trace)
      ? {trace:frame.trace.slice(-80).map(readTrace).filter(entry=>entry!==undefined)} : {})}
  }
  if (frame.type === 'message') {
    const message = readMessage(frame.message)
    if (message) return {type: 'message', message}
  }
  if (frame.type === 'draft') {
    if (frame.reset === true) return { type: 'draft', reset: true }
    if (frame.thinking===true) return {type:'draft',thinking:true}
    if (typeof frame.text === 'string' && frame.text.length <= 8000) return { type: 'draft', text: frame.text }
  }
  if (frame.type === 'state' && typeof frame.result === 'string' && frame.result.length <= 40) {
    return { type: 'state', result: frame.result }
  }
}

const pendingScopes=new Map<string,Promise<Scope|undefined>>()
function scope(workspace:string,account:{tokenHash:string}|{id:string},instanceId?:string) {
  if(!('id' in account))return readScope(workspace,account)
  const key=workspace+'/'+account.id+'/'+(instanceId??'')
  const existing=pendingScopes.get(key)
  if(existing)return existing
  const result=readScope(workspace,account,instanceId).finally(()=>pendingScopes.delete(key))
  pendingScopes.set(key,result)
  return result
}
async function readScope(workspace: string, account: { tokenHash: string } | { id: string }, instanceId?:string) {
  const { rows: [result] } = await pool.query<Scope>(`
    SELECT a.id,a.user_id AS "userId",a.device AS name,u.email,i.service_alias AS "serviceAlias"
    FROM vacp_plugin_accounts a LEFT JOIN vacp_plugin_account_instances i ON i.account_id=a.id AND i.id=$3::uuid
    JOIN vacp_users u ON u.id=a.user_id
    WHERE a.${'id' in account ? 'id' : 'token_hash'}=$2 AND a.plugin='dsh'
      AND a.expires_at>now() AND a.closed_at IS NULL AND i.closed_at IS NULL
      AND ($3::uuid IS NOT NULL OR NOT EXISTS(SELECT 1 FROM vacp_plugin_account_instances x WHERE x.account_id=a.id AND x.closed_at IS NOT NULL))
      AND ($1::uuid IS NULL OR (
        NOT EXISTS (SELECT 1 FROM vacp_agent_workspace_devices d WHERE d.workspace_id=$1 AND d.account_id=a.id
          AND ($3::uuid IS NULL OR d.instance_id IN (a.id,$3::uuid)) AND d.closed_at IS NOT NULL) AND
        EXISTS (SELECT 1 FROM vacp_members m WHERE m.user_id=a.user_id AND m.workspace_id=$1 AND m.role<>'viewer')
        AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations r WHERE r.account_id=a.id AND r.workspace_id=$1)
      ))
  `, [workspace===defaultScope ? null : workspace, 'id' in account ? account.id : account.tokenHash,instanceId??null])
  return result
}

function tell(device: Device, msg: object) {
  if (device.ws.readyState !== WebSocket.OPEN || device.ws.bufferedAmount > wireLimit) return false
  device.ws.send(JSON.stringify(msg))
  return true
}

async function recoverMissingImages(device:Device,node:string) {
  const current=()=>device.teamNode===node && device.teamSettings?.enabled===true &&
    devices.get(deviceKey(device.workspace,device.routeId))===device && device.ws.readyState===WebSocket.OPEN
  const jobs=await missingTeamImages(node)
  for (const job of jobs) {
    if (!current() || device.imageRequest) return
    const id=randomUUID()
    const files=await new Promise<unknown[]|undefined>(resolve=>{
      const finish=(value?:unknown[])=>{
        clearTimeout(timer)
        if (device.imageRequest?.id===id) device.imageRequest=undefined
        resolve(value)
      }
      const timer=setTimeout(finish,12_000)
      device.imageRequest={id,finish}
      if (!tell(device,{...job,type:'team-image-request',request:id})) finish()
    })
    if (!files || !current()) return
    if (files.length) await restoreTeamImages(node,job.id,files)
    console.info('Team image recovery',job.id,files.length?'received':'source unavailable')
  }
}

function applyTeamSettings(device:Device,settings:TeamSettings) {
  const previous=device.teamSettings
  device.teamSettings=settings
  if (previous?.enabled===settings.enabled) return device.teamSync
  const sync=(device.teamSync??Promise.resolve()).then(async()=>{
    const instance=device.instanceId
    if (!instance || device.workspace===defaultScope || devices.get(deviceKey(device.workspace,device.routeId))!==device) return
    if (settings.enabled) {
      device.teamNode=await bindTeamDevice(device.workspace,device.id,instance,
        device.name+' · '+device.hostName+' · '+instance.slice(0,8),!!device.teamCapabilities?.files,!!device.teamCapabilities?.members,true)
      if (device.recoverImages) void recoverMissingImages(device,device.teamNode).catch(()=>{
        console.warn('Team image recovery deferred for device',instance.slice(0,8))
      })
    } else {
      device.imageRequest?.finish()
      await disableTeamDevice(device.workspace,device.id,instance)
    }
  })
  device.teamSync=sync
  void sync.catch(()=>device.ws.terminate())
  return sync
}

function receive(device: Device, msg: Record<string, unknown>) {
  if (msg.type === 'catalog' && Array.isArray(msg.sessions) && msg.sessions.length <= 200) {
    const groups = Array.isArray(msg.groups) ? msg.groups.slice(0,1000).flatMap(value=>{
      const {id,name,canCreate,workspaceShared,memberAccess:mode,membersCanChangePermissions}=object(value)
      return sessionId(id) && typeof name==='string' && name.trim() ?
        [{id,name:name.slice(0,160),...(typeof canCreate==='boolean' ? {canCreate} : {}),
          ...(mode==='read' ? {memberAccess:'read' as const} : mode==='operate' || (mode===undefined && workspaceShared===true)
            ? {workspaceShared:true,memberAccess:'operate' as const,
              ...(membersCanChangePermissions===true ? {membersCanChangePermissions:true} : {})} : {})}] : []
    }) : undefined
    if (msg.first === true) {
      device.pendingCatalogue = new Map()
      device.pendingGroups = groups
    }
    const sessions = msg.paged === true ? device.pendingCatalogue : new Map<string, SharedSession>()
    if (!sessions) { device.ws.close(1008); return }
    for (const item of msg.sessions) {
      if (sessionId(item?.id) && !item.id.toLowerCase().startsWith('session-vacp-team-') && typeof item.title === 'string') {
        sessions.set(item.id, { id: item.id, title: item.title.slice(0, 160),
          updatedAt: Number.isSafeInteger(item.updatedAt) ? item.updatedAt : 0,
          groups:Array.isArray(item.groups) ? item.groups.slice(0,1000).filter(sessionId) : [] })
      }
    }
    if (sessions.size>20_000) { device.ws.close(1009); return }
    if (msg.paged === true && msg.last !== true) return
    device.groups = msg.paged === true ? device.pendingGroups : groups
    device.pendingCatalogue = undefined
    device.pendingGroups = undefined
    device.catalogueAt = Date.now()
    device.sessions = sessions
    device.canCreate = msg.canCreate === true
    device.ready = true
    const chat=object(msg.chatSettings)
    device.chatSettings=device.workspace!==defaultScope && typeof chat.webAllowed==='boolean' && Array.isArray(chat.groups)
      ? {webAllowed:chat.webAllowed,groups:chat.groups.slice(0,1000).flatMap(value=>{
        const {id,name,enabled}=object(value)
        return sessionId(id) && typeof name==='string' && name.trim() && typeof enabled==='boolean'
          ? [{id,name:name.slice(0,160),enabled}] : []
      })} : undefined
    const settings=object(msg.teamSettings)
    if (device.instanceId && device.workspace!==defaultScope && typeof settings.enabled==='boolean' && typeof settings.webAllowed==='boolean') {
      void applyTeamSettings(device,{enabled:settings.enabled,webAllowed:settings.webAllowed})
    }
    for (const watch of device.watches.values()) {
      const session=sessions.get(watch.session)
      if (!canSeeSession(device,watch.userId,session) || watch.writable!==canOperateSession(device,watch.userId,session)) watch.end()
    }
  }
  if (typeof msg.id !== 'string') return
  if (msg.type==='chat-configured' && device.chatChange?.id===msg.id) {
    device.chatChange.finish(msg.ok===true)
    return
  }
  if (msg.type==='team-images' && device.imageRequest?.id===msg.id) {
    device.imageRequest.finish(Array.isArray(msg.files) && msg.files.length<=3 ? msg.files : undefined)
    return
  }
  if (msg.type==='team-configured' && device.teamChange?.id===msg.id) {
    const state=object(msg.teamSettings)
    const change=device.teamChange
    if (msg.ok===true && state.webAllowed===true && typeof state.enabled==='boolean') {
      const settings={enabled:state.enabled,webAllowed:true}
      void Promise.resolve(applyTeamSettings(device,settings)).then(()=>change.finish(settings),()=>change.finish())
    } else change.finish()
    return
  }
  if (msg.type==='model-response') {
    const pending=device.modelQueries.get(msg.id)
    if (pending && (pending.archive || device.sessions.has(pending.session))) pending.finish(msg.result)
    return
  }
  if (msg.type==='team-files-received' && device.teamNode) {
    device.teamFiles.get(msg.id)?.()
    return
  }
  if (msg.type==='team-draft' && device.teamNode && uuid.test(msg.id) && typeof msg.text==='string' &&
    msg.text.length<=8000 && typeof msg.revision==='number' && Number.isSafeInteger(msg.revision) &&
    msg.revision>0 && msg.revision<=100_000) {
    void updateTeamDshDraft(device.teamNode,msg.id,msg.revision,msg.text,
      typeof msg.lease==='string' && uuid.test(msg.lease)?msg.lease:null,readTeamProcess(msg.process)).catch(()=>device.ws.terminate())
    return
  }
  if (msg.type === 'create-result' && device.creation?.id === msg.id) {
    const created = device.sessions.get(createdSessionId(device.workspace, msg.id))
    device.creation.finish(msg.status === 'created' ? created : false)
    return
  }
  if (msg.type==='team-result' && device.teamNode && uuid.test(msg.id)) {
    device.teamFiles.get(msg.id)?.()
    const lease=typeof msg.lease==='string' && uuid.test(msg.lease)?msg.lease:null
    if (msg.status==='delegate' && lease) {
      void delegateTeamDshTask(device.teamNode,msg.id,lease,msg.assignments).catch(()=>device.ws.terminate())
      return
    }
    const text=typeof msg.text==='string' ? msg.text.slice(0,8000) : ''
    const error=msg.status==='completed' && text ? null : msg.reason==='model'
      ? 'DSH 无法使用已配置的网关模型，请检查模型同步、可用状态和会话。'
      : msg.reason==='read-only' ? 'DSH 无法启用只读权限，本次复核未执行。'
      : msg.reason==='teamwork' ? '此设备未加载 DSH 智能体团队协作服务。'
      : msg.reason==='team-permission' ? 'DSH 无法应用 Team 命令审批设置，请在该设备的 VACP 插件检查权限预设。'
      : 'DSH 未返回可展示结果，请在专用会话查看详情。'
    const session=typeof msg.nativeSessionId==='string' && msg.nativeSessionId.length<=128 ? msg.nativeSessionId : null
    void finishTeamDshTask(device.teamNode,msg.id,error ? null : text,error,session,lease,msg.files,readTeamProcess(msg.process)).catch(()=>device.ws.terminate())
    return
  }
  if (msg.type === 'frame') {
    const watch = device.watches.get(msg.id)
    if (!watch || !device.sessions.has(watch.session)) return
    const frame = readFrame(msg.frame)
    if (!frame) return
    if (frame.type==='question') {
      if (!canOperateSession(device,watch.userId,device.sessions.get(watch.session))) {
        watch.answerableQuestion=undefined
        if (frame.pending) return watch.emit({type:'owner-action'})
      }
      watch.answerableQuestion=frame.pending?.ownerOnly ? undefined : frame.pending?.id
      if (frame.pending?.ownerOnly && watch.userId!==device.userId) return watch.emit({type:'owner-action'})
    } else if (frame.type==='owner-action' || frame.type==='desktop-action' || frame.type==='state') watch.answerableQuestion=undefined
    watch.emit(frame)
  }
  if (msg?.type === 'watch-ended') device.watches.get(msg.id)?.end()
  if (msg?.type === 'receipt' && (msg.status === 'accepted' || msg.status === 'rejected')) {
    device.prompts.get(msg.id)?.(msg.status)
  }
}

export function installDshConnector(server: Server, encryptedPaths: readonly string[] = []) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: wireLimit })
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (req.url && encryptedPaths.includes(req.url)) return
    if (req.url !== '/api/v1/dsh-connector/ws') return socket.destroy()
    if (req.headers.origin || sockets.clients.size >= 100) return socket.destroy()
    sockets.handleUpgrade(req, socket, head, ws => sockets.emit('connection', ws))
  }
  server.on('upgrade', upgrade)

  sockets.on('connection', (ws: WebSocket) => {
    let device: Device | undefined
    let authorizing = false
    let alive = true
    let checking = false
    const hello = setTimeout(() => ws.terminate(), 5000)
    ws.on('pong', () => {
      alive = true
      if (device) device.lastSeen = Date.now()
    })
    ws.on('error', () => ws.terminate())
    const heartbeat = setInterval(async () => {
      if (!device || checking) return
      if (!alive) { ws.terminate(); return }
      alive = false
      ws.ping()
      checking = true
      try {
        if (!await scope(device.workspace, { id: device.id },device.instanceId)) ws.close(1008)
        else {
          tell(device, { type: 'heartbeat' })
          if (device.teamNode && device.teamSettings?.enabled!==false && device.ws.readyState===WebSocket.OPEN &&
            devices.get(deviceKey(device.workspace,device.routeId))===device) {
            const task=await claimTeamDshTask(device.teamNode)
            if (task) {
              const {packet,releaseFiles}=task
              if (packet.context.delegated && !device.teamCapabilities?.delegation) {
                releaseFiles?.()
                await finishTeamDshTask(device.teamNode,packet.id,null,'请更新 Leader 的 VACP 插件后重新发起汇总。',null,packet.lease)
                return
              }
              if (packet.context.dshTeamwork && !device.teamCapabilities?.nativeTeamwork) {
                releaseFiles?.()
                await finishTeamDshTask(device.teamNode,packet.id,null,'请更新该设备的 VACP 插件，以执行启用了 DSH 团队协作的任务。',null,packet.lease)
                return
              }
              if (packet.model && !device.modelRouting) {
                releaseFiles?.()
                await finishTeamDshTask(device.teamNode,packet.id,null,'请更新 DSH 的 VACP 插件，以使用工作空间模型。',null,packet.lease)
                return
              }
              if (releaseFiles) {
                const timer=setTimeout(()=>release(),25_000)
                function release() {
                  clearTimeout(timer)
                  device?.teamFiles.delete(packet.id)
                  releaseFiles?.()
                }
                device.teamFiles.set(packet.id,release)
              }
              if (!tell(device,{type:'team-prompt',...packet})) {
                device.teamFiles.get(packet.id)?.()
                device.ws.terminate()
              }
            }
          }
        }
      } catch { ws.terminate() }
      finally { checking = false }
    }, 5000)
    ws.on('close', () => {
      clearTimeout(hello)
      clearInterval(heartbeat)
      if (!device) return
      const key = deviceKey(device.workspace, device.routeId)
      if (devices.get(key) === device) devices.delete(key)
      for (const watch of device.watches.values()) watch.end()
      for (const query of device.modelQueries.values()) query.finish()
      device.teamChange?.finish()
      device.chatChange?.finish()
      device.imageRequest?.finish()
      for (const settle of device.prompts.values()) settle('unknown')
      for (const release of device.teamFiles.values()) release()
      device.creation?.finish()
    })
    ws.on('message', async (data, binary) => {
      try {
        if (binary) { ws.close(1003); return }
        const msg = object(JSON.parse(data.toString()))
        if (ws.readyState!==WebSocket.OPEN) return
        if (device) { receive(device, msg); return }
        if (authorizing || msg.type !== 'hello' || msg.v !== 1 || typeof msg.workspace !== 'string' ||
          (!uuid.test(msg.workspace) && msg.workspace!==defaultScope) || typeof msg.token !== 'string') {
          ws.close(1008)
          return
        }
        authorizing = true
        const instance = msg.instance === undefined ? undefined : readInstance(msg.instance)
        const account = await readScope(msg.workspace, { tokenHash: accountHash({headers:{ authorization:'Bearer ' + msg.token }}) },instance?.id)
        if (ws.readyState !== WebSocket.OPEN) return
        if (!account) { ws.close(1008); return }
        if (instance) await rememberInstance(account.id,instance)
        if (msg.workspace!==defaultScope) await pool.query(`INSERT INTO vacp_agent_workspace_devices(workspace_id,account_id,instance_id)
          VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[msg.workspace,account.id,instance?.id??account.id])
        const teamNode=instance && msg.team===true && msg.workspace!==defaultScope
          ? await bindTeamDevice(msg.workspace,account.id,instance.id,account.name+' · '+instance.hostName+' · '+instance.id.slice(0,8),msg.teamFiles===true,msg.teamMembers===true)
          : undefined
        if (ws.readyState !== WebSocket.OPEN) return
        clearTimeout(hello)
        device = { ...account, routeId: instance ? account.id + '~' + instance.id : account.id,
          recoverImages:msg.teamImageRecovery===true,
          teamCapabilities:{files:msg.teamFiles===true,members:msg.teamMembers===true,delegation:msg.teamDelegation===true,nativeTeamwork:msg.nativeTeamwork===true},
          instanceId: instance?.id, hostName: instance?.hostName, pluginVersion: instance?.pluginVersion,
          lastSeen: Date.now(), teamNode, workspace: msg.workspace, ws, ready: false, files: msg.files === true,
          sessions: new Map(), watches: new Map(), prompts: new Map(), teamFiles:new Map(), canCreate: false,
          modelRouting: msg.modelRouting===true,modelPicker:msg.modelPicker===true,modelQueries:new Map(),
          steer:msg.steer===true,chatImages:msg.chatImages===true,renameChat:msg.renameChat===true,archiveChat:msg.archiveChat===true }
        const key = deviceKey(device.workspace, device.routeId)
        devices.get(key)?.ws.close(4001, 'replaced')
        devices.set(key, device)
        if (!await readScope(device.workspace,{id:account.id},instance?.id)) { ws.close(1008);return }
        tell(device, { type: 'welcome', v: 1, catalogPages: true })
      } catch { ws.close(1008) }
    })
  })
  return () => {
    server.off('upgrade', upgrade)
    for (const ws of sockets.clients) ws.terminate()
    sockets.close()
  }
}

async function chatAccess(req: WorkspaceRequest, workspace?: string) {
  const user = await actor(req)
  if (workspace===defaultScope) return {userId:user.id,spaces:new Map<string,string>(),managedSpaces:new Set<string>()}
  if (workspace!==undefined && !uuid.test(workspace)) throw new NotFoundException()
  const {rows} = await pool.query<{id:string;name:string;role:string}>(`
    SELECT w.id,w.name,m.role FROM vacp_workspaces w JOIN vacp_effective_members m ON m.workspace_id=w.id
    WHERE m.user_id=$1 AND m.role<>'viewer' AND ($2::uuid IS NULL OR w.id=$2)
  `,[user.id,workspace??null])
  const spaces = new Map(rows.map(row=>[row.id,row.name]))
  if (workspace!==undefined && !spaces.has(workspace)) throw new NotFoundException()
  const managedSpaces=new Set(rows.filter(row=>['owner','admin','maintainer'].includes(row.role)).map(row=>row.id))
  return {userId:user.id,spaces,managedSpaces}
}

type ChatAccess = Awaited<ReturnType<typeof chatAccess>>
function canSeeDevice(device: Device, access: ChatAccess) {
  return device.workspace===defaultScope ? device.userId===access.userId :
    access.spaces.has(device.workspace) && (device.userId===access.userId || visibleGroups(device,access.userId).length>0)
}

async function getDevice(req: WorkspaceRequest, workspace: string, id: string, session?: string) {
  const access = await chatAccess(req, workspace)
  const device = devices.get(deviceKey(workspace, id))
  if (!device?.ready || !canSeeDevice(device,access) ||
    !await scope(workspace, { id: device.id },device.instanceId) || devices.get(deviceKey(workspace, id)) !== device ||
    !canSeeDevice(device,access) || device.ws.readyState !== WebSocket.OPEN ||
    (session && !canSeeSession(device,access.userId,device.sessions.get(session)))) {
    throw new NotFoundException('设备离线或会话授权已失效')
  }
  return {device,userId:access.userId,access}
}

async function onlineDevices(access: ChatAccess, workspace?: string, id?: string) {
  const candidates = [...devices.values()].filter(device => device.ready && (!workspace || device.workspace===workspace) &&
    (id===undefined || device.routeId===id) &&
    canSeeDevice(device,access) && device.ws.readyState===WebSocket.OPEN)
  const allowed = await Promise.all(candidates.map(device=>scope(device.workspace,{id:device.id},device.instanceId)))
  candidates.forEach((device,index)=>{device.serviceAlias=allowed[index]?.serviceAlias})
  return candidates.filter((device,index)=>allowed[index] && devices.get(deviceKey(device.workspace,device.routeId))===device &&
    canSeeDevice(device,access) && device.ws.readyState===WebSocket.OPEN)
}

const deviceInfo = (device: Device) => ({id:device.routeId,name:device.name,hostName:device.hostName,serviceAlias:device.serviceAlias,
  instanceId:device.instanceId ?? device.id,pluginVersion:device.pluginVersion,lastSeen:new Date(device.lastSeen).toISOString()})

@Controller(['api/v1/workspaces/:workspace/dsh-conversations','api/v1/dsh-conversations'])
export class DshConversationsController {
  private async chatConfigDevice(req:WorkspaceRequest,workspace:string,id:string) {
    if (!uuid.test(workspace??'')) throw new NotFoundException()
    const access=await chatAccess(req,workspace)
    if (!access.managedSpaces.has(workspace)) throw new ForbiddenException('需要工作空间管理员或维护角色')
    const device=devices.get(deviceKey(workspace,id))
    if (!device?.ready || device.ws.readyState!==WebSocket.OPEN ||
        !await scope(workspace,{id:device.id},device.instanceId) || devices.get(deviceKey(workspace,id))!==device)
      throw new NotFoundException('此设备已离线或未接入当前工作空间')
    if (!device.chatSettings?.webAllowed) throw new ForbiddenException('设备所有者尚未允许从 Web 配置 Chat')
    return device
  }

  @Get(':device/chat-settings')
  @Header('Cache-Control','no-store')
  async getChatSettings(@Req() req:WorkspaceRequest,@Param('workspace') workspace:string,@Param('device') id:string) {
    const device=await this.chatConfigDevice(req,workspace,id)
    return device.chatSettings!.groups
  }

  @Put(':device/chat-settings')
  async setChatSettings(@Req() req:WorkspaceRequest,@Param('workspace') workspace:string,
    @Param('device') id:string,@Body() body:unknown) {
    const {group,enabled}=object(body)
    if (!sessionId(group) || typeof enabled!=='boolean') throw new BadRequestException('请选择 DSH 工作区和启用状态')
    const device=await this.chatConfigDevice(req,workspace,id)
    if (!device.chatSettings!.groups.some(item=>item.id===group)) throw new NotFoundException('此 DSH 工作区未共享到当前空间')
    if (device.chatChange) throw new ConflictException('正在更新此设备，请稍后再试')
    const requestId=randomUUID()
    const saved=await new Promise<boolean|undefined>(resolve=>{
      function finish(ok?:boolean) {
        clearTimeout(timer)
        device.chatChange=undefined
        resolve(ok)
      }
      const timer=setTimeout(finish,8000)
      device.chatChange={id:requestId,finish}
      if (!tell(device,{type:'chat-configure',id:requestId,group,enabled})) finish()
    })
    const current=await this.chatConfigDevice(req,workspace,id)
    const groups=current.chatSettings!.groups
    if (!saved || current!==device || !groups.some(item=>item.id===group && item.enabled===enabled))
      throw new ConflictException('DSH 未确认更改，请刷新后重试')
    return groups
  }

  @Get('team-hosts')
  @Header('Cache-Control','no-store')
  async teamHosts(@Req() req:WorkspaceRequest,@Param('workspace') workspace:string) {
    if (!uuid.test(workspace??'')) throw new NotFoundException()
    const access=await chatAccess(req,workspace)
    const hosts=await onlineDevices(access,workspace)
    return hosts.filter(d=>d.userId===access.userId && d.teamSettings).map(d=>({...deviceInfo(d),...d.teamSettings}))
  }

  @Put(':device/team-execution')
  async setTeamExecution(@Req() req:WorkspaceRequest,@Param('workspace') workspace:string,
    @Param('device') id:string,@Body() body:unknown) {
    if (!uuid.test(workspace??'')) throw new NotFoundException()
    const enabled=object(body).enabled
    if (typeof enabled!=='boolean') throw new BadRequestException('请选择 Team 执行状态')
    const {device,userId}=await getDevice(req,workspace,id)
    if (device.userId!==userId || !device.teamSettings?.webAllowed) throw new ForbiddenException('请先在自己的 DSH 插件中允许从 Web 配置')
    if (device.teamChange) throw new ConflictException('正在更新此设备，请稍后再试')
    const requestId=randomUUID()
    const saved=await new Promise<TeamSettings|undefined>(resolve=>{
      function finish(settings?:TeamSettings) {
        clearTimeout(timer)
        device.teamChange=undefined
        resolve(settings)
      }
      const timer=setTimeout(finish,8000)
      device.teamChange={id:requestId,finish}
      if (!tell(device,{type:'team-configure',id:requestId,enabled})) finish()
    })
    if (!saved || saved.enabled!==enabled) throw new ConflictException('DSH 未确认更改，请刷新设备状态')
    return saved
  }

  @Get('devices')
  @Header('Cache-Control','no-store')
  async discover(@Req() req: WorkspaceRequest, @Param('workspace') workspace?: string) {
    const access = await chatAccess(req,workspace)
    const online = await onlineDevices(access,workspace)
    const result = new Map<string,ReturnType<typeof deviceInfo> & {email:string;own:boolean;plugin:'dsh';scopes:{id:string;name:string}[];groups:LocalGroup[];supportsGroups:boolean}>()
    for (const device of online) {
      if (device.teamSettings && !device.groups?.length && !device.sessions.size && !device.canCreate) continue
      const name = device.workspace===defaultScope ? '默认（无工作空间）' : access.spaces.get(device.workspace)
      if (name===undefined || devices.get(deviceKey(device.workspace,device.routeId))!==device ||
        device.ws.readyState!==WebSocket.OPEN) continue
      const item = result.get(device.routeId) ?? {...deviceInfo(device),email:device.email,own:device.userId===access.userId,
        plugin:'dsh',scopes:[],groups:[],supportsGroups:false}
      item.scopes.push({id:device.workspace,name})
      if (device.groups) {
        item.supportsGroups=true
        for (const group of visibleGroups(device,access.userId)) {
          if (!item.groups.some(existing=>existing.id===group.id)) item.groups.push(group)
        }
      }
      result.set(device.routeId,item)
    }
    return [...result.values()]
  }

  @Get('devices/:device/catalogue')
  @Header('Cache-Control','no-store')
  async catalogue(@Req() req:WorkspaceRequest,@Param('workspace') workspace:string|undefined,
    @Param('device') id:string,@Query('group') group?:string) {
    if (!sessionId(group)) throw new BadRequestException('无效的 DSH 工作区')
    const access = await chatAccess(req,workspace)
    const online = await onlineDevices(access,workspace,id)
    const sources = online
      .filter(device=>visibleGroups(device,access.userId).some(item=>item.id===group))
      .sort((a,b)=>Number(b.workspace===defaultScope)-Number(a.workspace===defaultScope) || a.workspace.localeCompare(b.workspace))
    const sessions = new Map<string,ReturnType<typeof sessionView> & {scope:string}>()
    for (const source of sources) {
      for (const session of source.sessions.values()) {
        if (session.groups.includes(group) && !sessions.has(session.id)) {
          sessions.set(session.id,{...sessionView(source,access,session),scope:source.workspace})
        }
      }
    }
    return { available:sources.length>0,syncedAt:sources.length ? Math.max(...sources.map(source=>source.catalogueAt??0)) : undefined,unavailableReason:sources.length ? undefined : online.length ? 'unauthorized' : 'offline',createScope:sources.find(source=>canCreateIn(source,group,access.userId))?.workspace,
      sessions:[...sessions.values()].sort((left,right)=>right.updatedAt-left.updatedAt) }
  }

  @Get('file-relay-settings')
  @Header('Cache-Control','no-store')
  async fileRelay(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope) {
    await chatAccess(req, workspace)
    const { enabled, maxFiles, maxTotalKiB } = await readFileRelaySettings()
    return { enabled, maxFiles, maxTotalKiB }
  }

  @Get()
  async list(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope, @Query('device') id?: string) {
    const access = await chatAccess(req, workspace)
    const online = await onlineDevices(access,workspace,id)
    return online.map(device=>({...deviceInfo(device),files:device.files,canCreate:device.userId===access.userId && device.canCreate,
      sessions:[...device.sessions.values()].filter(session=>canSeeSession(device,access.userId,session))
        .sort((left,right)=>right.updatedAt-left.updatedAt).map(session=>sessionView(device,access,session))}))
  }

  @Post(':device/sessions')
  async create(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Body() body?: { id?: unknown; group?: unknown }) {
    if (typeof body?.id !== 'string' || !uuid.test(body.id)) throw new BadRequestException('无效的新建请求')
    const {device,userId,access} = await getDevice(req, workspace, id)
    const group=body.group
    if ((group===undefined && device.userId!==userId) ||
      (group!==undefined && (!sessionId(group) || !visibleGroups(device,userId).some(item=>item.id===group)))) {
      throw new ForbiddenException('DSH 工作区授权已失效')
    }
    if (!canCreateIn(device,group,userId)) throw new ForbiddenException('此 DSH 工作区未授权你新建会话')
    const requestId = body.id.toLowerCase()
    const existing = device.sessions.get(createdSessionId(workspace,requestId))
    if (existing) {
      if (group!==undefined && !existing.groups.includes(group)) throw new ConflictException('新建请求已用于其他 DSH 工作区')
      return sessionView(device,access,existing)
    }
    if (device.creation) throw new ConflictException('该客户端正在创建会话，请稍后重试')
    const result = await new Promise<SharedSession | false | undefined>(resolve => {
      const timer = setTimeout(() => finish(), 12000)
      function finish(result?: SharedSession | false) {
        clearTimeout(timer)
        device.creation = undefined
        resolve(result)
      }
      device.creation = { id: requestId, finish }
      if (!tell(device, { type: 'create', id: requestId, group })) finish()
    })
    if (result===false) throw new ConflictException('客户端未能创建会话，请检查授权和会话数量')
    if (!result) throw new HttpException('暂未确认创建结果，可以安全重试', HttpStatus.GATEWAY_TIMEOUT)
    if ((await getDevice(req,workspace,id,result.id)).device!==device ||
      !canCreateIn(device,group,userId) || (group && !visibleGroups(device,userId).some(item=>item.id===group))) {
      throw new ForbiddenException('新建或会话授权已撤销')
    }
    if (group!==undefined && !result.groups.includes(group)) throw new ConflictException('新会话未加入所选 DSH 工作区')
    return sessionView(device,access,result)
  }

  private async modelRequest(req:WorkspaceRequest,workspace:string,id:string,session:string,
    update?:{question:{id:string;answers:unknown[]}}|{image:{seq:number;index:number;maxBytes:number}}|{rename:string}|{archive:true}|
      {teamwork:boolean}|{selection:ModelSelection}|{permission:{preset:string;confirmed:boolean}}) {
    const {device,userId,access}=await getDevice(req,workspace,id,session)
    const configurable=canConfigureChat(device,access)
    const readingImage=update && 'image' in update
    const renaming=update && 'rename' in update
    const archiving=update && 'archive' in update
    if (update && !readingImage && !canOperateSession(device,userId,device.sessions.get(session)))
      throw new ForbiddenException('此 DSH 工作区只读')
    if (renaming && !device.renameChat) throw new ConflictException('请更新 DSH 插件后重命名会话')
    if (renaming && !canRenameChat(device,access)) throw new ForbiddenException('重命名工作空间会话需要管理员或维护权限')
    if (archiving && userId!==device.userId) throw new ForbiddenException('仅设备所有者可以归档 DSH 会话')
    if (archiving && !device.archiveChat) throw new ConflictException('请更新 DSH 插件后归档')
    if (readingImage && !device.chatImages) throw new ConflictException('请更新 DSH 插件后预览图片')
    if (update && !readingImage && !('question' in update) && !configurable)
      throw new ForbiddenException('配置共享 Chat 需要工作空间维护权限')
    const permissionUpdate = update && 'permission' in update ? update.permission : undefined
    if (update && 'question' in update && userId!==device.userId &&
      !Array.from(device.watches.values()).some(watch=>watch.session===session && watch.userId===userId &&
        watch.answerableQuestion===update.question.id)) {
      throw new ForbiddenException('仅可回答当前会话中已向你展示的问题')
    }
    if (permissionUpdate && !canChangePermissions(device,userId,device.sessions.get(session))) {
      throw new ForbiddenException('此 DSH 工作区未授权成员切换权限')
    }
    const change = permissionUpdate
      ? {permission:{...permissionUpdate,member:device.userId!==userId}}
      : update
    if (!readingImage && !renaming && !archiving && !(update && 'question' in update) && !device.modelPicker) throw new ConflictException('请更新 DSH 的 VACP 插件，以在 Chat 中选择模型')
    if (device.modelQueries.size>=8) throw new HttpException('客户端正忙，请稍后重试',HttpStatus.TOO_MANY_REQUESTS)
    const requestId=randomUUID()
    const result=await new Promise<unknown>(resolve=>{
      const timer=setTimeout(()=>finish(),10000)
      function finish(value?:unknown) {
        clearTimeout(timer)
        device.modelQueries.delete(requestId)
        resolve(value)
      }
      device.modelQueries.set(requestId,{session,archive:archiving,finish})
      if (!tell(device,{type:update && 'question' in update?'question-request':'model-request',id:requestId,session,...change,owner:userId===device.userId})) finish()
    })
    if (archiving && object(result).archived===true) {
      device.sessions.delete(session)
      for (const watch of device.watches.values()) if (watch.session===session) watch.end()
      return {result,canChange:false}
    }
    const current=await getDevice(req,workspace,id,session)
    if (current.device!==device) throw new ConflictException('客户端已重新连接，请重试')
    if (update && !readingImage && !canOperateSession(device,current.userId,device.sessions.get(session)))
      throw new ForbiddenException('此 DSH 工作区只读')
    if (renaming && !canRenameChat(device,current.access)) throw new ForbiddenException('重命名权限已变更')
    if (result===undefined) throw new HttpException(renaming?'DSH 未确认新标题，请刷新会话列表':
      readingImage?'DSH 未返回图片，请稍后重试':
      update && 'question' in update?'DSH 未确认回答，请重连后查看问题状态':'DSH 未确认模型请求，请刷新后重试',HttpStatus.GATEWAY_TIMEOUT)
    return {result,canChange:configurable && canChangePermissions(device,userId,device.sessions.get(session))}
  }

  @Put(':device/:session/title')
  async renameSession(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Body() body:unknown) {
    const {title}=object(body)
    if (typeof title!=='string' || !title.trim() || title.trim().length>80 || /[\u0000-\u001f\u007f]/.test(title))
      throw new BadRequestException('请输入 1 至 80 个字符的会话名称')
    const {result}=await this.modelRequest(req,workspace,id,session,{rename:title.trim()})
    const saved=object(result).title
    if (typeof saved!=='string' || !saved.trim() || saved.length>160)
      throw new ConflictException('DSH 未保存会话名称，请检查原会话状态')
    return {title:saved}
  }

  @Put(':device/:session/archive')
  async archiveSession(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Body() body:{confirmed?:unknown}) {
    if (body?.confirmed!==true) throw new BadRequestException('请先确认归档')
    const {result}=await this.modelRequest(req,workspace,id,session,{archive:true})
    if (object(result).archived!==true) throw new ConflictException('DSH 未确认归档，会话运行中时请稍后再试')
    return {archived:true}
  }

  @Get(':device/:session/images/:seq/:index/preview')
  @Header('Cache-Control','no-store')
  async previewImage(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Param('seq') seqText:string,@Param('index') indexText:string) {
    const seq=Number(seqText),index=Number(indexText)
    if (!/^\d+$/.test(seqText) || !/^\d+$/.test(indexText) || !Number.isSafeInteger(seq) || index>=12)
      throw new BadRequestException('图片编号无效')
    await getDevice(req,workspace,id,session)
    const settings=await readFileRelaySettings()
    if (!settings.enabled || settings.maxTotalKiB<1) throw new ForbiddenException('附件中转已停用')
    const release=reserveFileRelay(settings.maxConcurrent)
    if (!release) throw new HttpException('附件中转繁忙，请稍后重试',HttpStatus.TOO_MANY_REQUESTS)
    try {
      const maxBytes=Math.min(256,settings.maxTotalKiB)*1024
      const {result}=await this.modelRequest(req,workspace,id,session,{image:{seq,index,maxBytes}})
      if (typeof result!=='string' || result.length>Math.ceil(maxBytes/3)*4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(result))
        throw new NotFoundException('图片未同步或已超出中转上限')
      const content=Buffer.from(result,'base64')
      const type=content.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'image/png'
        : content.subarray(0,3).toString('hex')==='ffd8ff'?'image/jpeg'
        : /^GIF8[79]a$/.test(content.toString('ascii',0,6))?'image/gif'
        : content.toString('ascii',0,4)==='RIFF' && content.toString('ascii',8,12)==='WEBP'?'image/webp':null
      if (!type || content.length>maxBytes) throw new NotFoundException('无法预览该图片')
      return {type,data:result}
    } finally { release() }
  }

  @Put(':device/:session/question')
  async answerQuestion(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Body() body:unknown) {
    const {id:call,answers}=object(body)
    if (typeof call!=='string' || !uuid.test(call) || !Array.isArray(answers) || answers.length>32 ||
      JSON.stringify(answers).length>64000) throw new BadRequestException('回答格式无效')
    const {result}=await this.modelRequest(req,workspace,id,session,{question:{id:call,answers}})
    if (result!==true) throw new ConflictException('问题已结束或回答无效，请检查当前会话')
    return {accepted:true}
  }

  @Get(':device/:session/model')
  @Header('Cache-Control','no-store')
  async models(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string) {
    const {result,canChange}=await this.modelRequest(req,workspace,id,session)
    const value=readModelCatalogue(result)
    if (!value) throw new ConflictException('无法读取 DSH 模型列表，请在客户端检查可用模型')
    if (!canChange && value.permissions) value.permissions.options = []
    return value
  }

  @Put(':device/:session/teamwork')
  async teamwork(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Body() body:unknown) {
    const {enabled}=object(body)
    if (typeof enabled!=='boolean') throw new BadRequestException('协作状态无效')
    const {result}=await this.modelRequest(req,workspace,id,session,{teamwork:enabled})
    if (object(result).teamwork!==enabled) throw new ConflictException('DSH 未确认协作设置，请检查宿主与插件版本')
    return {enabled}
  }

  @Put(':device/:session/model')
  async selectModel(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Body() body:unknown) {
    const selection=readModel(body)
    if (!selection) throw new BadRequestException('请选择有效的 DSH 模型')
    const {result}=await this.modelRequest(req,workspace,id,session,{selection})
    const current=readModel(result)
    if (!current) throw new ConflictException('DSH 未能切换模型，请检查会话状态和模型是否可用')
    return current
  }

  @Put(':device/:session/permission')
  async selectPermission(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Body() body:unknown) {
    const {preset,confirmed}=object(body)
    if (!modelField(preset)) throw new BadRequestException('请选择有效的 DSH 权限模式')
    if (preset==='danger-full-access' && confirmed!==true) throw new BadRequestException('请确认启用完全权限')
    const {result}=await this.modelRequest(req,workspace,id,session,{permission:{preset,confirmed:confirmed===true}})
    const {current}=object(result)
    if (!modelField(current)) throw new ConflictException('DSH 未能切换权限，请检查会话状态与宿主配置')
    return {current}
  }

  @Get(':device/:session/stream')
  async stream(@Req() req: WorkspaceRequest, @Res() reply: { hijack(): void; raw: ServerResponse }, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Param('session') session: string) {
    const {device,userId} = await getDevice(req, workspace, id, session)
    if (device.watches.size >= 10) throw new ConflictException('此设备已打开太多对话窗口')
    const watch = randomUUID()
    reply.hijack()
    const response = reply.raw
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
    })
    const end = () => {
      clearInterval(timer)
      device.watches.delete(watch)
      tell(device, { type: 'unwatch', id: watch })
      response.end()
    }
    let checking=false
    const timer = setInterval(() => {
      if(checking)return
      checking=true
      void getDevice(req, workspace, id, session).then(() => {
        if (!response.writableEnded && !response.writableNeedDrain) response.write(': heartbeat\n\n')
      }).catch(end).finally(()=>{checking=false})
    }, 5000)
    response.on('close', () => { if (device.watches.has(watch)) end() })
    // Older hosts report an open ask_user_question in the trace but cannot relay its card.
    // Only the native question frame can authorize or carry an answer.
    const openQuestions=new Set<string>()
    let hasNativeCard=false, desktopHint=false
    function track(entry:TraceEntry) {
      if (entry.type==='turn/start' || entry.type==='turn/end') openQuestions.clear()
      if (entry.type==='tool/call' && entry.name==='ask_user_question' && entry.callId) openQuestions.add(entry.callId)
      if (entry.type==='tool/result' && entry.callId) openQuestions.delete(entry.callId)
    }
    device.watches.set(watch, { session, userId, writable:canOperateSession(device,userId,device.sessions.get(session)), end, emit(frame) {
      if (response.writableEnded) return
      if (response.writableLength>512*1024) return end()
      response.write('data: ' + JSON.stringify(frame) + '\n\n')
      const messages=frame.type==='snapshot' ? frame.messages : frame.type==='message' ? [frame.message] : []
      const ids=messages.flatMap(message=>message.wireId ? [message.wireId] : [])
      if (ids.length) {
        // Resolve server-issued receipts in a batch without blocking the conversation stream.
        void pool.query(`SELECT p.wire_id AS "wireId",COALESCE(u.nickname,u.email) AS name,p.user_id=$4 AS own
          FROM vacp_remote_prompts p JOIN vacp_users u ON u.id=p.user_id
          WHERE p.device_route=$1 AND p.native_session=$2 AND p.wire_id=ANY($3::uuid[])`,[id,session,ids,userId])
          .then(({rows})=>{
            if (rows.length && device.watches.has(watch) && !response.writableEnded)
              response.write('data: '+JSON.stringify({type:'authors',authors:rows})+'\n\n')
          }).catch(()=>{/* Keep the generic user label when attribution is unavailable. */})
      }
      if (frame.type==='question') {hasNativeCard=Boolean(frame.pending);desktopHint=false}
      if (frame.type==='owner-action' || frame.type==='desktop-action') {hasNativeCard=true;desktopHint=false}
      if (frame.type==='snapshot' || frame.type==='state') {openQuestions.clear();hasNativeCard=false;desktopHint=false}
      if (frame.type==='telemetry' && frame.trace) {openQuestions.clear();frame.trace.forEach(track)}
      if (frame.type==='trace') track(frame.entry)
      const hint=!hasNativeCard && openQuestions.size>0
      if (hint!==desktopHint) {
        response.write('data: '+JSON.stringify(hint?{type:'desktop-action'}:{type:'question',pending:null})+'\n\n')
        desktopHint=hint
      }
    } })
    if (!tell(device, { type: 'watch', id: watch, session, owner:userId===device.userId })) end()
    else response.flushHeaders()
  }

  @Post(':device/:session/messages')
  @HttpCode(200)
  async prompt(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Param('session') session: string, @Body() body?: { id?: unknown; text?: unknown; files?: unknown; mode?:unknown }) {
    const {device,userId} = await getDevice(req, workspace, id, session)
    if (!canOperateSession(device,userId,device.sessions.get(session))) throw new ForbiddenException('该会话仅供查看')
    if (typeof body?.id !== 'string' || !uuid.test(body.id) || typeof body.text !== 'string' ||
      body.text.length > 8000) throw new BadRequestException('请输入有效消息，正文最多 8000 字符')
    const hasFiles = body.files !== undefined && !(Array.isArray(body.files) && !body.files.length)
    const settings = hasFiles ? await readFileRelaySettings() : undefined
    const files = settings ? promptFiles(body.files, settings) : []
    if (!body.text.trim() && !files.length) throw new BadRequestException('请输入消息或添加文件')
    if (files.length && !device.files) throw new BadRequestException('该 DSH 插件版本暂不支持文件，请升级')
    if (body.mode!==undefined && body.mode!=='queue' && body.mode!=='steer') throw new BadRequestException('消息发送方式无效')
    const steering=body.mode==='steer'
    if (steering && !device.steer) throw new ConflictException('请更新 DSH 插件后使用运行中引导')
    const requestId = body.id
    const fingerprint = createHash('sha256').update(JSON.stringify(
      steering ? [id, session, body.text, files, 'steer'] : files.length ? [id, session, body.text, files] : [id, session, body.text],
    )).digest('hex')
    const keys = [workspace===defaultScope ? null : workspace, userId, requestId]
    const wireId = randomUUID()
    const inserted = await pool.query(`
      INSERT INTO vacp_remote_prompts(workspace_id,user_id,id,fingerprint,status,wire_id,device_route,native_session)
      VALUES($1,$2,$3,$4,'pending',$5,$6,$7) ON CONFLICT DO NOTHING
    `, [...keys, fingerprint,wireId,id,session])
    if (!inserted.rowCount) {
      const { rows: [previous] } = await pool.query<{ fingerprint: string; status: Delivery }>(`
        SELECT fingerprint,CASE WHEN status='pending' AND created_at<now()-interval '15 seconds'
          THEN 'unknown' ELSE status END AS status FROM vacp_remote_prompts WHERE workspace_id IS NOT DISTINCT FROM $1::uuid AND user_id=$2 AND id=$3
      `, keys)
      if (previous?.fingerprint !== fingerprint) throw new ConflictException('消息 ID 已用于其他内容')
      return { status: previous.status }
    }
    const releaseFiles=settings && reserveFileRelay(settings.maxConcurrent)
    if (settings && !releaseFiles) {
      await pool.query(`UPDATE vacp_remote_prompts SET status='rejected' WHERE workspace_id IS NOT DISTINCT FROM $1::uuid AND user_id=$2 AND id=$3`, keys)
      throw new HttpException('附件中转繁忙，请稍后重试', HttpStatus.TOO_MANY_REQUESTS)
    }
    let delivery: Delivery
    try {
      const current = await getDevice(req,workspace,id,session).catch(()=>undefined)
      delivery = current?.device!==device || !canOperateSession(device,current.userId,device.sessions.get(session))
        ? 'rejected' : await new Promise<Delivery>(resolve => {
        const timer = setTimeout(() => settle('unknown'), 8000)
        function settle(status: Delivery) {
          clearTimeout(timer)
          device.prompts.delete(wireId)
          resolve(status)
        }
        device.prompts.set(wireId, settle)
        if (!tell(device, { type: 'prompt', id:wireId, session, text: body.text,
          ...(steering ? {mode:'steer'} : {}), ...(files.length ? {files} : {}) })) settle('rejected')
      })
    } finally {
      releaseFiles?.()
    }
    await pool.query('UPDATE vacp_remote_prompts SET status=$4 WHERE workspace_id IS NOT DISTINCT FROM $1::uuid AND user_id=$2 AND id=$3',
      [...keys, delivery])
    return { status: delivery }
  }
}
