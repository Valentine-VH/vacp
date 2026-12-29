import { BadRequestException, ConflictException, Controller, Body, ForbiddenException, Get, Header, HttpCode,
  HttpException, HttpStatus, NotFoundException, Param, Post, Put, Query, Req, Res } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import { StreamableFile } from '@nestjs/common'
import { Readable } from 'node:stream'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { readInstance, rememberInstance } from './agent-plugin-sessions.js'
import { chatProvider, type ChatCapabilities } from './chat-providers.js'
import { chatCapabilities, connector, readAgentHello } from './agent-connector.js'
import {devices,deviceKey} from './agent-presence.js'
import { catalogueScopeOrder, readCatalogues } from './dsh-catalogue.js'
import { inTransaction, pool } from './database.js'
import {resolveFiles,stagePart,type UploadScope} from './upload-parts.js'
import { digest } from './crypto.js'
import { previewAttachment, downloadAttachment } from './file-preview.js'
import { isMobileRequest, mobileSessionHash } from './mobile-access.js'
import { actor, browserSessionHash, uuid } from './identity.js'
import type { WorkspaceRequest } from './workspace-access.js'
import { readFileRelaySettings, reserveFileRelay, validFilename } from './file-relay-settings.js'
import { bindTeamDevice,disableTeamDevice,claimTeamDshTask,delegateTeamDshTask,finishTeamDshTask,missingTeamImages,restoreTeamImages,updateTeamDshDraft,type TeamProcess } from './team-dsh.js'
import { defaultScope, memberAccess, canCreateIn, canOperateSession, canSeeSession, canChangePermissions, canConfigureChat, canRenameChat, sessionView,
  visibleGroups, traceTypes, statFields,
  type Scope, type SharedSession, type LocalGroup, type ChatSettings, type Delivery, type TeamSettings, type FileCard, type Message,
  type ModelSelection, type Choice, type PermissionSettings, type ModelCatalogue, type TraceEntry, type SessionStats, type Frame, type Watch,
  type TokenUsage } from './dsh-session-access.js'

export type { Device, ChatAccess } from './dsh-session-access.js'
import type { Device, ChatAccess, ChatPlugin, QueuedItem, Subagent } from './dsh-session-access.js'

const sessionId = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9_-]{1,160}$/i.test(id)
const wireLimit = 512 * 1024
// A reconnect can deliver a history snapshot immediately followed by draft deltas.
const streamBacklog = 2 * wireLimit
const createdSessionId = (device: Device, id: string) => connector(device.plugin).sessionId(device,id)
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
  const {seq,time,type,turn,step,name,result,callId,compactionId,detail}=object(value)
  const kind=traceTypes.find(entry=>entry===type)
  if (!kind || typeof seq!=='number' || !Number.isSafeInteger(seq) || seq<0 ||
    typeof time!=='number' || !Number.isSafeInteger(time) || time<0 || time>8.64e15) return
  // command/run 必须携带命令名；command/done 必须携带 completed/error 结果，否则整条丢弃。
  const nameOk=typeof name==='string' && /^[\w./:-]{1,100}$/.test(name)
  if (kind==='command/run' && !nameOk) return
  if (kind==='command/done' && result!=='completed' && result!=='error') return
  return {seq,time,type:kind,
    ...(typeof turn==='number' && Number.isSafeInteger(turn) && turn>=0?{turn}:{}),
    ...(typeof step==='number' && Number.isSafeInteger(step) && step>=0?{step}:{}),
    ...(nameOk && (kind==='request/header' || kind==='tool/call' || kind==='command/run' || kind==='command/done')?{name}:{}),
    ...(typeof callId==='string' && /^[\w./:-]{1,100}$/.test(callId) && (kind==='tool/call' || kind==='tool/result')?{callId}:{}),
    ...(typeof compactionId==='string' && /^[\w./:-]{1,100}$/.test(compactionId) &&
      (kind==='compaction/start' || kind==='compaction/end')?{compactionId}:{}),
    ...(typeof result==='string' && ['completed','error','canceled','cancelled','aborted'].includes(result)?{result}:{}),
    ...(typeof detail==='string' && detail.length<=200?{detail}:{}),
  }
}

function readModelCatalogue(value:unknown):ModelCatalogue|undefined {
  const {current,fallback,groups,permissions,teamwork,modelIssue}=object(value)
  if (!Array.isArray(groups)) return
  const permission=object(permissions)
  return { ...(typeof teamwork==='boolean'?{teamwork}:{}),current:readModel(current)??null,fallback:readModel(fallback)??null,
    ...(modelIssue==='gateway-empty' || modelIssue==='gateway-unavailable' || modelIssue==='catalogue-unavailable' ? {modelIssue} : {}),
    ...(modelField(permission.current)?{permissions:{current:permission.current,options:readChoices(permission.options)}}:{}),
    groups:groups.flatMap(value=>{
      const {id,name,models}=object(value)
      if (!modelField(id) || !modelField(name) || !Array.isArray(models)) return []
      return [{id,name,models:models.flatMap(value=>{
        const {id,name,reasoning,supportsImage}=object(value)
        if (!modelField(id) || !modelField(name)) return []
        const {efforts:raw,defaultEffort}=object(reasoning)
        const efforts=readChoices(raw)
        return [{id,name,...(typeof supportsImage==='boolean'?{supportsImage}:{}),...(efforts.length?{reasoning:{efforts,
          ...(efforts.some(effort=>effort.id===defaultEffort)?{defaultEffort:defaultEffort as string}:{})}}:{})}]
      })}]
    }) }
}

// v2 用量白名单：仅保留安全非负整数，其余字段静默丢弃。
const usageFields=['inputTokens','outputTokens','reasoningTokens','cacheReadTokens','cacheWriteTokens'] as const
function readUsage(value:unknown):TokenUsage|undefined {
  const raw=object(value)
  const usage:TokenUsage={}
  for (const key of usageFields) {
    const count=raw[key]
    if (typeof count==='number' && Number.isSafeInteger(count) && count>=0) usage[key]=count
  }
  return Object.keys(usage).length ? usage : undefined
}

function readMessage(value: unknown): Message | undefined {
  const {seq, role, text, files: rawFiles, wireId, turn, tools, thinking, outputLimited,
    reasoning, toolCalls: rawToolCalls, usage: rawUsage, cacheTag} = object(value)
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0 ||
    (role !== 'user' && role !== 'assistant') || typeof text !== 'string' || text.length > 384*1024) return
  const files = Array.isArray(rawFiles) ? rawFiles.slice(0, 12).flatMap(item => {
    const { name, bytes, image, file } = object(item)
    return validFilename(name) && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0
      ? [{ name, bytes, ...(typeof image==='number' && Number.isInteger(image) && image>=0 && image<12 ? {image} : {}),
        ...(role==='assistant' && typeof file==='number' && Number.isInteger(file) && file>=0 && file<12 ? {file} : {}) }] : []
  }) : []
  // v2 扩展仅对 assistant 消息生效；非法子项静默丢弃，不丢整帧。
  const toolCalls = role==='assistant' && Array.isArray(rawToolCalls) ? rawToolCalls.slice(0,16).flatMap(item => {
    const { name, detail } = object(item)
    if (typeof name!=='string' || !name.length || name.length>100) return []
    return [{ name, ...(typeof detail==='string' && detail.length<=200 ? {detail} : {}) }]
  }) : []
  const usage = role==='assistant' ? readUsage(rawUsage) : undefined
  return {seq, role, text, ...(files.length ? { files } : {}),
    ...(typeof turn==='number' && Number.isSafeInteger(turn) && turn>=0 ? {turn} : {}),
    ...(tools===true ? {tools} : {}), ...(thinking===true ? {thinking} : {}),
    ...(role==='assistant' && outputLimited===true ? {outputLimited} : {}),
    ...(role==='user' && typeof wireId==='string' && uuid.test(wireId) ? {wireId} : {}),
    ...(role==='assistant' && typeof reasoning==='string' && reasoning.length<=16000 ? {reasoning} : {}),
    ...(toolCalls.length ? {toolCalls} : {}),
    ...(usage ? {usage} : {}), ...(typeof cacheTag==='string' && /^[a-f0-9]{24}$/.test(cacheTag) ? {cacheTag} : {})}
}


const childId=(id:unknown):id is string=>sessionId(id) && !id.toLowerCase().startsWith('session-vacp-team-')
function checkBranch(device:Device,session:string,branch?:string) {
  if (branch===undefined) return
  if (!device.subagents) throw new ConflictException('请更新 DSH 插件后查看子会话')
  const ids=branch.split('.')
  if (branch.length>960 || ids.length>8 || !ids.every(childId) || new Set([session,...ids]).size!==ids.length+1)
    throw new BadRequestException('子会话路径无效')
}

function readSubagent(value:unknown):Subagent|undefined {
  const {id,mode,label,name,status,tokens,duration,runs}=object(value)
  if (!childId(id) || !(mode==='one-shot' || mode==='continuable' || mode==='external' || mode==='unknown') ||
      !(status==='running' || status==='completed' || status==='stopped' || status==='inactive' ||
        status==='external' || status==='unavailable')) return
  const count=(n:unknown)=>typeof n==='number' && Number.isSafeInteger(n) && n>=0 ? n : undefined
  const intervals=mode!=='external' && status!=='external' && status!=='unavailable' && Array.isArray(runs)
    ? runs.slice(-16).flatMap(value=>{
      const item=object(value),start=count(item.start),end=count(item.end)
      if (start===undefined || end===undefined || end<start || end>8640000000000000 ||
          (item.live===true && status!=='running')) return []
      return [{start,end,turn:count(item.turn),...(item.live===true?{live:true}:{})}]
    }) : undefined
  return {id,mode,status:mode==='external'?'external':status,label:modelField(label)?label:undefined,runs:intervals,
    name:modelField(name)?name:undefined,tokens:count(tokens),duration:count(duration)}
}

// VAH supports just one owner-only decision. Reject incomplete or oversized
// descriptions instead of truncating the tool arguments the user must review.
const approvalChoices=['允许一次','拒绝']
type QuestionFrame=Extract<Frame,{type:'question'}>
function readApproval(value:unknown):QuestionFrame|undefined {
  if (value===null) return {type:'question',pending:null}
  const pending=object(value),{id,items}=pending
  if (Object.keys(pending).length!==4 || typeof id!=='string' || !uuid.test(id) ||
      pending.kind!=='approval' || pending.ownerOnly!==true || !Array.isArray(items) || items.length!==1) return
  const item=object(items[0]),{question,detail,options}=item
  if (Object.keys(item).length!==5 || item.id!=='decision' || item.fixed!==true ||
      typeof question!=='string' || !question.trim() || question.length>512 ||
      typeof detail!=='string' || !detail.trim() || detail.length>4096 ||
      !Array.isArray(options) || options.length!==2 ||
      !options.every((option,i)=>Object.keys(object(option)).length===1 && object(option).label===approvalChoices[i])) return
  return {type:'question',pending:{id,kind:'approval',ownerOnly:true,items}}
}

function approvalAnswer(answers:unknown[]) {
  const answer=object(answers[0]),{selected}=answer
  return answers.length===1 && Object.keys(answer).length===3 && answer.id==='decision' && answer.custom==='' &&
    Array.isArray(selected) && selected.length===1 && approvalChoices.includes(selected[0])
}

function showApproval(watch:Watch,frame:QuestionFrame) {
  // A late subscriber should only see the current decision, never a resolved tool's arguments.
  const old=watch.replay.findIndex(row=>row.type==='question')
  if (old!==-1) watch.bytes-=Buffer.byteLength(JSON.stringify(watch.replay.splice(old,1)[0]))
  watch.answerableQuestion=frame.pending?.id
  watch.emit(frame)
}

function readFrame(value: unknown, plugin?:ChatPlugin): Frame | undefined {
  const frame = object(value)
  if (frame.type==='subagent-unavailable') return {type:frame.type}
  if (frame.type==='subagents' && Array.isArray(frame.items) && frame.items.length<=128) {
    const items=frame.items.map(readSubagent).filter(row=>row!==undefined)
    const total=typeof frame.total==='number' && Number.isSafeInteger(frame.total) && frame.total>items.length ? frame.total : undefined
    const measuredAt=typeof frame.measuredAt==='number' && Number.isSafeInteger(frame.measuredAt) &&
      frame.measuredAt>=0 && frame.measuredAt<8640000000000000 ? frame.measuredAt : undefined
    return {type:frame.type,items,current:readSubagent(frame.current),total,measuredAt}
  }
  if (frame.type==='owner-action' || frame.type==='desktop-action') return {type:frame.type}
  if (frame.type === 'snapshot' && Array.isArray(frame.messages) && frame.messages.length <= 48 &&
    typeof frame.draft === 'string' && frame.draft.length <= 48000) {
    const retained=Array.isArray(frame.retained)?frame.retained.slice(0,48-frame.messages.length).flatMap(value=>{
      const {seq,cacheTag}=object(value)
      return typeof seq==='number' && Number.isSafeInteger(seq) && seq>=0 && typeof cacheTag==='string' && /^[a-f0-9]{24}$/.test(cacheTag)?[{seq,cacheTag}]:[]
    }):[]
    return { type: 'snapshot', messages: frame.messages.map(readMessage).filter(message => message !== undefined),
      ...(typeof frame.before==='number' && Number.isSafeInteger(frame.before) && frame.before>=0 ? {before:frame.before} : {}),
      ...(retained.length?{retained}:{}),
      draft: frame.draft, ...(frame.running === true ? { running: true } : {}),
      ...(frame.thinking===true ? {thinking:true} : {}),
      ...(typeof frame.result==='string' && frame.result.length<=40 ? {result:frame.result} : {}) }
  }
  if (frame.type==='question') {
    if (plugin==='va-harness') return readApproval(frame.pending)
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
    // v2：推理增量与文本增量同样的追加语义，与 text 分支并列。
    if (typeof frame.reasoning === 'string' && frame.reasoning.length <= 48000) return { type: 'draft', reasoning: frame.reasoning }
    if (typeof frame.text === 'string' && frame.text.length <= 48000) return { type: 'draft', text: frame.text }
  }
  if (frame.type === 'state' && typeof frame.result === 'string' && frame.result.length <= 40) {
    return { type: 'state', result: frame.result }
  }
  if (frame.type === 'queue' && Array.isArray(frame.items) && frame.items.length <= 32) {
    const items = frame.items.flatMap(value => {
      const { id, text, placement } = object(value)
      if (typeof id !== 'string' || id.length > 200 || typeof text !== 'string' || text.length > 32000 ||
        (placement !== 'queued' && placement !== 'steering' && placement !== 'context')) return []
      return [{ id, text, placement: placement as QueuedItem['placement'] }]
    })
    return { type: 'queue', items }
  }
  // v2 命令目录：命令目录不含敏感数据，经 watch.emit 直接转发（watch 已通过 canSeeSession 门控）。
  if (frame.type === 'commands' && Array.isArray(frame.items) && frame.items.length <= 100) {
    const items = frame.items.flatMap(value => {
      const { name, description, hint } = object(value)
      if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{1,63}$/.test(name) ||
        typeof description !== 'string' || description.length > 300) return []
      return [{ name, description, ...(typeof hint==='string' && hint.length<=120 ? {hint} : {}) }]
    })
    return { type: 'commands', items }
  }
}

// 合并并发查询。下一次读取重新校验撤销状态和设备别名。
const pendingScopes=new Map<string,Promise<Scope|undefined>>()
function scope(workspace:string,account:Pick<Scope,'id'|'plugin'>,instanceId?:string) {
  const key=workspace+'/'+account.id+'/'+(instanceId??'')
  const existing=pendingScopes.get(key)
  if(existing)return existing
  const result=readScope(workspace,account,instanceId).finally(()=>pendingScopes.delete(key))
  pendingScopes.set(key,result)
  return result
}
async function readScope(workspace: string, account: {tokenHash:string;plugin:ChatPlugin} | Pick<Scope,'id'|'plugin'>, instanceId?:string) {
  const { rows: [result] } = await pool.query<Scope>(`
    SELECT a.id,a.plugin,a.user_id AS "userId",a.device AS name,u.email,u.nickname,i.service_alias AS "serviceAlias",
      COALESCE(i.created_at,a.created_at) AS "joinedAt"
    FROM vacp_plugin_accounts a LEFT JOIN vacp_plugin_account_instances i ON i.account_id=a.id AND i.id=$3::uuid
    JOIN vacp_users u ON u.id=a.user_id
    WHERE a.${'id' in account ? 'id' : 'token_hash'}=$2 AND a.plugin=$4
      AND a.expires_at>now() AND a.closed_at IS NULL AND i.closed_at IS NULL
      AND ($3::uuid IS NOT NULL OR NOT EXISTS(SELECT 1 FROM vacp_plugin_account_instances x WHERE x.account_id=a.id AND x.closed_at IS NOT NULL))
      AND ($1::uuid IS NULL OR (
        NOT EXISTS (SELECT 1 FROM vacp_agent_workspace_devices d WHERE d.workspace_id=$1 AND d.account_id=a.id
          AND ($3::uuid IS NULL OR d.instance_id IN (a.id,$3::uuid)) AND d.closed_at IS NOT NULL) AND
        EXISTS (SELECT 1 FROM vacp_members m WHERE m.user_id=a.user_id AND m.workspace_id=$1 AND m.role<>'viewer')
        AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations r WHERE r.account_id=a.id AND r.workspace_id=$1)
      ))
  `, [workspace===defaultScope ? null : workspace, 'id' in account ? account.id : account.tokenHash,instanceId??null,account.plugin??'dsh'])
  return result
}

function tell(device: Device, msg: object) {
  if (device.ws.readyState !== WebSocket.OPEN || device.ws.bufferedAmount > wireLimit) return false
  device.ws.send(JSON.stringify(msg))
  return true
}

// Keep each inner WebSocket message below the connector's wire limit as well
// as bounding the outer TLS carrier. Only the final command starts a turn.
export async function sendWithFiles(device:Device, message:{files?:{name:string;data:string}[];[key:string]:unknown},valid:()=>boolean) {
  const files=message.files??[]
  if (!files.length || !device.largeFiles || files.reduce((n,f)=>n+f.data.length,0)<=128*1024)
    return tell(device,message)
  const transfer=randomUUID()
  const step=192*1024
  let sequence=0
  try {
    for(const [index,file] of files.entries()) {
      for(let start=0;start<file.data.length;start+=step) {
        if (!valid() || device.ws.readyState!==WebSocket.OPEN) return false
        const part={type:'upload-part',transfer,sequence:sequence++,index,data:file.data.slice(start,start+step)}
        await new Promise<void>((resolve,reject)=>device.ws.send(JSON.stringify(part),e=>e?reject(e):resolve()))
      }
    }
    return valid() && tell(device,{...message,transfer,sequence,files:files.map(f=>({name:f.name,length:f.data.length}))})
  } catch {return false}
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
  const adapter=connector(device.plugin)
  const provider=chatProvider(device.plugin)
  if (!adapter.accepts(msg.type)) return
  if (msg.type === 'catalog' && Array.isArray(msg.sessions) && msg.sessions.length <= 200) {
    const groups = Array.isArray(msg.groups) ? msg.groups.slice(0,1000).flatMap(value=>{
      const {id,name,canCreate,workspaceShared,memberAccess:mode,membersCanChangePermissions}=object(value)
      return sessionId(id) && typeof name==='string' && name.trim() ?
        [{id,name:name.slice(0,160),...(typeof canCreate==='boolean' ? {canCreate} : {}),
          ...(provider.ownerOnly ? {} : mode==='read' ? {memberAccess:'read' as const} : mode==='operate' || (mode===undefined && workspaceShared===true)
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
        const question=item.question===true && (device.plugin!=='va-harness' ||
          (device.approvals && item.questionAccess==='owner' && item.readOnly!==true))
        sessions.set(item.id, { id: item.id, title: item.title.slice(0, 160),
          ...(adapter.sessionReadOnly && item.readOnly===true ? {readOnly:true} : {}),
          ...(item.blank===true && !item.running && !question && !item.preview && !item.outcome ? {blank:true} : {}),
          ...(typeof item.preview==='string' && Number.isSafeInteger(item.lastSeq) && item.lastSeq>=0 ? {
            preview:Array.from(item.preview.slice(0,240)).slice(0,120).join(''),lastSeq:item.lastSeq,
            replySeqs:Array.isArray(item.replySeqs) ? item.replySeqs.slice(-8).filter((seq:unknown)=>Number.isSafeInteger(seq) && Number(seq)>=0 && Number(seq)<=item.lastSeq) : [],
          } : {}),
          updatedAt: Number.isSafeInteger(item.updatedAt) ? item.updatedAt : 0,
          ...(item.outcome==='completed' || item.outcome==='stopped' || item.outcome==='error' ? {outcome:item.outcome} : {}),
          ...(item.running===true ? {running:true} : {}),
          ...(question ? {question:true} : {}),
          ...(question && ['owner','operate','desktop'].includes(item.questionAccess) ? {questionAccess:item.questionAccess} : {}),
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
    // A connector may allow continuation even when new sessions are disabled.
    // Compute once per complete catalogue, not on every directory refresh.
    if (adapter.sessionReadOnly) {
      device.canContinue=false
      for (const session of sessions.values()) {
        if (canOperateSession(device,device.userId,session)) {
          device.canContinue=true
          break
        }
      }
    }
    device.canCreate = msg.canCreate === true
    device.ready = true
    const chat=object(msg.chatSettings)
    device.chatSettings=provider.remoteConfiguration && device.workspace!==defaultScope && typeof chat.webAllowed==='boolean' && Array.isArray(chat.groups)
      ? {webAllowed:chat.webAllowed,groups:chat.groups.slice(0,1000).flatMap(value=>{
        const {id,name,enabled,memberAccess,membersCanChangePermissions,canCreate}=object(value)
        const controls=(memberAccess==='off'||memberAccess==='read'||memberAccess==='operate') &&
          typeof membersCanChangePermissions==='boolean' && typeof canCreate==='boolean'
          ? {memberAccess:memberAccess as 'off'|'read'|'operate',membersCanChangePermissions:memberAccess==='operate' && membersCanChangePermissions,canCreate} : {}
        return sessionId(id) && typeof name==='string' && name.trim() && typeof enabled==='boolean'
          ? [{id,name:name.slice(0,160),enabled,...controls}] : []
      })} : undefined
    const settings=object(msg.teamSettings)
    if (adapter.team && device.instanceId && device.workspace!==defaultScope && typeof settings.enabled==='boolean' && typeof settings.webAllowed==='boolean') {
      void applyTeamSettings(device,{enabled:settings.enabled,webAllowed:settings.webAllowed})
    }
    for (const watch of device.watches.values()) {
      const session=sessions.get(watch.session)
      if (!canSeeSession(device,watch.userId,session) || watch.writable!==canOperateSession(device,watch.userId,session)) watch.end()
      else if (device.approvals && !session?.question && watch.answerableQuestion)
        showApproval(watch,{type:'question',pending:null})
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
  if (msg.type==='status-response') {
    device.statusQueries.get(msg.id)?.(msg.checked===true)
    return
  }
  if (msg.type==='model-response') {
    const pending=device.modelQueries.get(msg.id)
    if (!pending || (!pending.archive && !device.sessions.has(pending.session))) return
    if (device.plugin==='va-harness') {
      if (!device.approvals || !pending.approval) return
      if (typeof msg.result!=='boolean') return pending.finish()
      if (msg.result) for (const watch of device.watches.values()) {
        if (watch.session===pending.session && watch.answerableQuestion===pending.approval)
          showApproval(watch,{type:'question',pending:null})
      }
    }
    pending.finish(msg.result)
    return
  }
  if (msg.type==='history-response') {
    const pending=device.historyQueries.get(msg.id)
    if (pending && pending.branch===msg.branch && (!pending.branch || msg.session===pending.session) &&
        device.sessions.has(pending.session)) pending.finish(msg)
    return
  }
  if (msg.type==='command-response') {
    const pending=device.commandQueries.get(msg.id)
    if (pending && device.sessions.has(pending.session)) pending.finish(msg.result)
    return
  }
  if (msg.type==='fork-response') {
    const pending=device.forkQueries.get(msg.id)
    if (pending && device.sessions.has(pending.session)) pending.finish(msg)
    return
  }
  if (msg.type==='team-files-received' && device.teamNode) {
    device.teamFiles.get(msg.id)?.(msg.lease)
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
    const created = device.sessions.get(createdSessionId(device, msg.id))
    device.creation.finish(msg.status === 'created' ? created : false)
    return
  }
  if (msg.type==='team-result' && uuid.test(msg.id)) {
    // On reconnect, saved results can arrive before the catalogue has finished binding the node.
    if (!device.teamNode && device.teamSync && device.teamSettings?.enabled) {
      void device.teamSync.then(()=>{
        if (device.teamNode && device.ws.readyState===WebSocket.OPEN) receive(device,msg)
      }).catch(()=>device.ws.terminate())
      return
    }
    if (!device.teamNode || device.teamSettings?.enabled===false) return
    device.teamFiles.get(msg.id)?.(msg.lease)
    const lease=typeof msg.lease==='string' && uuid.test(msg.lease)?msg.lease:null
    const ack=()=>{ if (lease) tell(device,{type:'team-result-ack',id:msg.id,lease}) }
    if (msg.status==='delegate' && lease) {
      void delegateTeamDshTask(device.teamNode,msg.id,lease,msg.assignments).then(ack).catch(()=>device.ws.terminate())
      return
    }
    const text=typeof msg.text==='string' ? msg.text.slice(0,8000) : ''
    const partial=msg.incomplete===true && msg.status==='completed'
    const error=msg.reason==='turn-timeout'
      ? 'DSH 达到执行时限，请核实设备上的执行结果后再派发。'
      : partial ? (msg.reason==='wait-agent-timeout'
      ? '等待子 Agent 超时，已保留阶段性结果。请先核实子任务状态。'
      : '本轮未完成，已保留阶段性结果。请先核实执行状态。')
      : msg.status==='completed' && text ? null : msg.reason==='model'
      ? 'DSH 无法使用已配置的网关模型，请检查模型同步、可用状态和会话。'
      : msg.reason==='model-auth' ? '模型鉴权失败，请检查 Team 会话所用提供方的凭据。'
      : msg.reason==='turn-failed' ? 'DSH 本轮执行失败，请在专用会话查看错误详情。'
      : msg.reason==='read-only' ? 'DSH 无法启用只读权限，本次复核未执行。'
      : msg.reason==='teamwork' ? '此设备未加载 DSH 智能体团队协作服务。'
      : msg.reason==='git' ? '无法准备 Git 工作区。请在 DSH 对应的 Team 目录中准备带初始提交的 Git 仓库，检查 Git 和任务分支是否可用。'
      : msg.reason==='team-permission' ? 'DSH 无法应用 Team 命令审批设置，请在该设备的 VACP 插件检查权限预设。'
      : 'DSH 未返回可展示结果，请在专用会话查看详情。'
    const session=typeof msg.nativeSessionId==='string' && msg.nativeSessionId.length<=128 ? msg.nativeSessionId : null
    void finishTeamDshTask(device.teamNode,msg.id,error && !partial ? null : text || null,error,session,lease,msg.files,readTeamProcess(msg.process),msg.git)
      .then(ack).catch(()=>device.ws.terminate())
    return
  }
  if (msg.type === 'frame') {
    const watch = device.watches.get(msg.id)
    if (!watch || !device.sessions.has(watch.session)) return
    const frame = readFrame(msg.frame,device.plugin)
    // An invalid replacement or an end-of-turn frame also expires a displayed VAH card.
    if (device.approvals && watch.answerableQuestion && (
      (!frame && object(msg.frame).type==='question') || frame?.type==='state' ||
      frame?.type==='owner-action' || frame?.type==='desktop-action'
    )) showApproval(watch,{type:'question',pending:null})
    if (!frame) return
    if (frame.type==='subagents' && !device.subagents) return
    if (watch.branch) {
      if (['snapshot','message','draft','state','activity','telemetry','trace','subagents','subagent-unavailable'].includes(frame.type))
        watch.emit(frame)
      return
    }
    if (frame.type==='subagent-unavailable') return
    if (device.plugin==='va-harness' && frame.type==='question') {
      const session=device.sessions.get(watch.session)
      if (!device.approvals || watch.userId!==device.userId || !watch.writable || !session || session.readOnly) return
      if (frame.pending && (!session.question || session.questionAccess!=='owner')) return
      return showApproval(watch,frame)
    }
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

export function installAgentConnector(server: Server, encryptedPaths: readonly string[] = []) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: wireLimit })
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    if (req.url && encryptedPaths.includes(req.url)) return
    if (req.url !== '/api/v1/agent-connector/ws' && req.url !== '/api/v1/dsh-connector/ws') return socket.destroy()
    if (req.headers.origin || sockets.clients.size >= 100) return socket.destroy()
    sockets.handleUpgrade(req, socket, head, ws => sockets.emit('connection', ws))
  }
  server.on('upgrade', upgrade)

  sockets.on('connection', (ws: WebSocket) => {
    let device: Device | undefined
    let authorizing = false
    let alive = true
    let checking = false, dispatching = false
    const hello = setTimeout(() => ws.terminate(), 5000)
    ws.on('pong', () => {
      alive = true
      if (device) device.lastSeen = Date.now()
    })
    ws.on('error', () => ws.terminate())
    const heartbeat = setInterval(async () => {
      if (!device) return
      if (checking) {ws.terminate();return}
      if (!alive) { ws.terminate(); return }
      alive = false
      ws.ping()
      checking = true
      try {
        const allowed=await scope(device.workspace,device,device.instanceId)
        checking=false
        if (!allowed) {
          for (const watch of device.watches.values()) watch.end()
          ws.close(1008)
        }
        else {
          tell(device, { type: 'heartbeat' })
          if (dispatching) return
          dispatching=true
          try {
            if (device.teamNode && device.teamSettings?.enabled!==false && device.ws.readyState===WebSocket.OPEN &&
              devices.get(deviceKey(device.workspace,device.routeId))===device) {
              // Refresh presence even when there is no work to claim.
              const {rows:[presence]} = await pool.query<{queued:boolean}>(`
                UPDATE vacp_mock_nodes SET last_seen=now()
                WHERE id=$1 AND last_seen IS NOT NULL
                RETURNING EXISTS(SELECT 1 FROM vacp_mock_tasks WHERE node_id=$1 AND status='queued' AND dispatch_until>now()) AS queued
              `,[device.teamNode])
              // Dispatch an isolated batch on the same heartbeat. The database also
              // enforces the shared physical instance limit across workspaces.
              for (let i=0;presence?.queued && i<4 && device.ws.readyState===WebSocket.OPEN;i++) {
                const task=await claimTeamDshTask(device.teamNode)
                if (!task) break
                const {packet,releaseFiles}=task
                if ((packet.context.gitMode || packet.context.parallel) && !device.teamCapabilities?.git) {
                  releaseFiles?.()
                  await finishTeamDshTask(device.teamNode,packet.id,null,'请将设备 VACP 插件更新到构建 38 或更高版本再使用 Git 任务。',null,packet.lease)
                  return
                }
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
                  const timer=setTimeout(()=>release(),120_000)
                  function release(lease?:unknown) {
                    if (lease!==undefined && lease!==packet.lease) return
                    clearTimeout(timer)
                    device?.teamFiles.delete(packet.id)
                    releaseFiles?.()
                  }
                  device.teamFiles.set(packet.id,release)
                }
                if (!device.largeFiles && packet.files.reduce((n,f)=>n+f.data.length,0)>350000) {
                  device.teamFiles.get(packet.id)?.()
                  await finishTeamDshTask(device.teamNode,packet.id,null,'请更新 DSH 插件以接收大附件。',null,packet.lease)
                  return
                }
                if (!await sendWithFiles(device,{type:'team-prompt',...packet},()=>Boolean(device?.teamFiles.has(packet.id)))) {
                  device.teamFiles.get(packet.id)?.()
                  device.ws.terminate()
                  break
                }
                if (packet.context.gitMode!=='worktree') break
              }
            }
          } finally {dispatching=false}
        }
      } catch (error) { console.warn('Agent connector heartbeat failed, terminating', error instanceof Error ? error.message : error); ws.terminate() }
    }, 5000)
    ws.on('close', () => {
      clearTimeout(hello)
      clearInterval(heartbeat)
      if (!device) return
      const key = deviceKey(device.workspace, device.routeId)
      if (devices.get(key) === device) devices.delete(key)
      for (const watch of device.watches.values()) watch.end()
      for (const query of device.modelQueries.values()) query.finish()
      for (const finish of device.statusQueries.values()) finish(false)
      for (const query of device.historyQueries.values()) query.finish()
      for (const query of device.commandQueries.values()) query.finish()
      for (const query of device.forkQueries.values()) query.finish()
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
        const raw = object(JSON.parse(data.toString()))
        if (ws.readyState!==WebSocket.OPEN) return
        if (device) { receive(device, raw); return }
        const helloPacket=readAgentHello(raw)
        if (!helloPacket) { ws.close(1008);return }
        const {plugin,adapter,msg}=helloPacket
        if (authorizing || msg.type !== 'hello' || msg.v !== 1 || typeof msg.workspace !== 'string' ||
          (!uuid.test(msg.workspace) && msg.workspace!==defaultScope) || typeof msg.token !== 'string') {
          ws.close(1008)
          return
        }
        authorizing = true
        const instance = msg.instance === undefined ? undefined : readInstance(msg.instance)
        if (chatProvider(plugin).requiresInstance && !instance) { ws.close(1008);return }
        const tokenHash=adapter.tokenHash(msg.token)
        const account = await readScope(msg.workspace, { tokenHash,plugin },instance?.id)
        if (ws.readyState !== WebSocket.OPEN) return
        if (!account) { ws.close(1008); return }
        if (instance) await rememberInstance(account.id,instance)
        if (msg.workspace!==defaultScope) await pool.query(`INSERT INTO vacp_agent_workspace_devices(workspace_id,account_id,instance_id)
          VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[msg.workspace,account.id,instance?.id??account.id])
        const teamNode=adapter.team && instance && msg.team===true && msg.workspace!==defaultScope
          ? await bindTeamDevice(msg.workspace,account.id,instance.id,account.name+' · '+instance.hostName+' · '+instance.id.slice(0,8),msg.teamFiles===true,msg.teamMembers===true)
          : undefined
        if (ws.readyState !== WebSocket.OPEN) return
        clearTimeout(hello)
        device = { ...account, plugin, routeId: instance ? account.id + '~' + instance.id : account.id,
          recoverImages:msg.teamImageRecovery===true,
          teamCapabilities:{files:msg.teamFiles===true,members:msg.teamMembers===true,delegation:msg.teamDelegation===true,nativeTeamwork:msg.nativeTeamwork===true,git:msg.teamGit===true},
          instanceId: instance?.id, hostName: instance?.hostName, pluginVersion: instance?.pluginVersion,
          lastSeen: Date.now(), teamNode, workspace: msg.workspace, ws, ready: false, files: msg.files === true,largeFiles:msg.largeFiles===true,
          sessions: new Map(), watches: new Map(), prompts: new Map(), teamFiles:new Map(), canCreate: false,
          modelRouting: msg.modelRouting===true,modelPicker:msg.modelPicker===true,modelQueries:new Map(),
          statusAck:msg.statusAck===true,statusQueries:new Map(),historyQueries:new Map(),
          // A probing connector can recheck the host's history API at request time.
          history:msg.history===true || msg.historyRounds===true || msg.historyProbe===true,
          historyRounds:msg.historyRounds===true || msg.historyProbe===true,
          subagents:msg.subagents===true,
          sessionChanges:msg.sessionChanges===true,steer:msg.steer===true,chatImages:msg.chatImages===true,chatFiles:msg.chatFiles===true,chatFileInfo:msg.chatFileInfo===true,renameChat:msg.renameChat===true,archiveChat:msg.archiveChat===true,
          queueDock:msg.queueDock===true,slashCommands:msg.slashCommands===true,queueEdit:msg.queueEdit===true,
          stopChat:msg.stopChat===true,
          approvals:plugin==='va-harness' && msg.workspace===defaultScope && msg.approvals===true,
          forkChat:msg.forkChat===true,commandQueries:new Map(),forkQueries:new Map() }
        const key = deviceKey(device.workspace, device.routeId)
        devices.get(key)?.ws.close(4001, 'replaced')
        devices.set(key, device)
        if (!await readScope(device.workspace,device,instance?.id)) { ws.close(1008);return }
        tell(device, { type: 'welcome', v: 1, catalogPages: true, teamResultAck:true, longText:true,
          ...(device.approvals ? {approvals:true} : {}) })
      } catch { ws.close(1008) }
    })
  })
  return () => {
    server.off('upgrade', upgrade)
    for (const ws of sockets.clients) ws.terminate()
    sockets.close()
  }
}

async function chatAccess(req: WorkspaceRequest, workspace?: string):Promise<ChatAccess> {
  const user = await actor(req)
  if (workspace===defaultScope) return {userId:user.id,spaces:new Map<string,string>(),managedSpaces:new Set<string>()}
  if (workspace!==undefined && !uuid.test(workspace)) throw new NotFoundException()
  // The same request also lives through SSE heartbeats. Recheck current membership.
  return readChatAccess(user.id,workspace)
}

async function readChatAccess(userId:string,workspace?:string):Promise<ChatAccess> {
  const {rows} = await pool.query<{id:string;name:string;role:string}>(`
    SELECT w.id,w.name,m.role FROM vacp_workspaces w JOIN vacp_effective_members m ON m.workspace_id=w.id
    WHERE m.user_id=$1 AND m.role<>'viewer' AND ($2::uuid IS NULL OR w.id=$2)
  `,[userId,workspace??null])
  const spaces = new Map(rows.map(row=>[row.id,row.name]))
  if (workspace!==undefined && !spaces.has(workspace)) throw new NotFoundException()
  const managedSpaces=new Set(rows.filter(row=>['owner','admin','maintainer'].includes(row.role)).map(row=>row.id))
  return {userId,spaces,managedSpaces}
}

function canSeeDevice(device: Device, access: ChatAccess) {
  return device.workspace===defaultScope ? device.userId===access.userId :
    access.spaces.has(device.workspace) && (device.userId===access.userId || visibleGroups(device,access.userId).length>0)
}

async function getDevice(req: WorkspaceRequest, workspace: string, id: string, session?: string) {
  const access = await chatAccess(req, workspace)
  const device = devices.get(deviceKey(workspace, id))
  if (!device?.ready || !canSeeDevice(device,access) ||
    !await scope(workspace,device,device.instanceId) || devices.get(deviceKey(workspace, id)) !== device ||
    !canSeeDevice(device,access) || device.ws.readyState !== WebSocket.OPEN ||
    (session && !canSeeSession(device,access.userId,device.sessions.get(session)))) {
    throw new NotFoundException('设备离线或会话授权已失效')
  }
  return {device,userId:access.userId,access}
}

// Each pass shares only in-flight lookups. Never reuse a successful login across credentials or ticks.
type Listener = {req:WorkspaceRequest; device:Device; watch:Watch; heartbeat():void; end():void; checking?:boolean}
const listeners=new Set<Listener>()
let keepalive:NodeJS.Timeout|undefined, validation:NodeJS.Timeout|undefined
function validateListeners() {
  const identities=new Map<string,ReturnType<typeof actor>>()
  const memberships=new Map<string,Promise<ChatAccess>>()
  for (const client of [...listeners]) {
    if (client.checking) {client.end();continue}
    client.checking=true
    const {req,device,watch}=client
    void (async()=>{
      const key=isMobileRequest(req)?'app:'+mobileSessionHash(req):'web:'+browserSessionHash(req)
      const identity=identities.get(key)??actor(req)
      identities.set(key,identity)
      const {id}=await identity
      if (id!==watch.userId) return client.end()
      // Account / instance scope is already checked by the connector every five seconds.
      if (device.workspace!==defaultScope) {
        const scopeKey=id+'/'+device.workspace
        const access=memberships.get(scopeKey)??readChatAccess(id,device.workspace)
        memberships.set(scopeKey,access)
        if (!canSeeDevice(device,await access)) return client.end()
      }
      const session=device.sessions.get(watch.session)
      if (devices.get(deviceKey(device.workspace,device.routeId))!==device || !device.ready ||
          device.ws.readyState!==WebSocket.OPEN || !canSeeSession(device,id,session) ||
          watch.writable!==canOperateSession(device,id,session)) client.end()
    })().catch(client.end).finally(()=>{client.checking=false})
  }
}
function registerListener(client:Listener) {
  listeners.add(client)
  keepalive??=setInterval(()=>{for(const item of listeners)item.heartbeat()},5000)
  validation??=setInterval(validateListeners,5000)
  return ()=>{
    listeners.delete(client)
    if (!listeners.size) {
      clearInterval(keepalive);clearInterval(validation)
      keepalive=validation=undefined
    }
  }
}

// Frames are private to one user-scoped watch, including during replay.
const authorsByFrame=new WeakMap<Frame,Promise<{rows:unknown[]}>>()
const catalogTimes=new WeakMap<Frame,number>()

// A second viewer may join a shared watch minutes after the last status event.
// Only active time advances. The client starts its own relative clock on receipt.
function replayCatalog(frame:Extract<Frame,{type:'subagents'}>) {
  const elapsed=Math.max(0,Date.now()-(catalogTimes.get(frame)??Date.now()))
  const advance=(row:Subagent)=>row.status==='running'
    ? {...row,duration:row.duration===undefined?undefined:row.duration+elapsed,
      runs:row.runs?.map(run=>run.live?{...run,end:run.end+elapsed}:run)} : row
  return {...frame,items:frame.items.map(advance),current:frame.current && advance(frame.current),
    measuredAt:frame.measuredAt===undefined?undefined:frame.measuredAt+elapsed}
}

function newWatch(session:string,userId:string,writable:boolean):Watch {
  const watch:Watch={session,userId,writable,clients:new Set(),replay:[],bytes:0,
    emit(frame) {
      // Bound the join log. A later join requests a fresh native snapshot on overflow.
      if (watch.bytes>=0) {
        if (frame.type==='subagents') {
          catalogTimes.set(frame,Date.now())
          const index=watch.replay.findIndex(item=>item.type==='subagents')
          if (index!==-1) watch.bytes-=Buffer.byteLength(JSON.stringify(watch.replay.splice(index,1)[0]))
        }
        watch.bytes+=Buffer.byteLength(JSON.stringify(frame))
        if (watch.bytes>480*1024 || watch.replay.length>=1024 ||
            (frame.type==='snapshot' && frame.retained?.length)) {
          watch.bytes=-1
          watch.replay=[]
        } else watch.replay.push(frame)
      }
      for (const client of watch.clients) client.emit(frame)
    },
    end(){for (const client of watch.clients) client.end()}
  }
  return watch
}

function onlineCandidates(access: ChatAccess, workspace?: string, id?: string) {
  return [...devices.values()].filter(device => device.ready && (!workspace || device.workspace===workspace) &&
    (id===undefined || device.routeId===id) &&
    canSeeDevice(device,access) && device.ws.readyState===WebSocket.OPEN)
}

function onlineDevices(access: ChatAccess, workspace?: string, id?: string) {
  return verifyDevices(access,onlineCandidates(access,workspace,id))
}

async function verifyDevices(access: ChatAccess, candidates: Device[]) {
  const allowed = await Promise.all(candidates.map(device=>scope(device.workspace,device,device.instanceId)))
  candidates.forEach((device,index)=>{
    device.serviceAlias=allowed[index]?.serviceAlias
    device.joinedAt=allowed[index]?.joinedAt
  })
  return candidates.filter((device,index)=>allowed[index] && devices.get(deviceKey(device.workspace,device.routeId))===device &&
    canSeeDevice(device,access) && device.ws.readyState===WebSocket.OPEN)
}

function pendingQuestion(device:Device,userId:string,session:SharedSession) {
  // Legacy catalogues do not distinguish shared questions from owner-only approvals.
  return session.question && session.questionAccess!=='desktop' &&
    (device.userId===userId || session.questionAccess==='operate') && canOperateSession(device,userId,session)
}

const deviceInfo = (device: Device) => ({id:device.routeId,name:device.name,hostName:device.hostName,serviceAlias:device.serviceAlias,
  instanceId:device.instanceId ?? device.id,pluginVersion:device.pluginVersion,lastSeen:new Date(device.lastSeen).toISOString()})

@Controller(['api/v1/workspaces/:workspace/agent-conversations','api/v1/agent-conversations',
  'api/v1/workspaces/:workspace/dsh-conversations','api/v1/dsh-conversations'])
export class AgentConversationsController {
  private async chatConfigDevice(req:WorkspaceRequest,workspace:string,id:string) {
    if (!uuid.test(workspace??'')) throw new NotFoundException()
    const access=await chatAccess(req,workspace)
    if (!access.managedSpaces.has(workspace)) throw new ForbiddenException('需要工作空间管理员或维护角色')
    const device=devices.get(deviceKey(workspace,id))
    if (!device?.ready || device.ws.readyState!==WebSocket.OPEN ||
        !await scope(workspace,device,device.instanceId) || devices.get(deviceKey(workspace,id))!==device)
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
    const input=object(body),group=input.group
    const keys=(['enabled','memberAccess','membersCanChangePermissions','canCreate'] as const).filter(key=>Object.hasOwn(input,key))
    if (!sessionId(group) || keys.length!==1 || Object.keys(input).length!==2) throw new BadRequestException('请选择单项工作区设置')
    const key=keys[0],value=input[key]
    if (key==='memberAccess' ? typeof value!=='string' || !['off','read','operate'].includes(value) : typeof value!=='boolean')
      throw new BadRequestException('无效的工作区设置')
    const device=await this.chatConfigDevice(req,workspace,id)
    const target=device.chatSettings!.groups.find(item=>item.id===group)
    if (!target) throw new NotFoundException('此 DSH 工作区未共享到当前空间')
    if (!target.enabled && key!=='enabled') throw new ConflictException('请先启用 Chat')
    if (target[key]===undefined) throw new ConflictException('请先更新 DSH 插件')
    if (key==='membersCanChangePermissions' && target.memberAccess!=='operate') throw new ConflictException('请先设为可操作')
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
      if (!tell(device,{type:'chat-configure',id:requestId,group,[key]:value})) finish()
    })
    const current=await this.chatConfigDevice(req,workspace,id)
    const groups=current.chatSettings!.groups
    if (!saved || current!==device || !groups.some(item=>item.id===group && item[key]===value))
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

  @Get('pending')
  @Header('Cache-Control','no-store')
  async pending(@Req() req:WorkspaceRequest,@Param('workspace') workspace?:string) {
    const access=await chatAccess(req,workspace)
    const candidates=onlineCandidates(access,workspace).filter(device=>
      (workspace || device.userId===access.userId) && chatCapabilities(device).questions)
    // Skip idle routes, but verify all their scopes together when any scope has a question.
    const routes=new Set<string>()
    for (const device of candidates) {
      if (routes.has(device.routeId)) continue
      for (const session of device.sessions.values()) {
        if (!pendingQuestion(device,access.userId,session)) continue
        routes.add(device.routeId)
        break
      }
    }
    const online=await verifyDevices(access,candidates.filter(device=>routes.has(device.routeId)))
    const result=[]
    const prior=new Map<string,{groups:Set<string>;sessions:Device['sessions']}[]>()
    for (const device of online.sort(catalogueScopeOrder)) {
      const owner=device.userId===access.userId
      const groups=new Set(visibleGroups(device,access.userId)
        .filter(group=>owner || memberAccess(group)==='operate').map(group=>group.id))
      const earlier=prior.get(device.routeId)??[]
      for (const session of device.sessions.values()) {
        if (!pendingQuestion(device,access.userId,session)) continue
        // Match the catalogue even when the higher-priority session has no question.
        const group=session.groups.find(id=>groups.has(id) &&
          !earlier.some(row=>row.groups.has(id) && row.sessions.get(session.id)?.groups.includes(id)))
        if (!group) continue
        result.push({scope:device.workspace,deviceId:device.routeId,deviceName:device.serviceAlias||device.name,
          id:session.id,group,title:session.title,updatedAt:session.updatedAt})
      }
      earlier.push({groups,sessions:device.sessions})
      prior.set(device.routeId,earlier)
    }
    return result.sort((a,b)=>b.updatedAt-a.updatedAt)
  }

  @Get('devices')
  @Header('Cache-Control','no-store')
  async discover(@Req() req: WorkspaceRequest, @Param('workspace') workspace?: string) {
    const access = await chatAccess(req,workspace)
    const online = await onlineDevices(access,workspace)
    const result = new Map<string,ReturnType<typeof deviceInfo> & {email:string;nickname?:string|null;own:boolean;plugin:ChatPlugin;capabilities:ChatCapabilities;canContinue?:boolean;scopes:{id:string;name:string}[];groups:LocalGroup[];supportsGroups:boolean;joinedAt:string|null}>()
    for (const device of online) {
      if (device.teamSettings && !device.groups?.length && !device.sessions.size && !device.canCreate) continue
      const name = device.workspace===defaultScope ? '默认（无工作空间）' : access.spaces.get(device.workspace)
      if (name===undefined || devices.get(deviceKey(device.workspace,device.routeId))!==device ||
        device.ws.readyState!==WebSocket.OPEN) continue
      const previous=result.get(device.routeId)
      const item = previous ?? {...deviceInfo(device),email:device.email,nickname:device.nickname,own:device.userId===access.userId,
        plugin:device.plugin??'dsh',capabilities:chatCapabilities(device),scopes:[],groups:[],supportsGroups:false,joinedAt:device.joinedAt?.toISOString()??null}
      if (previous) previous.capabilities=chatCapabilities(device,previous.capabilities)
      item.scopes.push({id:device.workspace,name})
      if (item.own && device.canContinue!==undefined) item.canContinue ||= device.canContinue
      if (device.groups) {
        item.supportsGroups=true
        for (const group of visibleGroups(device,access.userId)) {
          if (!item.groups.some(existing=>existing.id===group.id)) item.groups.push(group)
        }
      }
      result.set(device.routeId,item)
    }
    return [...result.values()].map(device=>({...device,catalogueBatch:true}))
  }

  @Get('devices/:device/catalogue')
  @Header('Cache-Control','no-store')
  async catalogue(@Req() req:WorkspaceRequest,@Param('workspace') workspace:string|undefined,
    @Param('device') id:string,@Query('group') group?:string) {
    if (!sessionId(group)) throw new BadRequestException('无效的 Agent 工作区')
    const access=await chatAccess(req,workspace)
    const online=await onlineDevices(access,workspace,id)
    const [data]=await readCatalogues(access,id,online,[{id:group}])
    const {id:_,tag:__,...catalogue}=data
    return {...catalogue,sessions:data.sessions??[]}
  }

  @Post('devices/:device/catalogue')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async catalogueBatch(@Req() req:WorkspaceRequest,@Param('workspace') workspace:string|undefined,
    @Param('device') id:string,@Body() body:unknown) {
    const groups=object(body).groups
    if (!Array.isArray(groups) || !groups.length || groups.length>1000) throw new BadRequestException('无效的 Agent 工作区列表')
    const seen=new Set<string>()
    const requested=groups.map(item=>{
      const {id:key,known}=object(item)
      if (!sessionId(key) || seen.has(key) || (known!==undefined && (typeof known!=='string' || !/^[a-f0-9]{24}$/.test(known))))
        throw new BadRequestException('无效的 Agent 工作区或目录版本')
      seen.add(key)
      return {id:key,known}
    })
    const access=await chatAccess(req,workspace)
    const online=await onlineDevices(access,workspace,id)
    const result=await readCatalogues(access,id,online,requested)
    return {groups:result}
  }

  @Get('file-relay-settings')
  @Header('Cache-Control','no-store')
  async fileRelay(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope) {
    await chatAccess(req, workspace)
    const { enabled, maxFiles, maxTotalKiB } = await readFileRelaySettings()
    return { enabled, maxFiles, maxTotalKiB }
  }

  @Post(':device/sessions')
  async create(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Body() body?: { id?: unknown; group?: unknown }) {
    if (typeof body?.id !== 'string' || !uuid.test(body.id)) throw new BadRequestException('无效的新建请求')
    const {device,userId,access} = await getDevice(req, workspace, id)
    const group=body.group
    if ((group===undefined && device.userId!==userId) ||
      (group!==undefined && (!sessionId(group) || !visibleGroups(device,userId).some(item=>item.id===group)))) {
      throw new ForbiddenException('Agent 工作区授权已失效')
    }
    if (!canCreateIn(device,group,userId)) throw new ForbiddenException('此 Agent 工作区未授权你新建会话')
    const requestId = body.id.toLowerCase()
    const session=createdSessionId(device,requestId)
    const existing = device.sessions.get(session)
    if (existing) {
      if (group!==undefined && !existing.groups.includes(group)) throw new ConflictException('新建请求已用于其他 Agent 工作区')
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
      if (!tell(device, { type: 'create', id: requestId, group, ...(connector(device.plugin).sendSessionId?{session}:{}) })) finish()
    })
    if (result===false) throw new ConflictException('客户端未能创建会话，请检查授权和会话数量')
    if (!result) throw new HttpException('暂未确认创建结果，可以安全重试', HttpStatus.GATEWAY_TIMEOUT)
    if ((await getDevice(req,workspace,id,result.id)).device!==device ||
      !canCreateIn(device,group,userId) || (group && !visibleGroups(device,userId).some(item=>item.id===group))) {
      throw new ForbiddenException('新建或会话授权已撤销')
    }
    if (group!==undefined && !result.groups.includes(group)) throw new ConflictException('新会话未加入所选 Agent 工作区')
    return sessionView(device,access,result)
  }

  private async modelRequest(req:WorkspaceRequest,workspace:string,id:string,session:string,
    update?:{question:{id:string;answers:unknown[]}}|{image:{seq:number;index:number;maxBytes:number}}|{file:{seq:number;index:number;maxBytes:number;preview?:boolean;info?:boolean;offset?:number;version?:string}}|{rename:string}|{archive:true}|
      {changes:true}|{teamwork:boolean}|{selection:ModelSelection}|{permission:{preset:string;confirmed:boolean}}) {
    const {device,userId,access}=await getDevice(req,workspace,id,session)
    const configurable=canConfigureChat(device,access)
    const changes=update && 'changes' in update
    if (changes && (device.userId!==userId || !device.sessionChanges)) throw new ForbiddenException('仅设备所有者可查看会话文件变更')
    const readingAttachment=update && ('image' in update || 'file' in update || changes)
    const renaming=update && 'rename' in update
    const archiving=update && 'archive' in update
    if (update && !readingAttachment && !canOperateSession(device,userId,device.sessions.get(session)))
      throw new ForbiddenException('此 Agent 工作区只读')
    let approval:string|undefined
    if (device.plugin==='va-harness') {
      if (!device.approvals || !update || !('question' in update))
        throw new ConflictException('当前 VAH 连接不支持此操作')
      if (userId!==device.userId || workspace!==defaultScope) throw new ForbiddenException('仅本人可处理 VAH 审批')
      if (!approvalAnswer(update.question.answers)) throw new BadRequestException('请选择允许一次或拒绝')
      approval=update.question.id
      const entry=device.sessions.get(session)
      if (!entry?.question || entry.questionAccess!=='owner' ||
          !Array.from(device.watches.values()).some(watch=>watch.session===session && watch.userId===userId &&
            watch.writable && watch.answerableQuestion===approval) ||
          Array.from(device.modelQueries.values()).some(query=>query.approval===approval))
        throw new ConflictException('审批已结束或已变更，请检查当前会话')
    }
    if (renaming && !device.renameChat) throw new ConflictException('请更新 DSH 插件后重命名会话')
    if (renaming && !canRenameChat(device,access)) throw new ForbiddenException('重命名工作空间会话需要管理员或维护权限')
    if (archiving && userId!==device.userId) throw new ForbiddenException('仅设备所有者可以归档 DSH 会话')
    if (archiving && !device.archiveChat) throw new ConflictException('请更新 DSH 插件后归档')
    if (update && 'file' in update && !device.chatFiles) throw new ConflictException('请更新 DSH 插件后读取文件')
    if (update && 'image' in update && !device.chatImages) throw new ConflictException('请更新 DSH 插件后预览图片')
    if (update && !readingAttachment && !('question' in update) && !configurable)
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
    if (!readingAttachment && !renaming && !archiving && !(update && 'question' in update) && !device.modelPicker) throw new ConflictException('请更新 DSH 的 VACP 插件，以在 Chat 中选择模型')
    if (device.modelQueries.size>=8) throw new HttpException('客户端正忙，请稍后重试',HttpStatus.TOO_MANY_REQUESTS)
    const requestId=randomUUID()
    const result=await new Promise<unknown>(resolve=>{
      const timer=setTimeout(()=>finish(),10000)
      function finish(value?:unknown) {
        clearTimeout(timer)
        device.modelQueries.delete(requestId)
        resolve(value)
      }
      device.modelQueries.set(requestId,{session,archive:archiving,approval,finish})
      if (!tell(device,{type:update && 'question' in update?'question-request':'model-request',id:requestId,session,...change,owner:userId===device.userId})) finish()
    })
    if (archiving && object(result).archived===true) {
      device.sessions.delete(session)
      for (const watch of device.watches.values()) if (watch.session===session) watch.end()
      return {result,canChange:false}
    }
    const current=await getDevice(req,workspace,id,session)
    if (current.device!==device) throw new ConflictException('客户端已重新连接，请重试')
    if (update && !readingAttachment && !canOperateSession(device,current.userId,device.sessions.get(session)))
      throw new ForbiddenException('此 Agent 工作区只读')
    if (renaming && !canRenameChat(device,current.access)) throw new ForbiddenException('重命名权限已变更')
    if (result===undefined) throw new HttpException(renaming?'DSH 未确认新标题，请刷新会话列表':
      readingAttachment?'DSH 未返回附件，请稍后重试':
      update && 'question' in update?chatProvider(device.plugin).label+' 未确认回答，请重连后查看问题状态':'DSH 未确认模型请求，请刷新后重试',HttpStatus.GATEWAY_TIMEOUT)
    return {result,canChange:configurable && canChangePermissions(device,userId,device.sessions.get(session))}
  }

  @Get(':device/:session/changes')
  @Header('Cache-Control','no-store')
  async changes(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string) {
    const {result}=await this.modelRequest(req,workspace,id,session,{changes:true})
    const {files,truncated}=object(result)
    if (!Array.isArray(files)) throw new ConflictException('无法读取 DSH 会话变更，请检查插件版本和设备授权')
    return {truncated:truncated===true,files:files.slice(0,60).flatMap(f=>{
      if (!Number.isSafeInteger(f?.seq) || typeof f.path!=='string' || !['read','edit','write','create','delete','move'].includes(f.op) ||
          !['pending','completed','failed'].includes(f.state) || !Array.isArray(f.hunks)) return []
      return [{seq:f.seq,path:f.path.slice(0,320),op:f.op,state:f.state,hunks:f.hunks.slice(0,10).flatMap((entry:unknown)=>{
        const {before,after}=object(entry)
        return typeof before==='string' && typeof after==='string' ? [{before:before.slice(0,4000),after:after.slice(0,4000)}]:[]
      })}]
    })}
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
    return previewAttachment(await this.readAttachment(req,workspace,id,session,seqText,indexText,'image'))
  }

  @Get(':device/:session/files/:seq/:index')
  @Header('Cache-Control','no-store')
  @Header('X-Content-Type-Options','nosniff')
  async downloadFile(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Param('seq') seq:string,@Param('index') index:string) {
    const {device}=await getDevice(req,workspace,id,session)
    const policy=async()=>Number((await pool.query('SELECT download_kib FROM vacp_file_relay_settings WHERE singleton')).rows[0].download_kib)*1024
    const limit=await policy()
    if(!device.chatFileInfo){
      const file=await this.readAttachment(req,workspace,id,session,seq,index,'file')
      if(file.bytes>limit)throw new HttpException('文件超过系统下载上限',413)
      return downloadAttachment(file)
    }
    const meta=await this.attachmentInfo(req,workspace,id,session,seq,index)
    if(meta.bytes>limit)throw new HttpException('文件超过系统下载上限',413)
    if(!meta.version)return downloadAttachment(await this.readAttachment(req,workspace,id,session,seq,index,'file'))
    const settings=await readFileRelaySettings()
    if(!settings.enabled)throw new ForbiddenException('附件中转已停用')
    const release=reserveFileRelay(settings.maxConcurrent)
    if(!release)throw new HttpException('附件中转繁忙',429)
    const read=async(offset:number)=>{
      const maxBytes=Math.min(256*1024,meta.bytes-offset)
      const {result}=await this.modelRequest(req,workspace,id,session,{file:{seq:Number(seq),index:Number(index),offset,maxBytes,version:meta.version}})
      const {name,data}=object(result)
      if(name!==meta.name || typeof data!=='string' || data.length!==4*Math.ceil(maxBytes/3))throw new ConflictException('文件已变更或不可用')
      const buf=Buffer.from(data,'base64')
      if(buf.length!==maxBytes || buf.toString('base64')!==data)throw new ConflictException('文件分块不完整')
      return buf
    }
    try{
      const first=await read(0)
      const stream=Readable.from((async function*(){
        yield first
        for(let offset=first.length;offset<meta.bytes;offset+=256*1024)yield await read(offset)
      })())
      stream.once('close',release)
      return new StreamableFile(stream,{type:'application/octet-stream',length:meta.bytes,
        disposition:"attachment; filename*=UTF-8''"+encodeURIComponent(meta.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))})
    }catch(error){release();throw error}
  }

  @Get(':device/:session/files/:seq/:index/info')
  @Header('Cache-Control','no-store')
  async attachmentInfo(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Param('seq') seq:string,@Param('index') index:string) {
    if (!/^\d{1,16}$/.test(seq) || !Number.isSafeInteger(Number(seq)) || !/^(?:[0-9]|1[01])$/.test(index))
      throw new BadRequestException('附件编号无效')
    const {device}=await getDevice(req,workspace,id,session)
    if (!device.chatFileInfo) throw new ConflictException('请更新 DSH 插件后查看文件大小')
    const settings=await readFileRelaySettings()
    if (!settings.enabled) throw new ForbiddenException('附件中转已停用')
    const {result}=await this.modelRequest(req,workspace,id,session,{file:{seq:Number(seq),index:Number(index),maxBytes:1,info:true}})
    const {name,bytes}=object(result)
    if(!validFilename(name) || typeof bytes!=='number' || !Number.isSafeInteger(bytes) || bytes<0) throw new NotFoundException('原附件不可用')
    const version=object(result).version
    return {name,bytes,version:typeof version==='string' && /^[0-9a-f]{64}$/.test(version)?version:undefined}
  }

  @Get(':device/:session/files/:seq/:index/preview')
  @Header('Cache-Control','no-store')
  async previewFile(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Param('seq') seq:string,@Param('index') index:string) {
    return previewAttachment(await this.readAttachment(req,workspace,id,session,seq,index,'file',true))
  }

  private async readAttachment(req:WorkspaceRequest,workspace:string,id:string,session:string,seqText:string,indexText:string,kind:'image'|'file',preview=false) {
    const seq=Number(seqText),index=Number(indexText)
    if (!/^\d+$/.test(seqText) || !/^\d+$/.test(indexText) || !Number.isSafeInteger(seq) || index>=12)
      throw new BadRequestException('附件编号无效')
    await getDevice(req,workspace,id,session)
    const settings=await readFileRelaySettings()
    if (!settings.enabled || settings.maxTotalKiB<1) throw new ForbiddenException('附件中转已停用')
    const release=reserveFileRelay(settings.maxConcurrent)
    if (!release) throw new HttpException('附件中转繁忙，请稍后重试',HttpStatus.TOO_MANY_REQUESTS)
    try {
      const maxBytes=Math.min(256,settings.maxTotalKiB)*1024
      const locator={seq,index,maxBytes,...(preview?{preview:true}:{})}
      const {result}=await this.modelRequest(req,workspace,id,session,kind==='image' ? {image:locator} : {file:locator})
      const {name,data}=kind==='image' ? {name:'图片',data:result} : object(result)
      if (!validFilename(name) || typeof data!=='string' || !data.length || data.length>Math.ceil(maxBytes/3)*4)
        throw new NotFoundException('原附件不可用、已变更或超过中转大小限制')
      const content=Buffer.from(data,'base64')
      if (content.length>maxBytes || content.toString('base64')!==data) throw new NotFoundException('附件内容无效')
      const total=preview ? object(result).bytes : undefined
      return {name,content,bytes:typeof total==='number' && Number.isSafeInteger(total) && total>=content.length ? total : content.length}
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
    switch (object(result).modelIssue) {
      case 'gateway-unavailable': throw new ConflictException('无法同步 VACP 网关模型，请刷新后重试或选择 DSH 原生模型')
      case 'catalogue-unavailable': throw new ConflictException('无法读取 DSH 模型列表，请刷新后重试')
      case 'model-unavailable': throw new ConflictException('该模型已不可用，请刷新列表并重新选择')
      case 'effort-unavailable': throw new ConflictException('该模型不支持此思考等级，请重新选择')
    }
    const current=readModel(result)
    if (!current) throw new ConflictException('DSH 未能切换模型，请检查会话状态和模型是否可用')
    if (current.provider!==selection.provider || current.model!==selection.model || current.reasoningEffort!==selection.reasoningEffort)
      throw new ConflictException('DSH 确认的模型或思考等级与所选项不一致，请刷新后核对')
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

  @Post(':device/:session/status-refresh')
  async refreshStatus(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string) {
    const {device}=await getDevice(req,workspace,id,session)
    if (!chatProvider(device.plugin).capabilities.statusRefresh) return {requested:false,checked:false}
    const requestId=randomUUID()
    const packet={type:'status-request',session,id:requestId}
    if (!device.statusAck) return {requested:tell(device,packet),checked:false}
    if (device.statusQueries.size>=8) return {requested:false,checked:false}
    let requested=false
    const checked=await new Promise<boolean>(resolve=>{
      const timer=setTimeout(()=>finish(false),10000)
      function finish(value:boolean) {
        clearTimeout(timer)
        device.statusQueries.delete(requestId)
        resolve(value)
      }
      device.statusQueries.set(requestId,finish)
      requested=tell(device,packet)
      if (!requested) finish(false)
    })
    return {requested,checked}
  }

  @Get([':device/:session/history',':device/:session/subagents/:branch/history'])
  @Header('Cache-Control','no-store')
  async history(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,
    @Query('before') before?:string,@Query('limit') limit?:string,@Query('rounds') rounds?:string,@Query('after') after?:string,
    @Param('branch') branch?:string) {
    // 历史分页：DSH 快照只带最近几轮消息，向上翻页时按 seq 向宿主按需取更早的一页。
    // 与首屏一致，默认每页 5 轮。旧插件仍按消息条数（默认 24 条）。
    const {device,userId}=await getDevice(req,workspace,id,session)
    checkBranch(device,session,branch)
    const cacheScope=digest(JSON.stringify([userId,workspace,id,session,...(branch?[branch]:[])]))
    if (!device.history) throw new ConflictException('此连接未提供历史分页。请在对应设备检查 '+chatProvider(device.plugin).label+' 版本并重新连接。')
    const cut=before===undefined ? undefined : Number(before)
    if (cut!==undefined && (!Number.isSafeInteger(cut) || cut<0)) throw new BadRequestException('历史消息位置无效')
    const lower=after===undefined?undefined:Number(after)
    if(lower!==undefined && (!Number.isSafeInteger(lower) || lower<0 || cut===undefined || lower>=cut))
      throw new BadRequestException('历史区间无效')
    const readPage=async (options:{limit:number;rounds?:number})=>{
      const page=await this.historyPage(device,session,cut,options,cacheScope,lower,branch)
      if (branch) {
        const access=await getDevice(req,workspace,id,session)
        if (access.device!==device || access.userId!==userId) throw new NotFoundException('子会话授权已失效')
      }
      return page
    }
    if (device.historyRounds) {
      const count=rounds===undefined ? 5 : Number(rounds)
      if (!Number.isSafeInteger(count) || count<1 || count>12) throw new BadRequestException('每页对话轮数无效')
      const size=limit===undefined ? 48 : Number(limit)
      if (!Number.isSafeInteger(size) || size<1 || size>48) throw new BadRequestException('每页消息数量无效')
      return readPage({rounds:count,limit:size})
    }
    const size=limit===undefined ? 24 : Number(limit)
    if (!Number.isSafeInteger(size) || size<1 || size>48) throw new BadRequestException('每页消息数量无效')
    return readPage({limit:size})
  }

  private async historyPage(device:Awaited<ReturnType<typeof getDevice>>['device'],session:string,
    cut:number|undefined,{limit,rounds}:{limit:number;rounds?:number},cacheScope:string,after?:number,branch?:string) {
    if (device.historyQueries.size>=4) throw new HttpException('客户端正忙，请稍后重试',HttpStatus.TOO_MANY_REQUESTS)
    const requestId=randomUUID()
    const result=await new Promise<unknown>(resolve=>{
      const timer=setTimeout(()=>finish(),10000)
      function finish(value?:unknown) {
        clearTimeout(timer)
        device.historyQueries.delete(requestId)
        resolve(value)
      }
      device.historyQueries.set(requestId,{session,branch,finish})
      if (!tell(device,{type:'history-request',id:requestId,session,branch,cacheScope,...(cut!==undefined?{before:cut}:{}),
        ...(after!==undefined?{after}:{}),limit,...(rounds!==undefined?{rounds}:{})})) finish()
    })
    const page=object(result)
    if (branch && page.unavailable===true) throw new NotFoundException('子会话已不可用')
    if (page.unsupported===true) throw new ConflictException('DSH 的历史读取接口尚不可用。请稍后重试，若仍失败请检查 DSH 主程序版本。')
    if (result===undefined || !Array.isArray(page.messages))
      throw new HttpException('DSH 未返回历史消息，请稍后重试',HttpStatus.GATEWAY_TIMEOUT)
    const messages=page.messages.slice(0,96).map(readMessage).filter(message=>message!==undefined) as Message[]
    const hasMore=page.hasMore===true
    const next=typeof page.before==='number' && Number.isSafeInteger(page.before) && page.before>=0 ? page.before
      : messages[0]?.seq
    if (next===undefined && hasMore)
      throw new HttpException('DSH 未返回历史位置，请稍后重试',HttpStatus.GATEWAY_TIMEOUT)
    const visible=messages.filter(m=>after===undefined || m.seq>after)
    return {messages:visible.map(m=>m.cacheTag?m:{...m,cacheTag:digest(JSON.stringify([cacheScope,m])).slice(0,24)}),
      hasMore,...(next!==undefined?{before:next}:{})}
  }

  @Get([':device/:session/stream',':device/:session/subagents/:branch/stream'])
  async stream(@Req() req: WorkspaceRequest, @Res() reply: { hijack(): void; raw: ServerResponse }, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Param('session') session: string, @Query('known') known?:string,
    @Param('branch') branch?:string) {
    const cached=new Set(typeof known==='string' && /^[a-f0-9]{24}(?:-[a-f0-9]{24}){0,31}$/.test(known)?known.split('-'):[])
    const {device,userId} = await getDevice(req, workspace, id, session)
    checkBranch(device,session,branch)
    const cacheScope=digest(JSON.stringify([userId,workspace,id,session,...(branch?[branch]:[])]))
    const tag=(message:Message)=>message.cacheTag??digest(JSON.stringify([cacheScope,message])).slice(0,24)
    const writable=canOperateSession(device,userId,device.sessions.get(session))
    const active=[...device.watches].find(([,w])=>w.session===session && w.branch===branch && w.userId===userId && w.writable===writable)
    if ((!active && device.watches.size>=10) || (active && active[1].clients.size>=10))
      throw new ConflictException('此设备已打开太多对话窗口')
    if (reply.raw.destroyed || reply.raw.writableEnded) return
    const shared=active?.[1]??newWatch(session,userId,writable)
    shared.branch=branch
    const refresh=shared.bytes<0
    const watch=active && !refresh ? active[0] : randomUUID()
    reply.hijack()
    const response = reply.raw
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Accel-Buffering': 'no',
    })
    const end = () => {
      if (!shared.clients.delete(client)) return
      unregister()
      if (!shared.clients.size) {
        for (const [key,value] of device.watches) if (value===shared) {
          device.watches.delete(key)
          tell(device,{type:'unwatch',id:key})
        }
      }
      if (!response.destroyed && !response.writableEnded) response.end()
    }
    // Older hosts report an open ask_user_question in the trace but cannot relay its card.
    // Only the native question frame can authorize or carry an answer.
    const openQuestions=new Set<string>()
    let hasNativeCard=false, desktopHint=false
    function track(entry:TraceEntry) {
      if (entry.type==='turn/start' || entry.type==='turn/end') openQuestions.clear()
      if (entry.type==='tool/call' && entry.name==='ask_user_question' && entry.callId) openQuestions.add(entry.callId)
      if (entry.type==='tool/result' && entry.callId) openQuestions.delete(entry.callId)
    }
    const client={end,emit(frame:Frame,replay=false) {
      if (response.writableEnded) return
      if (response.writableLength>streamBacklog) return end()
      let outgoing:unknown=replay && frame.type==='state'?{...frame,replay:true}:frame
      if (replay && frame.type==='subagents') outgoing=replayCatalog(frame)
      if (frame.type==='snapshot') {
        const retained=(frame.retained??[]).filter(row=>cached.has(row.cacheTag)).map(row=>row.seq)
        const changed=frame.messages.flatMap(message=>{
          const cacheTag=tag(message)
          if (cached.has(cacheTag)) {retained.push(message.seq);return []}
          return [{...message,cacheTag}]
        })
        outgoing={...frame,messages:changed,retained:retained.length?retained:undefined}
      } else if(frame.type==='message') outgoing={...frame,message:{...frame.message,cacheTag:tag(frame.message)}}
      response.write('data: ' + JSON.stringify(outgoing) + '\n\n')
      if (branch) return
      const messages=frame.type==='snapshot' ? frame.messages : frame.type==='message' ? [frame.message] : []
      const ids=messages.flatMap(message=>message.wireId ? [message.wireId] : [])
      if (ids.length) {
        // Resolve server-issued receipts in a batch without blocking the conversation stream.
        const authors=authorsByFrame.get(frame)??pool.query(`SELECT p.wire_id AS "wireId",COALESCE(u.nickname,u.email) AS name,p.user_id=$4 AS own
          FROM vacp_remote_prompts p JOIN vacp_users u ON u.id=p.user_id
          WHERE p.device_route=$1 AND p.native_session=$2 AND p.wire_id=ANY($3::uuid[])`,[id,session,ids,userId])
        authorsByFrame.set(frame,authors)
        void authors.then(({rows})=>{
            if (rows.length && shared.clients.has(client) && !response.writableEnded)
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
    }}
    const unregister=registerListener({req,device,watch:shared,end,heartbeat(){
      if (response.destroyed || response.writableEnded || response.writableLength>streamBacklog) return end()
      if (!response.writableNeedDrain) response.write(': heartbeat\n\n')
    }})
    response.once('close',end)
    shared.clients.add(client)
    if (active && refresh) {
      device.watches.delete(active[0])
      tell(device,{type:'unwatch',id:active[0]})
      shared.bytes=0
      shared.answerableQuestion=undefined
    }
    response.flushHeaders()
    if (!active || refresh) {
      device.watches.set(watch,shared)
      // Always obtain a full snapshot. Each downstream has its own known tags.
      if (!tell(device,{type:'watch',id:watch,session,branch,owner:!branch && userId===device.userId,cacheScope})) shared.end()
    } else for (const frame of shared.replay) client.emit(frame,true)
  }

  @Put(':device/:session/queue')
  async steerQueued(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Param('session') session: string,
    @Body() body?: { itemId?: unknown; action?: unknown; text?: unknown }) {
    // 队列操作：steer 把仍排队（next-turn）的消息立即作为当前回合的引导输入（v1 行为不变）；
    // edit/remove 由 v2 插件的 updateQueue 扩展支持，按 queueEdit 能力位门控。
    const {device,userId} = await getDevice(req, workspace, id, session)
    if (!canOperateSession(device,userId,device.sessions.get(session))) throw new ForbiddenException('该会话仅供查看')
    const {action} = object(body)
    const mode = action===undefined ? 'steer' : action
    if (mode!=='steer' && mode!=='edit' && mode!=='remove') throw new BadRequestException('队列操作无效')
    if (!device.queueDock) throw new ConflictException('请更新 DSH 的 VACP 插件，以在队列中引导消息')
    if (mode==='steer' && !device.steer) throw new ConflictException('请更新 DSH 插件后使用运行中引导')
    if ((mode==='edit' || mode==='remove') && !device.queueEdit)
      throw new ConflictException('请更新 DSH 的 VACP 插件，以编辑或移除队列消息')
    if (typeof body?.itemId !== 'string' || !body.itemId.trim() || body.itemId.length > 200)
      throw new BadRequestException('排队消息无效')
    const text = body?.text
    if (mode==='edit' && (typeof text!=='string' || text.length<1 || text.length>32000 || !text.trim()))
      throw new BadRequestException('请输入 1 至 32000 个字符的新消息内容')
    const delivery = await new Promise<Delivery>(resolve => {
      const wireId = randomUUID()
      const timer = setTimeout(() => settle('unknown'), 8000)
      function settle(status: Delivery) {
        clearTimeout(timer)
        device.prompts.delete(wireId)
        resolve(status)
      }
      device.prompts.set(wireId, settle)
      // steer 沿用 v1 线格式（不带 action 字段），保证旧插件继续工作。
      if (!tell(device, { type: 'queue-update', id: wireId, session, itemId: body.itemId,
        ...(mode!=='steer' ? {action:mode} : {}), ...(mode==='edit' ? {text} : {}) })) settle('rejected')
    })
    if (delivery === 'rejected') throw new ConflictException(
      mode==='edit' ? 'DSH 未接受编辑，该消息可能已被处理。' :
      mode==='remove' ? 'DSH 未接受移除，该消息可能已被处理。' :
      'DSH 拒绝了引导请求，该消息可能已被处理。')
    if (mode!=='steer' && delivery === 'unknown')
      throw new HttpException('DSH 未确认队列更新，请稍后重试', HttpStatus.GATEWAY_TIMEOUT)
    return { status: delivery }
  }

  @Post(':device/:session/command')
  @HttpCode(200)
  async command(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Param('session') session: string, @Body() body?: { line?: unknown }) {
    // 斜杠命令：转发给宿主命令服务执行。前端负责判定 slash 行；服务端不拦截以 / 开头的普通消息。
    const {line} = object(body)
    if (typeof line!=='string' || !line.length || line.length>500 || !line.startsWith('/'))
      throw new BadRequestException('命令行须以 / 开头，且不超过 500 字符')
    const {device,userId} = await getDevice(req, workspace, id, session)
    if (!canOperateSession(device,userId,device.sessions.get(session))) throw new ForbiddenException('该会话仅供查看')
    if (!device.slashCommands) throw new ConflictException('请更新 DSH 的 VACP 插件，以使用斜杠命令')
    if (device.commandQueries.size>=8) throw new HttpException('客户端正忙，请稍后重试',HttpStatus.TOO_MANY_REQUESTS)
    const requestId=randomUUID()
    const result=await new Promise<unknown>(resolve=>{
      const timer=setTimeout(()=>finish(),12_000)
      function finish(value?:unknown) {
        clearTimeout(timer)
        device.commandQueries.delete(requestId)
        resolve(value)
      }
      device.commandQueries.set(requestId,{session,finish})
      if (!tell(device,{type:'command-request',id:requestId,session,line})) finish()
    })
    if (result===undefined) throw new HttpException('DSH 未返回命令结果，请稍后重试',HttpStatus.GATEWAY_TIMEOUT)
    const outcome=object(result)
    if (outcome.matched!==true) return {matched:false}
    const kind=outcome.kind==='success' || outcome.kind==='error' ? outcome.kind : undefined
    const text=typeof outcome.text==='string' && outcome.text.length ? outcome.text.slice(0,2000) : undefined
    return {matched:true,...(kind ? {kind} : {}),...(text!==undefined ? {text} : {})}
  }

  @Post(':device/:session/fork')
  @HttpCode(200)
  async fork(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Param('session') session: string, @Body() body?: { atSeq?: unknown }) {
    // 消息分叉：产生的新会话由插件的下一次 catalog 推送出现，服务端不主动建目录。
    const {atSeq} = object(body)
    if (atSeq!==undefined && (typeof atSeq!=='number' || !Number.isSafeInteger(atSeq) || atSeq<0))
      throw new BadRequestException('分叉位置无效')
    const {device} = await getDevice(req, workspace, id, session)
    if (!device.forkChat) throw new ConflictException('请更新 DSH 的 VACP 插件，以使用消息分叉')
    if (device.forkQueries.size>=8) throw new HttpException('客户端正忙，请稍后重试',HttpStatus.TOO_MANY_REQUESTS)
    const requestId=randomUUID()
    const result=await new Promise<unknown>(resolve=>{
      const timer=setTimeout(()=>finish(),15_000)
      function finish(value?:unknown) {
        clearTimeout(timer)
        device.forkQueries.delete(requestId)
        resolve(value)
      }
      device.forkQueries.set(requestId,{session,finish})
      if (!tell(device,{type:'fork-request',id:requestId,session,...(atSeq!==undefined ? {atSeq} : {})})) finish()
    })
    const forked=object(result).sessionId
    if (result===undefined) throw new HttpException('DSH 未确认分叉，请稍后重试',HttpStatus.GATEWAY_TIMEOUT)
    if (typeof forked!=='string' || !sessionId(forked)) throw new ConflictException('DSH 未确认分叉，请稍后重试')
    return {sessionId:forked}
  }

  @Post(':device/:session/cancel')
  @HttpCode(200)
  async cancel(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Param('session') session: string) {
    // 终止当前回合：排队消息保留，宿主取消后按 FIFO 继续。
    const {device,userId} = await getDevice(req, workspace, id, session)
    if (!canOperateSession(device,userId,device.sessions.get(session))) throw new ForbiddenException('该会话仅供查看')
    if (!device.stopChat) throw new ConflictException('当前 Agent 连接不支持终止处理，请更新客户端插件')
    const delivery = await new Promise<Delivery>(resolve => {
      const wireId = randomUUID()
      const timer = setTimeout(() => settle('unknown'), 8000)
      function settle(status: Delivery) {
        clearTimeout(timer)
        device.prompts.delete(wireId)
        resolve(status)
      }
      device.prompts.set(wireId, settle)
      if (!tell(device, { type: 'cancel', id: wireId, session })) settle('rejected')
    })
    if (delivery === 'rejected') throw new ConflictException('Agent 未接受终止请求，当前回合可能刚刚结束。')
    if (delivery === 'unknown') throw new HttpException('Agent 未确认终止，请观察会话状态', HttpStatus.GATEWAY_TIMEOUT)
    return { status: delivery }
  }

  @Get(':device/:session/messages/:requestId')
  async deliveryReceipt(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Param('requestId') requestId:string) {
    const {userId}=await getDevice(req,workspace,id,session)
    if (!uuid.test(requestId)) throw new BadRequestException('消息编号无效')
    const {rows}=await pool.query(
      "SELECT CASE WHEN status='pending' AND created_at<now()-interval '15 seconds' THEN 'unknown' ELSE status END AS status FROM vacp_remote_prompts WHERE workspace_id IS NOT DISTINCT FROM $1::uuid AND user_id=$2 AND id=$3 AND device_route=$4 AND native_session=$5",
      [workspace===defaultScope?null:workspace,userId,requestId,id,session])
    return {status:rows[0]?.status??'unknown'}
  }

  @Post(':device/:session/uploads')
  async upload(@Req() req:WorkspaceRequest,@Param('workspace') workspace=defaultScope,
    @Param('device') id:string,@Param('session') session:string,@Body() body:unknown) {
    const {device,userId}=await getDevice(req,workspace,id,session)
    if(!canOperateSession(device,userId,device.sessions.get(session))) throw new ForbiddenException('该会话仅供查看')
    if(!device.files || !device.largeFiles)throw new BadRequestException('请升级 DSH 插件以发送大附件')
    return stagePart([workspace===defaultScope?null:workspace,userId,JSON.stringify([id,session])],body)
  }

  @Post(':device/:session/messages')
  @HttpCode(200)
  async prompt(@Req() req: WorkspaceRequest, @Param('workspace') workspace = defaultScope,
    @Param('device') id: string, @Param('session') session: string, @Body() body?: { id?: unknown; text?: unknown; files?: unknown; mode?:unknown }) {
    const {device,userId} = await getDevice(req, workspace, id, session)
    if (!canOperateSession(device,userId,device.sessions.get(session))) throw new ForbiddenException('该会话仅供查看')
    const {label,capabilities}=chatProvider(device.plugin)
    if (typeof body?.id !== 'string' || !uuid.test(body.id) || typeof body.text !== 'string' ||
      body.text.length > capabilities.maxLength) throw new BadRequestException(label+' 消息最多 '+capabilities.maxLength+' 字符')
    const hasFiles = body.files !== undefined && !(Array.isArray(body.files) && !body.files.length)
    if (hasFiles && !device.files) throw new BadRequestException(label+' 当前连接不支持附件')
    const settings = hasFiles ? await readFileRelaySettings() : undefined
    const scope:UploadScope=[workspace===defaultScope?null:workspace,userId,JSON.stringify([id,session])]
    const files = settings ? await inTransaction(db=>resolveFiles(db,scope,body.files,settings,false)) : []
    const large=files.reduce((sum,file)=>sum+file.data.length,0)>349532
    if(!device.largeFiles && large) throw new BadRequestException('请升级 DSH 插件以发送大附件')
    if (!body.text.trim() && !files.length) throw new BadRequestException('请输入消息或添加文件')
    if (body.mode!==undefined && body.mode!=='queue' && body.mode!=='steer') throw new BadRequestException('消息发送方式无效')
    const steering=body.mode==='steer'
    if (steering && !device.steer) throw new ConflictException('请更新 DSH 插件后使用运行中引导')
    const requestId = body.id
    const fingerprint = digest(JSON.stringify(
      steering ? [id, session, body.text, files, 'steer'] : files.length ? [id, session, body.text, files] : [id, session, body.text],
    ))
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
        const timer = setTimeout(() => settle('unknown'), large?120_000:8000)
        function settle(status: Delivery) {
          clearTimeout(timer)
          device.prompts.delete(wireId)
          resolve(status)
        }
        device.prompts.set(wireId, settle)
        void sendWithFiles(device, { type: 'prompt', id:wireId, session, text: body.text,
          ...(steering ? {mode:'steer'} : {}), ...(files.length ? {files} : {}) },
          ()=>device.prompts.has(wireId) && canOperateSession(device,userId,device.sessions.get(session)))
          .then(sent=>{if(!sent)settle('rejected')},()=>settle('rejected'))
      })
    } finally {
      releaseFiles?.()
    }
    await pool.query('UPDATE vacp_remote_prompts SET status=$4 WHERE workspace_id IS NOT DISTINCT FROM $1::uuid AND user_id=$2 AND id=$3',
      [...keys, delivery])
    return { status: delivery }
  }
}
