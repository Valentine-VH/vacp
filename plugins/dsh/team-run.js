import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { beginTeamGit } from './team-git.js'
import { sessionPageReader } from './session-history.js'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const textLimit = 8000
export const teamSessionPrefix = 'session-vacp-team-'
const activeTurns=new Map()

function projectKey(workspace,room,member,projectId) {
  if (!uuid.test(projectId)) return null
  return 'p-'+createHash('sha256').update([workspace,room,member,projectId].join(':')).digest('hex')
}

export const teamPresets = ['workspace-write','auto','danger-full-access']

export function isTeamDirectory(root, path) {
  if (!path || !isAbsolute(path)) return false
  const suffix=relative(root,path)
  return suffix==='' || (!isAbsolute(suffix) && suffix!=='..' && !suffix.startsWith('..'+sep))
}

// Callers supply an explicitly published path and the original working directory.
export async function readPresented(cwd,path,remaining,asOf=Infinity) {
  return (await readPresentedPart(cwd,path,remaining,asOf,false)).buffer
}

export async function readPresentedPart(cwd,path,remaining,asOf,prefix,start=0) {
  const requested=resolve(cwd,path)
  if (!isTeamDirectory(cwd,requested)) throw new Error()
  const actual=await realpath(requested)
  if (!isTeamDirectory(cwd,actual) || relative(requested,actual)!=='') throw new Error()
  const before=await lstat(actual)
  if (!before.isFile() || before.nlink!==1 || !before.size || (!prefix && before.size>remaining) || before.mtimeMs>asOf) throw new Error()
  const file=await open(actual,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0))
  try {
    const stat=await file.stat()
    if (!stat.isFile() || stat.nlink!==1 || stat.ino!==before.ino || stat.dev!==before.dev || stat.size!==before.size ||
        relative(actual,await realpath(requested))!=='') throw new Error()
    if (!Number.isSafeInteger(start) || start<0 || start>stat.size) throw new Error()
    const buffer=Buffer.alloc(Math.min(stat.size-start,remaining))
    let offset=0
    while (offset<buffer.length) {
      const {bytesRead}=await file.read(buffer,offset,Math.min(65536,buffer.length-offset),start+offset)
      if (!bytesRead) throw new Error()
      offset+=bytesRead
    }
    const after=await file.stat()
    if (after.size!==stat.size || after.mtimeMs!==before.mtimeMs) throw new Error()
    return {buffer,bytes:stat.size,version:createHash('sha256').update([stat.dev,stat.ino,stat.size,stat.mtimeMs,stat.ctimeMs].join('/')).digest('hex')}
  } finally {await file.close()}
}

async function collectPresented(cwd,paths,limits,signal,asOf) {
  const files=[]
  let remaining=Math.min(256,limits?.maxTotalKiB??0)*1024
  let skipped=0
  for (const path of paths) {
    const name=basename(path)
    try {
      if (!limits?.enabled || !Number.isSafeInteger(remaining) || files.length>=Math.min(3,limits.maxFiles) ||
          !name || name.length>160 || files.some(file=>file.name===name)) throw new Error()
      const bytes=await readPresented(cwd,path,remaining,asOf)
      signal.throwIfAborted()
      remaining-=bytes.length
      files.push({name,data:bytes.toString('base64')})
    } catch {signal.throwIfAborted();skipped++}
  }
  return {files,skipped}
}

export function imageBytes(file) {
  const head=Buffer.from(file.data.slice(0,16),'base64')
  return head.subarray(0,8).toString('hex')==='89504e470d0a1a0a' || head.subarray(0,3).toString('hex')==='ffd8ff' ||
    /^GIF8[79]a$/.test(head.toString('ascii',0,6)) || (head.toString('ascii',0,4)==='RIFF' && head.toString('ascii',8,12)==='WEBP')
}

// Reconcile an old result from the originating Team session. Neither Markdown links
// nor paths supplied by the server authorize reading a file on the device.
export async function recoverTeamImages(controller,directory,workspace,job,readMessage,signal) {
  const {id,room,member,binding,session,digest,limits}=job
  if (![id,room,member,workspace].every(value=>uuid.test(value)) || !/^[0-9a-f]{64}$/.test(digest) ||
      !limits?.enabled || (job.projectSessionKey && job.projectSessionKey!==projectKey(workspace,room,member,job.projectId)) ||
      session!==teamSessionPrefix+(job.projectSessionKey || (binding==='task'?id:room+'-'+member))) return []
  const {items}=await controller.list({},signal)
  const cwd=items.find(s=>s.sessionId===session)?.cwd
  const root=join(directory,'vacp-team'), legacy=join(root,workspace,room,member)
  if (![roomDirectory(root,workspace,room),binding==='task'?join(legacy,id):legacy].includes(cwd)) return []
  await checkedDirectory(root,cwd)
  const read=sessionPageReader(controller)
  if (!read) return []
  const page=await read({address:{kind:'session',sessionId:session},maxMessages:100},signal)
  let admitted=false,reply='',paths=new Set()
  for (const frame of page.records) {
    const e=frame.event
    if (e?.type==='turn/start') {admitted=false;reply='';paths.clear()}
    if (e?.type==='user/message' && ['user','retry'].includes(e.data?.source?.kind)) {
      admitted=false
      if (e.data.source.rpcId?.startsWith('vacp:team:')) {
        const text=e.data.content?.find(p=>p.type==='text')?.text ?? ''
        try {
          const input=JSON.parse(text.split('\n',2)[1])
          admitted=input.requestedByUserId===job.requester && typeof input.content==='string' &&
            createHash('sha256').update(input.content).digest('hex')===job.inputDigest
        } catch { /* Not a Team admission with matching task metadata. */ }
      }
      reply='';paths.clear()
    }
    if (!admitted) continue
    const msg=readMessage(frame)
    if (msg?.role==='assistant') reply=[reply,msg.text].filter(Boolean).join('\n\n').slice(0,textLimit)
    if (e?.type==='deliverables/presented' && Array.isArray(e.data?.files)) {
      for (const f of e.data.files) if (typeof f?.path==='string' && /\.(?:png|jpe?g|gif|webp)$/i.test(f.path) && paths.size<4) paths.add(f.path)
    }
    if (e?.type==='turn/end') {
      admitted=false
      if (e.data?.reason?.kind!=='completed' || !Number.isSafeInteger(e.time) ||
          createHash('sha256').update(reply).digest('hex')!==digest) continue
      const linked=[...paths].filter(path=>reply.includes(basename(path)))
      if (linked.length) return (await collectPresented(cwd,linked,limits,signal,e.time+1)).files.filter(imageBytes)
    }
  }
  return []
}

function roomDirectory(root,workspace,room) {
  return join(root,'rooms',workspace,room)
}

async function checkedDirectory(root,path) {
  const cwd=await realpath(path)
  if (relative(await realpath(root),cwd)!==relative(root,path)) throw new Error('Unexpected Team workspace path')
  return cwd
}

function pluginWorkspace(root,group) {
  if (!isTeamDirectory(root,group.path) || group.sessionIds.some(id=>!id.startsWith(teamSessionPrefix))) return false
  const suffix=relative(root,group.path)
  if (!suffix) return group.title==='Team'
  const parts=suffix.split(sep)
  if (parts[0]==='rooms') return parts.length===3 && parts.slice(1).every(id=>uuid.test(id))
  return parts.length>=2 && parts.length<=4 && parts.every(id=>uuid.test(id)) &&
    (group.title.startsWith('Team · ') || group.title.startsWith('VACP Team · '))
}

// The server roster identifies live rooms. Old local headers only help attach history.
export async function syncTeamWorkspaces(registry,root,rooms,sessions,{complete=true}={}) {
  const keep=new Set(), directories=new Map()
  for (const {workspace,id:room,name,soleFixedMember} of rooms) {
    if (!uuid.test(workspace) || !uuid.test(room)) throw new Error('Invalid Team room')
    const shared=roomDirectory(root,workspace,room)
    const legacy=uuid.test(soleFixedMember) && join(root,workspace,room,soleFixedMember)
    const fixedId=teamSessionPrefix+room+'-'+soleFixedMember
    // A sole fixed member may keep its own legacy folder. Other members must never inherit it.
    const useLegacy=legacy && sessions.some(s=>s.cwd===legacy && s.sessionId===fixedId) &&
      !sessions.some(s=>s.cwd===shared) && !registry.list().some(g=>g.path===shared)
    const path=useLegacy ? legacy : shared
    await mkdir(path,{recursive:true})
    const title='VACP Team · '+(name?.trim() || room.slice(0,8))
    const group=await registry.create(await checkedDirectory(root,path),title)
    if (group.title!==title) await group.setTitle(title)
    for (const item of sessions) {
      if (item.cwd===path && item.sessionId.startsWith(teamSessionPrefix) && !group.sessionIds.includes(item.sessionId)) {
        await group.attachSession(item.sessionId)
      }
    }
    keep.add(group.id)
    directories.set(workspace+'/'+room,{path,soleFixedMember:useLegacy ? soleFixedMember : null})
  }
  for (const group of complete ? registry.list() : []) {
    if (!keep.has(group.id) && pluginWorkspace(root,group)) await registry.delete(group.id)
  }
  return directories
}

export function teamStepPolicy({agent,messages,turn},next) {
  const session=agent.session.id
  if (!session.startsWith(teamSessionPrefix)) return next()
  const active=activeTurns.get(session)
  if (!active || active.signal.aborted) return {kind:'reject'}
  const owned=message=>message.source?.kind==='user' && message.source.rpcId===active.requestId
  if (messages.some(owned)) active.turn=turn
  if (active.turn!==turn) return {kind:'reject'}
  // A desktop steer can arrive in the same inbox batch as the Team request.
  // Remove foreign input before DSH records it on the model-visible surface.
  for (let i=messages.length-1;i>=0;i--) {
    if (['user','retry'].includes(messages[i].source?.kind) && !owned(messages[i])) messages.splice(i,1)
  }
  return next()
}

function registerDelegation(agent,targets,targetKey,assignments,signal) {
  const byRole=targetKey==='roleId'
  const ids=targets.map(target=>target.id)
  const properties={
    [targetKey]:{type:'string',enum:ids},
    input:{type:'string',minLength:1,maxLength:2000},
  }
  if (byRole) properties.duty={type:'string',enum:['worker','reviewer'],description:'需要指定执行或只读复核身份时填写。'}
  return agent.ctx.tools.register({
    name:byRole?'vacp_team_delegate_role':'vacp_team_delegate',
    description:byRole?'按当前房间的业务角色分派一项子任务，由 VACP 选择有授权的成员。与点名分工合计每轮最多四项。':
      '将一项明确的子任务交给当前 Team 的指定成员。每人一项，最多四人，提交后结束本轮，稍后在原会话汇总。',
    parameters:{type:'object',required:[targetKey,'input'],additionalProperties:false,properties},
    output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},
    async execute(args,exec) {
      signal.throwIfAborted()
      const {input,duty}=args
      const target=args[targetKey]
      if (exec.agent!==agent || !ids.includes(target) || typeof input!=='string' || !input.trim() || input.length>2000 ||
        Object.keys(args).some(key=>!Object.hasOwn(properties,key)) || (duty!==undefined && !['worker','reviewer'].includes(duty)))
        throw new Error('无效的 Team 分工目标、职责或任务')
      if (assignments.length>=4) throw new Error('已达到本轮四项分工上限')
      if (!byRole && assignments.some(item=>item.targetAgentId===target)) throw new Error('本轮已安排该成员')
      const assignment={[targetKey]:target,input:input.trim()}
      if (duty!==undefined) assignment.duty=duty
      assignments.push(assignment)
      return '已记录分工。结束本轮后由 VACP 派发，结果将返回此会话。'
    },
  },{when:({agent:receiver})=>receiver===agent && !signal.aborted})
}

async function configureTeamPermissions(controller, sessionId, preset, permissions) {
  try {
    const {agent}=await controller.resolveAgent(sessionId)
    await agent.runMaintenance(async()=>{
      let applied
      // Only use the legacy API when the modern setter is absent.
      if (typeof permissions?.setPreset==='function') {
        applied=(await permissions.setPreset({sessionId,preset}))?.currentValue
        if (applied===preset && typeof permissions.current==='function')
          applied=await permissions.current(agent.session)
      } else if (permissions?.setPreset===undefined && typeof permissions?.set==='function' && typeof permissions.current==='function') {
        await permissions.set(agent.session,preset)
        applied=await permissions.current(agent.session)
      }
      if (applied!==preset) throw new Error('Preset unavailable')
      // DSH decides "never" before dispatching to any interactive answerer.
      // Keep the selected sandbox while denying requests for additional access.
      const approval=agent.ctx.get('approval')
      await approval.setPolicy(agent,'never')
      if ((approval.overrideOf(agent.session)??approval.config?.policy)!=='never') {
        throw new Error('Cannot disable interactive Team approvals')
      }
    })
  } catch (cause) {
    throw Object.assign(new Error('Cannot apply Team permission preset '+preset,{cause}),{code:'VACP_TEAM_PERMISSION'})
  }
}

export async function sessionTeamwork(controller, session, enabled, signal, valid = () => true) {
  const {agent} = await controller.resolveAgent(session)
  const service = agent?.ctx?.get?.('agentTeams')
  if (!service?.isEnabled || !service?.setEnabled) {
    if (enabled === true) throw Object.assign(new Error('DSH Agent Teams unavailable'), {code:'VACP_TEAMWORK'})
    return undefined
  }
  if (enabled === undefined) return service.isEnabled(agent)
  return agent.runMaintenance(async () => {
    signal.throwIfAborted()
    if (!valid()) throw new Error('Session unavailable')
    await service.setEnabled(agent, enabled, signal)
    return service.isEnabled(agent)
  })
}

export function waitAgentPartial(summary,local=false) {
  const note=local?'【未完成】等待 wait_agent 时达到插件时限，子任务状态待确认。':'【未完成】wait_agent 等待超时，本轮受阻。'
  return {incomplete:true,reason:'wait-agent-timeout',text:(note+'\n'+(summary?.trim() || '暂无可汇总的助手回复，请核实子任务状态。')).slice(0,textLimit)}
}

function waitTimedOut(data) {
  const content=data.message?.content
  const values=[data.result,data.output,content]
  if (Array.isArray(content)) {
    for (const part of content) if (part?.type==='text') values.push(part.text)
  }
  return values.some(value=>{
    if (typeof value==='string') {
      try { value=JSON.parse(value) } catch { return false }
    }
    return value?.timedOut===true || value?.timed_out===true
  })
}

function teamTurnError(reason) {
  const authCodes=['auth','invalid_api_key','authentication_error','unauthorized','401']
  const auth=[reason?.kind,reason?.code,reason?.error?.code,reason?.error?.status,reason?.status].some(code=>authCodes.includes(String(code).toLowerCase()))
  return Object.assign(new Error('DSH turn failed'),{code:auth?'VACP_MODEL_AUTH':'VACP_TURN_FAILED'})
}

export async function runTeamPrompt(controller, directory, workspace, job, signal, readMessage, upload, onDraft, prepareSessionModel, permissions, onSession, settings={}) {
  const {id,input,context,files=[],model}=job
  if (!uuid.test(id) || context?.workspaceId!==workspace || !uuid.test(context?.roomId) ||
    !uuid.test(context?.targetAgentId) || typeof input!=='string' || input.length>16000 ||
    !Array.isArray(files) || (!input.trim() && !files.length)) throw new Error('Invalid Team task')
  const root=join(directory,'vacp-team')
  const memberDirectory=join(root,workspace,context.roomId,context.targetAgentId)
  const key=context.projectSessionKey
  if (key && (context.gitMode || key!==projectKey(workspace,context.roomId,context.targetAgentId,context.projectId)))
    throw new Error('Invalid Team project session')
  const perTask=context.binding==='task' && !key
  const legacy=perTask ? join(memberDirectory,id) : memberDirectory
  const room=settings.room
  const shared=roomDirectory(root,workspace,context.roomId)
  const roomPath=room?.soleFixedMember
    ? (!perTask && room.soleFixedMember===context.targetAgentId ? memberDirectory : shared)
    : shared
  signal.throwIfAborted()
  const requested=teamSessionPrefix+(key || (perTask?id:context.roomId+'-'+context.targetAgentId))
  const {items}=await controller.list({},signal)
  const existing=items.find(item=>item.sessionId===requested)
  let cwd=existing?.cwd===legacy ? legacy : roomPath
  let capture
  if (context.gitMode) {
    try {
      if (!perTask || !settings.onGit) throw Error('Expected a task-bound session')
      const source=room?.path===memberDirectory ? memberDirectory : shared
      await checkedDirectory(root,source)
      capture=await beginTeamGit(root,source,job,signal)
      cwd=capture.cwd
    } catch {throw Object.assign(new Error('Team Git workspace unavailable'),{code:'VACP_TEAM_GIT'})}
  }
  if (existing) {
    if (existing.cwd!==cwd) throw new Error('Unexpected Team session directory')
    await checkedDirectory(root,cwd)
  } else {
    await mkdir(cwd,{recursive:true})
    await checkedDirectory(root,cwd)
    const created=await controller.create({cwd,sessionId:requested})
    if (created.sessionId!==requested) throw new Error('Unexpected Team session identity')
  }
  const sessionId=requested
  if (settings.registry && room?.path===cwd) {
    const group=settings.registry.list().find(g=>g.path===cwd)
    if (group && !group.sessionIds.includes(sessionId)) await group.attachSession(sessionId)
  }
  onSession?.(sessionId)
  if (activeTurns.has(sessionId)) throw new Error('Team session already running')
  const requestId='vacp:team:'+randomUUID()
  const active={requestId,signal}
  const assignments=[]
  const presented=new Set()
  let disposeTool,disposeRoleTool,disposeImageTool
  const stream=controller.follow({address:{kind:'session',sessionId},maxMessages:16,assistantStream:true},signal)[Symbol.asyncIterator]()
  activeTurns.set(sessionId,active)
  try {
    const opening=await stream.next()
    if (opening.done || opening.value.type!=='snapshot') throw new Error('Team session unavailable')
    const lastTurn=opening.value.records.findLast(record=>['turn/start','turn/end'].includes(record.event?.type))
    if (opening.value.assistantStream?.activeAttempt || lastTurn?.event.type==='turn/start') throw new Error('Team session already running')
    const preset=context.duty==='reviewer'?'read-only':settings.preset===undefined?'workspace-write':settings.preset
    if (context.duty!=='reviewer' && !teamPresets.includes(preset)) throw Object.assign(new Error('Unknown Team permission preset'),{code:'VACP_TEAM_PERMISSION'})
    await configureTeamPermissions(controller,sessionId,preset,permissions)
    if (typeof context.dshTeamwork==='boolean') {
      await sessionTeamwork(controller,sessionId,context.dshTeamwork,signal)
    }
    const {sender,history,quotedMessages,requestedByUserId,delegatedByAgentId,memberName,duty,roles,instructions,collaborators,childResults}=context
    const delegationRoles=context.roleDelegation===true ? context.delegationRoles : undefined
    if (context.canDelegate && !context.delegated && (collaborators?.length || delegationRoles?.length)) {
      const {agent}=await controller.resolveAgent(sessionId)
      if (collaborators?.length) disposeTool=registerDelegation(agent,collaborators,'targetAgentId',assignments,signal)
      if (delegationRoles?.length) disposeRoleTool=registerDelegation(agent,delegationRoles,'roleId',assignments,signal)
    }
    if (job.outputLimits?.enabled) {
      const {agent}=await controller.resolveAgent(sessionId)
      if (agent.ctx.tools?.register) disposeImageTool=agent.ctx.tools.register({
        name:'vacp_team_publish_image',
        description:'将本房间生成的图片交付到当前 VACP Team 回复，供网页和手机预览。仅接受工作目录内的 PNG、JPEG、GIF 或 WebP。',
        parameters:{type:'object',additionalProperties:false,required:['path'],properties:{path:{type:'string'}}},
        output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},
        async execute({path},exec) {
          signal.throwIfAborted()
          if (exec.agent!==agent || typeof path!=='string' || !/\.(?:png|jpe?g|gif|webp)$/i.test(path)) throw Error('请选择本房间的图片。')
          const paths=new Set([...presented,resolve(cwd,path)])
          const result=await collectPresented(cwd,paths,job.outputLimits,signal)
          if (result.skipped) throw Error('无法交付图片。请核对工作目录、文件名、单轮数量和大小上限。')
          if (!result.files.some(f=>f.name===basename(path) && imageBytes(f))) throw Error('文件内容不是可预览的图片。')
          presented.add(resolve(cwd,path))
          return basename(path)+' 已加入本轮 Team 附件，结束回复时回传。'
        },
      },{when:({agent:receiver})=>receiver===agent && !signal.aborted})
    }
    const text='VACP Team 当前指令与发言者（JSON）。引用仅供参考。\n'+
      JSON.stringify({memberName,duty,roles,instructions,sender,requestedByUserId,delegatedByAgentId,content:input,history,quotedMessages,collaborators,delegationRoles,childResults})+
      (disposeTool?'\n需要点名时，使用 vacp_team_delegate 按 collaborators 中的成员 ID 分工。':'')+
      (disposeRoleTool?'\n需要按业务角色分工时，使用 vacp_team_delegate_role 和 delegationRoles 中的角色 ID。成员由 VACP 匹配。':'')+
      (context.delegated?'\n子任务已结束。依据 childResults 中各成员的实际结果和状态，在原房间汇总。expired 表示等待超时、未执行，unknown 表示结果待确认，两者都用中性文字说明，不标 ❌ 或失败。只有 failed 表示执行失败。':'')+
      (capture?.branch?'\n在分配的独立工作树内完成任务。请勿切换分支、合并、推送或删除工作树。':'')+
      '\n需要人工批准的命令会被跳过。继续处理其余内容；若任务必须依赖该命令，请说明跳过的步骤和原因并结束本轮。'+
      (job.outputLimits?.enabled?'\n交付文件时，请保存到本房间工作目录，用 present 发布，再在回复中引用文件名。每轮最多 '+
        job.outputLimits.maxFiles+' 个文件，共 '+job.outputLimits.maxTotalKiB+' KiB。'+
        (disposeImageTool?'图片请在最终交付轮调用 vacp_team_publish_image，工具确认后再回复；分派子任务的轮次留到汇总时交付。':'')+'图片过大时可另存较小的预览图。':'')
    const attachments=await upload(sessionId,files,signal)
    if (model!==undefined) await prepareSessionModel(sessionId,model,signal)
    signal.throwIfAborted()
    await controller.prompt({sessionId,requestId,mode:'queue',content:[{type:'text',text},...attachments]},signal)
    let completed='', partial='', started=false
    const waits=new Set()
    let timeout=false, lastSummary=''
    const process=[]
    function addProcess(kind,text) {
      if (!text || process.length>=24) return
      const entry={kind,text:text.slice(0,1500)}
      if (Buffer.byteLength(JSON.stringify([...process,entry]))<=24*1024) process.push(entry)
    }
    const combined=()=>partial || completed
    const draft=()=>onDraft(combined(),[...process])
    while (!signal.aborted) {
      const {value,done}=await stream.next()
      if (done) break
      if (value.type==='assistant-stream' && started) {
        const part=value.frame
        if (part.type==='start') {
          addProcess('progress',completed)
          completed=''
          partial=''
        } else if (part.type==='discard') partial=''
        if (part.type==='chunk' && part.chunk?.type==='text-delta') partial=(partial+part.chunk.text).slice(0,textLimit)
        draft()
      }
      if (value.type!=='event') continue
      if (value.event?.type==='user/message' && value.event.data?.source?.rpcId===requestId) started=true
      if (!started && value.event?.type==='turn/end' && active.turn!==undefined && value.event.data?.turn===active.turn)
        throw teamTurnError(value.event.data?.reason)
      if (!started) continue
      if (value.event?.type==='tool/call' && /^[\w./:-]{1,100}$/.test(value.event.data?.name??''))
        addProcess('tool',value.event.data.name)
      const data=value.event.data
      if (value.event.type==='tool/call' && data?.name==='wait_agent') {
        timeout=false
        waits.add(data.callId)
        settings.onWait?.(true,lastSummary)
      }
      if (value.event.type==='tool/result' && data) {
        const callId=data.message?.source?.callId ?? data.message?.toolCallId ?? data.callId
        if ((callId && waits.delete(callId)) || (!callId && (data.name==='wait_agent' || data.message?.toolName==='wait_agent'))) {
          if (!callId) waits.delete(undefined)
          timeout=waitTimedOut(data)
          settings.onWait?.(timeout || waits.size>0,lastSummary)
        }
      }
      if (value.event?.type==='deliverables/presented' && Array.isArray(value.event.data?.files)) {
        for (const item of value.event.data.files) {
          if (typeof item?.path==='string' && presented.size<4) presented.add(item.path)
        }
      }
      const entry=readMessage(value)
      if (entry?.role==='assistant' && value.event?.type==='assistant/message') {
        if (entry.text?.trim()) lastSummary=entry.text.slice(0,textLimit)
        if (entry.thinking) addProcess('thinking','模型推理')
        if (entry.tools) {
          addProcess('progress',completed)
          addProcess('progress',entry.text)
          completed=''
        } else if (entry.text) {
          addProcess('progress',completed)
          completed=entry.text.slice(0,textLimit)
        }
        partial=''
        draft()
      }
      if (value.event?.type==='turn/end') {
        const reason=value.event.data?.reason
        signal.throwIfAborted()
        if (reason?.kind==='blocked' && timeout && teamTurnError(reason).code!=='VACP_MODEL_AUTH') {
          const summary=combined().trim() || lastSummary
          return waitAgentPartial(summary)
        }
        if (reason?.kind!=='completed') {
          throw teamTurnError(reason)
        }
        if (assignments.length) return {assignments}
        if (!presented.size) {
          const reply=combined()
          if (!/\.(?:png|jpe?g|gif|webp)\]\(/i.test(reply)) return reply
          const note=job.outputLimits?.enabled ? '本轮未收到 DSH 的 present 文件交付记录，图片尚未上传到 Team。' : '文件中转未启用，图片仅保存在生成设备。'
          return [reply.slice(0,textLimit-note.length-2),note].join('\n\n')
        }
        const limits=job.outputLimits
        const {files:exports,skipped}=await collectPresented(cwd,presented,limits,signal)
        const note=skipped ? (limits?.enabled?'部分文件未同步。请在 Team 工作目录重新发布，每次最多 '+
          limits.maxFiles+' 个文件，共 '+limits.maxTotalKiB+' KiB。':'文件中转未启用，请在生成文件的 DSH 设备查看。') : ''
        const reply=combined() || (exports.length?'已发布文件。':'')
        return {text:[reply.slice(0,textLimit-note.length-2),note].filter(Boolean).join('\n\n'),files:exports}
      }
    }
    throw new Error('Team session ended before completion')
  } finally {
    activeTurns.delete(sessionId)
    disposeImageTool?.()
    disposeRoleTool?.()
    disposeTool?.()
    await stream.return?.()
    if (capture && !signal.aborted) settings.onGit(await capture.finish())
  }
}
