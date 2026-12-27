import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createVacpClient } from './account-client.js'
import { isDshOwner } from './owner.js'
import { imageBytes, readPresentedPart, syncTeamWorkspaces, isTeamDirectory, sessionTeamwork, recoverTeamImages, runTeamPrompt, waitAgentPartial, teamPresets, teamSessionPrefix, teamStepPolicy } from './team-run.js'
import { sessionStats, traceEvent, argSummary } from './session-telemetry.js'
import { sessionPageReader } from './session-history.js'
import { branchAvailable, childMetrics, childRunCache, resolveSubagent, subagentFrame, subagentIndex } from './subagents.js'
import { sessionFileChanges } from './team-git.js'

const route = '/api/vacp-plugin/conversations'
const workspaceId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const gatewayProvider = id => typeof id==='string' && id.startsWith('vacp-') && workspaceId.test(id.slice(5))
const nativeId = /^[a-z0-9_-]{1,160}$/i
const defaultScope = 'default'
const ungrouped = 'ungrouped'
const chatSessionPrefix = 'session-vacp-chat-'
const grantLimit = 200
const textLimit = 48_000
const historyWireBudget = 400 * 1024
// Reserve space for tags and the envelope inside a 512 KiB connector frame.
const entryBudget = 384 * 1024
const overflowNotice = '\n\n[正文超过同步上限，请在 DSH 查看完整内容]'
function prefix(text,end) {
  if (end<text.length && end>0 && /[\uD800-\uDBFF]/.test(text[end-1])) end--
  return text.slice(0,end)
}

// Count UTF-8 *after* JSON escaping. Only oversized messages pay for the search.
function fitText(text,bytes,longText) {
  const max=longText ? entryBudget : textLimit
  if (text.length<=max && Buffer.byteLength(JSON.stringify(text))<=bytes) return text
  let lo=0,hi=Math.min(max-overflowNotice.length,text.length)
  while(lo<hi) {
    const mid=Math.ceil((lo+hi)/2)
    if(Buffer.byteLength(JSON.stringify(prefix(text,mid)+overflowNotice))<=bytes) lo=mid
    else hi=mid-1
  }
  return prefix(text,lo)+overflowNotice
}
// 会话快照默认携带的最近对话轮数；上拉翻页每页的轮数由服务端的 rounds 字段指定。
const snapshotRounds = 5
const fileLimit = 256 * 1024

function taggedMessage(entry,scope) {
  if (typeof scope!=='string' || !/^[a-f0-9]{64}$/.test(scope)) return entry
  const cacheTag=createHash('sha256').update(JSON.stringify([scope,entry])).digest('hex').slice(0,24)
  return {...entry,cacheTag}
}

function streamText(records) {
  return (records ?? []).map(record => record.type === 'text-chunks' ? record.texts.join('')
    : record.type === 'chunk' && record.chunk?.type === 'text-delta' ? record.chunk.text : '').join('')
}

// Use the admitted input, since both the desktop and VACP can queue work on one session.
export function remoteQuestionPolicy(exec, next) {
  const session = exec.agent?.session
  if (exec.name !== 'ask_user_question' || !session?.eventAt) return next()
  for (let seq = session.seq - 1; seq >= (session.inheritedEventCount ?? 0); seq--) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message') continue
    const source = event.data.source
    if (source?.kind !== 'user' && source?.kind !== 'retry') continue
    if (!source.rpcId?.startsWith('vacp:')) break
    return {kind:'deny', reason:'This request is in a VACP Team room. Present your questions and numbered options in your room reply and wait for the next instruction.'}
  }
  return next()
}

// Optional DSH services can block on a busy agent. Never let them consume
// the entire model request deadline or discard an otherwise valid catalogue.
async function boundedRead(read,ms) {
  let timer
  try {
    return await Promise.race([Promise.resolve().then(read),
      new Promise(resolve=>{timer=setTimeout(resolve,ms)})])
  } catch { return undefined }
  finally { clearTimeout(timer) }
}

async function pickerExtras(controller,session,signal,getPermissions) {
  const [projection,teamwork]=await Promise.all([
    boundedRead(()=>controller.projections({sessionId:session},signal),1500),
    boundedRead(()=>sessionTeamwork(controller,session,undefined,signal),1500),
  ])
  const current=projection?.values?.modelSelection?.next??null
  const permission=projection?.values?.permissions?.currentValue
  if (!permission) return {current,teamwork}
  const options=await boundedRead(()=>{
    const service=getPermissions?.()
    return service?.catalog().options.map(({value,name})=>({id:value,name})) ?? []
  },300)
  return {current,teamwork,permissions:{current:permission,options:options??[]}}
}

function turnOutcome(event) {
  const reason=event.data?.reason
  if (reason?.kind==='aborted' && reason.reason?.kind==='user') return {result:'stopped'}
  const code=reason?.code ?? reason?.error?.code
  if (['upstream_error','model_not_found','model_gateway_unavailable'].includes(code)) return {result:code}
  return {result:typeof reason?.kind==='string' ? reason.kind.slice(0,40) : 'unknown'}
}

function firstText(event) {
  const source = event.data?.message ?? event.data
  if (!source) return ''
  const text = (source.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('')
  return text || streamText(event.data?.stream ?? source.stream)
}

const imageName = /\.(?:png|jpe?g|gif|webp)$/i
const imageType = /^image\/(?:png|jpeg|gif|webp)$/

function attachmentParts(event) {
  if (event?.type === 'deliverables/presented') {
    return (event.data?.files ?? []).slice(0,12).flatMap((file,index)=>
      typeof file?.path === 'string' && file.path ? [{index,name:basename(file.path),bytes:0,path:file.path,
        image:imageName.test(file.path),download:true}] : [])
  }
  if (!event || !['user/message','assistant/message'].includes(event.type) ||
      (event.type==='user/message' && event.data?.source?.kind!=='user')) return []
  const source=event.data?.message ?? event.data
  return (source?.content ?? []).slice(0,12).flatMap((part,index)=>{
    const ref=part.attachment
    if (!ref) return []
    const image=part.type==='image' && imageType.test(ref.mediaType)
    if (!image && part.type!=='file') return []
    return [{index,name:ref.name??(image?'图片':'附件'),bytes:ref.bytes,ref,image,download:event.type==='assistant/message'}]
  })
}

// 逐回合 token 用量：仅保留白名单内的安全非负整数，缺省字段静默丢弃。
function usageOf(usage) {
  if (!usage || typeof usage!=='object') return
  const picked={}
  for (const key of ['inputTokens','outputTokens','reasoningTokens','cacheReadTokens','cacheWriteTokens']) {
    const value=usage[key]
    if (Number.isSafeInteger(value) && value>=0) picked[key]=value
  }
  return Object.keys(picked).length ? picked : undefined
}

function message(record, child, longText) {
  const event = record?.event
  if (event?.type==='turn/end' && event.data?.reason?.kind==='max-tokens') {
    return {seq:event.seq,role:'assistant',turn:event.data.turn,text:'',outputLimited:true}
  }
  if (!event || !['user/message', 'assistant/message','deliverables/presented'].includes(event.type)) return
  const delegated = child && event.type === 'user/message' && event.data?.source?.kind === 'agent-message'
  if (event.type === 'user/message' && event.data?.source?.kind !== 'user' && !delegated) return
  const source = event.data?.message ?? event.data
  // The native relay wraps the actual task in an attribution and delivery instructions.
  const text = delegated ? (source.content ?? []).filter(part=>part.type==='text').map(part=>part.text)
    .filter((part,i,parts)=>!(i===0 && /^Agent .+ sent a message: $/.test(part)) &&
      !(i===parts.length-1 && part.startsWith('Your final answer is delivered automatically if your parent')))
    .join('') : firstText(event)
  const files = child ? [] : attachmentParts(event).map(({index,name,bytes,image,download})=>({
    name,bytes,...(image ? {image:index} : {}),...(download ? {file:index} : {}),
  }))
  const tools = source?.content?.some(part=>part.type==='tool-call') === true
  const thinking = source?.content?.some(part=>part.type==='reasoning') === true
  if (!text && !files.length && !tools && !thinking) return
  // 协议 v2：assistant 消息补充推理正文、工具调用摘要与逐回合用量（均为可选增量字段）。
  const assistant = event.type !== 'user/message'
  const reasoning = assistant ? (source?.content ?? []).filter(part=>part.type==='reasoning')
    .map(part=>typeof part.text==='string'?part.text:'').join('').slice(0,16000) : ''
  const toolCalls = assistant ? (source?.content ?? [])
    .filter(part=>part.type==='tool-call' && typeof part?.name==='string').slice(0,16).map(part=>{
      const detail=argSummary(part.arguments)
      return {name:part.name,...(detail?{detail}:{})}
    }) : []
  const usage = assistant ? usageOf(event.data?.usage) : undefined
  const rpcId = event.data?.source?.rpcId
  const wireId = !child && event.type === 'user/message' && typeof rpcId === 'string' &&
    /^vacp:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(rpcId) ? rpcId.slice(5) : undefined
  const entry={ seq: event.seq, role: event.type === 'user/message' ? 'user' : 'assistant', text:'',
    turn:event.data?.turn, tools, thinking,
    ...(wireId ? { wireId } : {}),
    ...(files.length ? { files } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    ...(usage ? { usage } : {}) }
  // Keep a complete entry pageable even for pathological host metadata.
  if (Buffer.byteLength(JSON.stringify(entry))>entryBudget-4096) {
    delete entry.files
    delete entry.toolCalls
  }
  entry.text=fitText(text,entryBudget-Buffer.byteLength(JSON.stringify(entry)),longText)
  return entry
}

function transcriptPage(records,limit,child,longText) {
  let budget=historyWireBudget
  const messages=[]
  for (let index=records.length-1;index>=0;index--) {
    const entry=message(records[index],child,longText)
    if (!entry) continue
    budget-=Buffer.byteLength(JSON.stringify(entry))+1
    if (budget<0 || messages.length===limit) {
      return {messages:messages.reverse(),before:messages[0]?.seq,trimmed:true}
    }
    messages.push(entry)
  }
  return {messages:messages.reverse(),before:records[0]?.event?.seq,trimmed:false}
}

// 以「轮」裁剪消息页：一轮从一条用户消息开始到下一条用户消息前为止。
// 保留最近 count 轮；用户消息不足 count 轮时整页保留。trimmed 表示前面还有被裁掉的内容。
function trimToRounds(messages,count) {
  let start=-1
  for (let index=messages.length-1,seen=0;index>=0;index--) {
    if (messages[index].role!=='user') continue
    if (++seen===count) { start=index; break }
  }
  if (start<=0) return {messages,before:messages[0]?.seq,trimmed:false}
  return {messages:messages.slice(start),before:messages[start].seq,trimmed:true}
}

// Reuse the bounded status read. Nothing from reasoning, tool input, system
// messages or attachment contents belongs in the list or in the outcome cache.
export function chatPreview(records) {
  const replies=[]
  let preview,lastSeq
  for (const {event} of records) {
    if (!event || !Number.isSafeInteger(event.seq)) continue
    const assistant=event.type==='assistant/message'
    if (!assistant && !(event.type==='user/message' && event.data?.source?.kind==='user')) continue
    const text=firstText(event).trim().replace(/\s+/g,' ')
    if (!text && !attachmentParts(event).length) continue
    preview=text ? Array.from(text.slice(0,240)).slice(0,120).join('') : '[附件]'
    lastSeq=event.seq
    if (assistant) replies.push(event.seq)
  }
  return preview ? {preview,lastSeq,replySeqs:replies.slice(-8)} : undefined
}

function sessionTitle(item) {
  const title = item.projections?.values?.title
  if (typeof title === 'string' && title.trim()) return title.trim().slice(0, 160)
  // DSH seeds the initial workspace with a blank session. Its ID is for routing only.
  return item.blank === false || item.running === true ? '未命名会话' : '新会话'
}

export function availableSessions(items,teamRoot) {
  const sessions=new Map(items.map(item=>[item.sessionId,item]))
  const teamDirectory=/(?:^|[\\/])vacp-team[\\/](?:rooms[\\/]|[\da-f-]{36}[\\/])[\da-f-]{36}[\\/][\da-f-]{36}(?:[\\/]|$)/i
  function ownedByTeam(item) {
    const visited=new Set()
    while (item) {
      if (item.sessionId.toLowerCase().startsWith(teamSessionPrefix) || teamDirectory.test(item.cwd??'') ||
        (teamRoot && isTeamDirectory(teamRoot,item.cwd)) ||
        item.parentSessionId?.toLowerCase().startsWith(teamSessionPrefix)) return true
      if (visited.has(item.sessionId)) return true
      visited.add(item.sessionId)
      item=sessions.get(item.parentSessionId)
    }
    return false
  }
  return items.filter(item => !item.origin && item.formatStatus !== 'migration-required' &&
    nativeId.test(item.sessionId) && !ownedByTeam(item))
    .map(item => ({
      id: item.sessionId,
      title: sessionTitle(item),
      ...(item.blank===true && !item.running && !String(item.projections?.values?.title??'').trim() ? {blank:true} : {}),
      updatedAt: item.updatedAt,
      // 宿主 list 快照自带 Agent 运行态，供 VACP 会话列表显示「执行中」蓝点。
      running: item.running === true,
    }))
}

// One inbox per connection. Never submit a partially delivered attachment.
export function attachmentInbox() {
  const transfers=new Map()
  const maxEncoded=4*Math.ceil(20*1024*1024/3)+8
  let pending=0
  function remove(key) {
    const entry=transfers.get(key)
    if(!entry)return
    clearTimeout(entry.timer)
    pending-=entry.size
    transfers.delete(key)
  }
  function receive(msg) {
    const {transfer:key,sequence,index,data}=msg
    if(typeof key!=='string'||key.length>64)throw new Error('invalid attachment transfer')
    let entry=transfers.get(key)
    if(msg.type==='upload-part') {
      if(!entry) {
        if(transfers.size>=16)throw new Error('too many uploads')
        entry={sequence:0,size:0,parts:[[],[],[]],timer:setTimeout(()=>remove(key),125000)}
        transfers.set(key,entry)
      }
      if(sequence!==entry.sequence++ || !Number.isInteger(index)||index<0||index>2 ||
        typeof data!=='string'||!data.length||data.length>192*1024||
        entry.size+data.length>maxEncoded||pending+data.length>4*maxEncoded)throw new Error('invalid attachment part')
      pending+=data.length
      entry.size+=data.length
      entry.parts[index].push(data)
      return
    }
    if(!entry || sequence!==entry.sequence || !Array.isArray(msg.files) || !msg.files.length || msg.files.length>3)
      throw new Error('incomplete upload')
    remove(key)
    msg.files=msg.files.map(({name,length},i)=>{
      const data=entry.parts[i].join('')
      if(!data || data.length!==length)throw new Error('incomplete attachment')
      return {name,data}
    })
  }
  return {receive,clear(){for(const key of transfers.keys())remove(key)}}
}

async function sessionFiles(fileUploads,sessionId,files,signal,valid) {
  if (files.length>3) throw new Error('too many files')
  let total=0
  const content=[]
  for (const file of files) {
    signal.throwIfAborted()
    if (!valid()) throw new Error('session unavailable')
    if (typeof file?.name!=='string' || typeof file.data!=='string' || file.name.length>160 ||
      file.data.length>4*Math.ceil(20*1024*1024/3)) throw new Error('invalid file')
    const bytes=Buffer.from(file.data,'base64')
    total+=bytes.length
    if (!bytes.length || total>20*1024*1024 || bytes.toString('base64')!==file.data) throw new Error('invalid file')
    const {receiptId}=await fileUploads.uploadStream({
      sessionId,name:file.name,signal,data:(async function*(){
        for(let offset=0;offset<bytes.length;offset+=fileLimit){
          signal.throwIfAborted()
          yield bytes.subarray(offset,offset+fileLimit)
        }
      })(),
    })
    content.push({type:'file',receiptId})
  }
  if (!valid()) throw new Error('session unavailable')
  return content
}

// Owned by one authenticated workspace link, never shared across accounts or written to disk.
function teamResultOutbox() {
  const ttl=10*60_000, wireLimit=512*1024
  const pending=new Map(), seen=new Map()
  const keyOf=({id,lease})=>JSON.stringify([id,lease])
  let order=0
  function forget(key) {
    clearTimeout(pending.get(key)?.expiry)
    pending.delete(key)
  }
  return {
    start(job) {
      const key=keyOf(job)
      if (pending.has(key) || seen.get(key)>Date.now()) return false
      // Remember just the lease after ACK, so a repeated prompt cannot start a second turn.
      if (seen.size>=64) seen.delete(seen.keys().next().value)
      seen.set(key,Date.now()+ttl)
      return true
    },
    queue(result) {
      const key=keyOf(result)
      let body=JSON.stringify(result)
      if (Buffer.byteLength(body)>wireLimit && result.git) {
        // Large attachments and a multibyte diff can exceed the server's single-frame limit.
        const git={...result.git,truncated:true,files:result.git.files.map(({name,status})=>({name,status}))}
        body=JSON.stringify({...result,git})
      }
      const bytes=Buffer.byteLength(body)
      if (bytes>wireLimit) return
      if (pending.size>=16) forget(pending.keys().next().value)
      const expiry=setTimeout(()=>forget(key),ttl)
      expiry.unref?.()
      pending.set(key,{body,bytes,expiry,order:0})
    },
    ack(msg) { forget(keyOf(msg)) },
    get size() { return pending.size },
    flush(connection,retry) {
      // Give unsent and least recently sent frames priority. A slow socket waits for
      // the next ACK or heartbeat instead of triggering the chat sender's close path.
      let used=connection.bufferedAmount
      for (const entry of [...pending.values()].sort((a,b)=>a.order-b.order)) {
        if ((!retry && entry.order) || connection.readyState!==WebSocket.OPEN) break
        if (used && used+entry.bytes>wireLimit-32*1024) break
        entry.order=++order
        try { connection.send(entry.body) } catch { break }
        used+=entry.bytes
      }
    },
    clear() {
      for (const key of pending.keys()) forget(key)
      seen.clear()
    },
  }
}

export function connectDshChannel(controller, fileUploads, account, id, shares, isAvailable, instance, teamDirectory, canCreate, createSession, listGroups, prepareSessionModel, getPermissions, allowLocalResources, questions, teamControl, chatControl, renameSession, archiveSession, commandsService, workspaceModels, requestOutcome, children) {
  const url = new URL('/api/v1/dsh-connector/ws', account.address)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  let socket
  let timer
  let heartbeat
  let attempts = 0
  let disposed = false
  let online = false
  const teamRuns=new Map()
  const timedOutJobs=new Map()
  let outbox, catalogueReady=false
  function resetOutbox(enabled) {
    for (const entry of timedOutJobs.values()) clearTimeout(entry.expiry)
    timedOutJobs.clear()
    outbox?.clear()
    outbox=enabled ? teamResultOutbox() : undefined
  }
  async function flushResults(connection,retry=false) {
    const current=outbox
    if (!current?.size || !catalogueReady || !online || disposed || socket!==connection) return
    let allowed
    try { allowed=await allowLocalResources(id) } catch { return }
    if (!online || disposed || socket!==connection || current!==outbox) return
    if (!allowed || (teamControl && !teamControl.read().enabled)) return resetOutbox(true)
    current.flush(connection,retry)
  }
  let supportsPages = false
  let longText = false
  let lastCatalogue
  let publishing = Promise.resolve()
  const watches = new Map()
  const subagents = Boolean(children && controller.projections && sessionPageReader(controller))
  const modelController = workspaceModels?.modelController
  const modelPicker = typeof modelController?.catalog==='function' &&
    typeof controller.projections==='function' && typeof controller.selectModel==='function'
  const allowed = session => typeof session==='string' && !session.toLowerCase().startsWith(teamSessionPrefix) && shares().has(session) && isAvailable(session)

  async function drain(connection,signal) {
    const deadline=Date.now()+8000
    while (connection.bufferedAmount>96*1024) {
      if (connection!==socket || connection.readyState!==WebSocket.OPEN || Date.now()>=deadline)
        throw Error('DSH 同步连接繁忙')
      await delay(20,undefined,{signal})
    }
  }
  function send(msg) {
    if (socket?.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount >= 512 * 1024) { socket.close(); return }
    socket.send(JSON.stringify(msg))
  }

  function publish() {
    const connection = socket
    const queued = publishing.then(async () => {
      if (!online || connection!==socket) return
      const sessions = [...shares().values()].filter(entry => allowed(entry.id))
        // 待回答（黄点）：问题桥里挂着的会话存在未决问题卡。
        .map(entry => {
          const card=questions.get(entry.id)?.card
          return {...entry,question:Boolean(card),...(card?{questionAccess:card.desktopOnly?'desktop':card.ownerOnly?'owner':'operate'}:{})}
        })
      const canCreateNow = canCreate(ungrouped)
      const groups = listGroups()
      const teamSettings = teamControl?.read()
      const chatSettings = chatControl?.read()
      const snapshot = JSON.stringify([canCreateNow,groups,sessions,teamSettings,chatSettings])
      if (lastCatalogue===snapshot) return
      lastCatalogue = snapshot
      if (!supportsPages || sessions.length<=200) {
        send({type:'catalog',canCreate:canCreateNow,groups,sessions:sessions.slice(0,200),teamSettings,chatSettings})
        return
      }
      for (let offset=0; offset<sessions.length; offset+=200) {
        const deadline=Date.now()+8_000
        while (connection.bufferedAmount>128*1024 && Date.now()<deadline && connection.readyState===WebSocket.OPEN) {
          await delay(20)
        }
        if (!online || connection!==socket) return
        send({type:'catalog',paged:true,first:offset===0,last:offset+200>=sessions.length,
          canCreate:canCreateNow,teamSettings,chatSettings,...(offset===0 ? {groups} : {}),sessions:sessions.slice(offset,offset+200)})
      }
    })
    publishing = queued.catch(() => connection?.close())
    return publishing
  }

  async function create({id,group}, connection) {
    let status = 'rejected'
    if (workspaceId.test(id) && canCreate(group)) {
      try {
        await createSession(id, group, () => !disposed && socket===connection && online && canCreate(group))
        status = 'created'
      } catch {
        // The local authorization screen retains control of scope and session grants.
      }
    }
    if (socket===connection && !disposed) {
      await publish()
      if (socket===connection && !disposed) send({ type:'create-result',id,status })
    }
  }

  async function follow({ id, session, owner, cacheScope, known, branch }, connection) {
    const child=branch!==undefined
    const cached=new Set(Array.isArray(known) ? known.slice(0,32) : [])
    const abort = new AbortController()
    const watch={ abort, session, child, owner:!child && owner===true }
    watches.set(id,watch)
    let target, catalog=[], lastAgents, ready=false
    const accessible=()=>!child || target && branchAvailable(session,target.path,children(),isAvailable)
    const runs=subagents && childRunCache(controller,abort.signal,()=>publishAgents(),key=>
      allowed(session) && accessible() && isAvailable(key) && children().get(key)?.parent===target.id &&
      catalog.some(entry=>entry?.id===key && entry.mode!=='external'))
    const emit = frame => {
      if (!abort.signal.aborted && socket === connection && allowed(session) &&
          (frame.type==='subagent-unavailable' || accessible())) send({ type: 'frame', id, frame })
    }
    async function emitText(text) {
      while(text) {
        if (connection.bufferedAmount>96*1024) await drain(connection,abort.signal)
        if (abort.signal.aborted || connection!==socket || !allowed(session)) return
        const part=prefix(text,textLimit)
        emit({type:'draft',text:part})
        text=text.slice(part.length)
      }
    }
    function publishAgents(changedParent) {
      if (!subagents || !ready || abort.signal.aborted) return
      if (changedParent && changedParent!==target.id && changedParent!==target.address.parentSessionId) return
      if (!accessible()) {
        emit({type:'subagent-unavailable'})
        abort.abort()
        send({type:'watch-ended',id})
        return
      }
      const frame=subagentFrame(catalog,target,children(),isAvailable,runs)
      const fingerprint=JSON.stringify(frame)
      if (lastAgents!==fingerprint) emit({...frame,measuredAt:Date.now()})
      lastAgents=fingerprint
    }
    watch.publishAgents=publishAgents
    let statsTimer, readingStats=false, statsDirty=false, lastStats, thinking=false
    function publishStats(values, trace) {
      if (Array.isArray(values?.subagentCatalog)) catalog=values.subagentCatalog
      publishAgents()
      const stats=sessionStats(values)
      const fingerprint=JSON.stringify(stats)
      if (trace || fingerprint!==lastStats) emit({type:'telemetry',stats,trace})
      lastStats=fingerprint
    }
    function refreshStats() {
      statsDirty=true
      if (readingStats || statsTimer || abort.signal.aborted) return
      statsTimer=setTimeout(async()=>{
        statsTimer=undefined
        readingStats=true
        statsDirty=false
        try {
          const projection=await controller.projections({sessionId:target.id},abort.signal)
          if (projection?.values) publishStats(projection.values)
        } catch {
          // Keep the last reported reading when the host cannot read projections.
        } finally {
          readingStats=false
          if (statsDirty) refreshStats()
        }
      },150)
    }
    // 排队条（DSH QueueDock 的远端投影）：从宿主被动状态读取 next-turn 队列，
    // 在快照与收件箱/回合事件后刷新，变化时推送一条 queue 帧给 VACP。
    const queueReadable = !child && typeof controller.state==='function' && typeof controller.updateQueue==='function'
    let queueTimer, readingQueue=false, queueDirty=false, lastQueue
    function publishQueue(items) {
      const fingerprint=JSON.stringify(items)
      if (fingerprint===lastQueue) return
      lastQueue=fingerprint
      emit({type:'queue',items})
    }
    function refreshQueue() {
      if (!queueReadable) return
      queueDirty=true
      if (readingQueue || queueTimer || abort.signal.aborted) return
      queueTimer=setTimeout(async()=>{
        queueTimer=undefined
        readingQueue=true
        queueDirty=false
        try {
          const state=await controller.state({sessionId:session},abort.signal)
          if (!Array.isArray(state?.queue)) return
          publishQueue(state.queue.flatMap(item=>{
            const text=(item.content ?? []).filter(part=>part?.type==='text').map(part=>part.text).join('').slice(0,32000)
            return typeof item?.id==='string' ? [{id:item.id,text,
              placement:item.placement==='steering' || item.placement==='context' ? item.placement : 'queued'}] : []
          }))
        } catch {
          // The previous queue view stays until the host state becomes readable again.
        } finally {
          readingQueue=false
          if (queueDirty) refreshQueue()
        }
      },120)
    }
    try {
      target=child ? subagents && await resolveSubagent(controller,session,branch,children(),isAvailable,abort.signal)
        : {id:session,address:{kind:'session',sessionId:session}}
      if (!target || !accessible()) return emit({type:'subagent-unavailable'})
      if (abort.signal.aborted || !allowed(session)) return
      for await (const frame of controller.follow({
        address: target.address, maxMessages: longText ? 48 : 24, assistantStream: true,
      }, abort.signal)) {
        if (connection.bufferedAmount>96*1024) await drain(connection,abort.signal)
        if (frame.type === 'snapshot') {
          // A fork may include earlier messages and tools inherited from the parent.
          const records=child ? frame.records.filter(record=>record.event.seq>target.start) : frame.records
          const latestTurn = records.findLast(record => ['turn/start', 'turn/end'].includes(record.event?.type))
          const attempt = frame.assistantStream?.activeAttempt
          thinking=attempt?.stream?.some(item=>item.type==='reasoning-chunks' ||
            (item.type==='chunk' && item.chunk?.type==='reasoning-delta'))===true
          const fullDraft=fitText(streamText(attempt?.stream),entryBudget,longText)
          // 快照只带最近 5 轮对话；更早的内容由 Web/App 上拉时按轮向宿主补取。
          const page=transcriptPage(records,longText ? 48 : 24,child,longText)
          const tail=trimToRounds(page.messages,snapshotRounds)
          const retained=[]
          const messages=tail.messages.map(entry=>taggedMessage(entry,cacheScope)).filter(entry=>{
            if (!entry.cacheTag || !cached.has(entry.cacheTag)) return true
            retained.push({seq:entry.seq,cacheTag:entry.cacheTag})
            return false
          })
          ready=true
          lastAgents=undefined
          // A reconnect must replay the missing suffix before accepting new deltas.
          const draft=fullDraft.length<=textLimit &&
            Buffer.byteLength(JSON.stringify(messages))+Buffer.byteLength(JSON.stringify(fullDraft))<=historyWireBudget
            ? fullDraft : ''
          emit({ type: 'snapshot', messages,draft,...(retained.length?{retained}:{}),
            ...(child && (tail.trimmed || page.trimmed || frame.hasMore && records[0]?.event.seq>target.start+1)
              ? {before:tail.trimmed ? tail.before : page.before} : {}),
            thinking,
            running: Boolean(attempt) || (child ? children().get(target.id)?.running : latestTurn?.event.type === 'turn/start'),
            ...(latestTurn?.event.type==='turn/end' ? turnOutcome(latestTurn.event) : {}) })
          if (!draft && fullDraft) await emitText(fullDraft)
          if (!child) {
            emit(questionFrame(questions.get(session)?.card,owner))
            if (commandsService) void pushCommands(watches.get(id))
            emit({type:'model',current:frame.projections?.values?.modelSelection?.next??null})
            const permission=frame.projections?.values?.permissions?.currentValue
            if (permission) emit({type:'permission',current:permission})
          }
          publishStats(frame.projections?.values,records.map(record=>traceEvent(record.event)).filter(Boolean).slice(-80))
          refreshQueue()
        } else if (frame.type === 'event') {
          if (child && frame.event.seq<=target.start) continue
          if (frame.event?.type==='subagent/catalog') refreshStats()
          const trace=traceEvent(frame.event)
          if (trace) {
            emit({type:'trace',entry:trace})
            refreshStats()
          }
          const entry = message(frame,child,longText)
          if (entry) emit({ type: 'message', message: taggedMessage(entry,cacheScope) })
          // 队列只在收件箱增删与回合边界后重读；投递中的引导不需要新帧。
          if (['agent/inbox/spliced','user/message','turn/start','turn/end'].includes(frame.event?.type)) refreshQueue()
          if (frame.event?.type === 'turn/start') emit({ type: 'activity' })
          if (frame.event?.type === 'turn/end') {
            emit({ type: 'state', ...turnOutcome(frame.event) })
          }
          if (child) continue
          if (frame.event?.type==='model/selection') emit({type:'model',current:frame.event.data})
          if (frame.event?.type==='request/header') {
            const projection=await controller.projections({sessionId:session},abort.signal).catch(()=>null)
            if (projection) emit({type:'model',current:projection.values?.modelSelection?.next??null})
          }
          if (['permission/preset','sandbox/mode','approval/policy'].includes(frame.event?.type)) {
            const projection=await controller.projections({sessionId:session},abort.signal).catch(()=>null)
            const permission=projection?.values?.permissions?.currentValue
            if (permission) emit({type:'permission',current:permission})
          }
        } else if (frame.type === 'assistant-stream') {
          const part = frame.frame
          if (part.type === 'start') emit({ type: 'activity' })
          if (part.type === 'chunk' && part.chunk?.type === 'text-delta') {
            await emitText(part.chunk.text)
          } else if (part.type==='chunk' && part.chunk?.type==='reasoning-delta') {
            // 协议 v2：除 thinking 翻转外，把推理增量作为独立 draft 流推送（截断 48000）。
            if (!thinking) {
              thinking=true
              emit({type:'draft',thinking:true})
            }
            if (typeof part.chunk.text==='string' && part.chunk.text) emit({type:'draft',reasoning:part.chunk.text.slice(0,48000)})
          } else if (part.type !== 'chunk') {
            thinking=false
            emit({ type: 'draft', reset: true })
          }
        }
      }
    } catch {
      if (child && !ready) emit({type:'subagent-unavailable'})
      // VACP will reopen an authorized stream with a fresh native history snapshot.
    } finally {
      const notifyEnd=!abort.signal.aborted && socket===connection
      abort.abort()
      clearTimeout(statsTimer)
      clearTimeout(queueTimer)
      watches.delete(id)
      if (notifyEnd) send({ type: 'watch-ended', id })
    }
  }

  // One backwards history page for the web/app transcript. `before` is the exclusive
  // upper seq bound (the oldest seq the viewer already holds); the reply carries the
  // next page cursor so the server can keep paging without exposing host internals.
  // `rounds`（v3）：按「轮」取数——一轮从用户消息开始；旧服务端不带该字段时仍按消息条数计页。
  async function historyPage({id,session,before,after,limit,rounds,cacheScope,branch},connection) {
    const child=branch!==undefined
    const signal=AbortSignal.timeout(9000)
    const valid=()=>!signal.aborted && !disposed && socket===connection && online && allowed(session)
    if (!valid()) return
    let page,target
    try {
      target=child ? subagents && await resolveSubagent(controller,session,branch,children(),isAvailable,signal)
        : {address:{kind:'session',sessionId:session}}
      if (!target) return send({type:'history-response',id,session,branch,unavailable:true})
      if (!valid()) return
      const byRounds=Number.isSafeInteger(rounds) && rounds>=1 && rounds<=12
      const max=byRounds ? 48 : Number.isSafeInteger(limit) && limit>=1 && limit<=48 ? limit : 24
      const read=sessionPageReader(controller)
      if (!read) return send({type:'history-response',id,session,branch,unsupported:true})
      page=await read({address:target.address,
        ...(Number.isSafeInteger(before) && before>=0 ? {beforeSeq:before} : {}),maxMessages:max},signal)
    } catch {
      return // Transient host failure: VACP surfaces a gateway timeout and the next pull-up retries.
    }
    if (!valid() || !Array.isArray(page?.records)) return
    if (child && !branchAvailable(session,target.path,children(),isAvailable))
      return send({type:'history-response',id,session,branch,unavailable:true})
    const records=child ? page.records.filter(record=>record.event.seq>target.start) : page.records
    const base=transcriptPage(records,96,child,longText)
    const portion=Number.isSafeInteger(rounds) && rounds>=1 && rounds<=12
      ? trimToRounds(base.messages,rounds) : base
    const next=portion.trimmed ? portion.before : base.before
    if (connection.bufferedAmount>96*1024) {
      try {await drain(connection,signal)} catch {return}
      if (!valid() || child && !branchAvailable(session,target.path,children(),isAvailable)) return
    }
    send({type:'history-response',id,session,branch,
      messages:portion.messages.filter(entry=>!Number.isSafeInteger(after) || entry.seq>after).map(entry=>taggedMessage(entry,cacheScope)),
      hasMore:portion.trimmed || base.trimmed || page.hasMore===true && records.length>0 && (!child || records[0].event.seq>target.start+1),
      ...(Number.isSafeInteger(next) ? {before:next} : {})})
  }

  const canReadChanges=session=>allowLocalResources(id,session)
  async function modelRequest({id,session,selection,permission,teamwork,image,file,rename,archive,owner,changes},connection) {
    const signal=AbortSignal.timeout(9000)
    const valid=()=>!signal.aborted && !disposed && socket===connection && online && allowed(session)
    if (!valid()) return
    if (archive===true && owner===true && archiveSession) {
      const archived=await archiveSession(session,valid).catch(()=>false)
      if (socket===connection && online && !disposed) {
        send({type:'model-response',id,result:{archived}})
        await publish()
      }
      return
    }
    let result=null
    try {
      if (changes===true) {
        const read=sessionPageReader(controller)
        if (read && owner===true && await canReadChanges(session) && valid()) {
          const page=await read({address:{kind:'session',sessionId:session},maxMessages:100},signal)
          if (await canReadChanges(session)) result=sessionFileChanges(page)
        }
      } else if (rename!==undefined) {
        if (typeof rename==='string' && rename.trim() && rename.trim().length<=80 && !/[\u0000-\u001f\u007f]/.test(rename) && renameSession) {
          result=await renameSession(session,rename.trim(),valid)
          await publish()
        }
      } else if (image || file) {
        const {seq,index,maxBytes}=file ?? image
        if (!Number.isSafeInteger(seq) || seq<0 || !Number.isInteger(index) || index<0 || index>=12 ||
            !Number.isSafeInteger(maxBytes) || maxBytes<1 || maxBytes>fileLimit) return
        const readHistory=sessionPageReader(controller)
        if (!readHistory) return send({type:'model-response',id,result:null})
        const {records}=await readHistory({address:{kind:'session',sessionId:session},throughSeq:seq,maxMessages:1},signal)
        const event=records.find(record=>record.event?.seq===seq)?.event
        const part=attachmentParts(event).find(item=>item.index===index && (file ? item.download : item.image))
        let data, totalBytes
        if (file?.info && part?.ref && valid()) result={name:part.name,bytes:part.bytes}
        else if (part?.ref && part.bytes<=maxBytes && valid()) {
          const stored=await controller.attachment({sessionId:session,attachment:part.ref},signal)
          data=stored.data
        } else if (part?.path && Number.isSafeInteger(event.time) && valid()) {
          const {items}=await controller.list({},signal)
          const cwd=items.find(item=>item.sessionId===session)?.cwd
          if (cwd && isAbsolute(cwd) && valid()) {
            const prefix=file?.preview===true && /\.(?:txt|md|json|csv|tsv|log|ya?ml)$/i.test(part.name)
            const chunk=file?.offset!==undefined
            const read=await readPresentedPart(cwd,part.path,file?.info?0:prefix?Math.min(65536,maxBytes):maxBytes,event.time+1,prefix || file?.info===true || chunk,file?.offset??0)
            if(file?.info)result={name:part.name,bytes:read.bytes,version:read.version}
            else if(chunk)result=file.version===read.version ? {name:part.name,data:read.buffer.toString('base64')} : null
            else data=read.buffer.toString('base64')
            if(prefix)totalBytes=read.bytes
          }
        }
        if (typeof data==='string' && data.length<=Math.ceil(maxBytes/3)*4)
          result=file ? {name:part.name,data,...(totalBytes===undefined?{}:{bytes:totalBytes})} : imageBytes({data}) ? data : null
      } else if (typeof teamwork==='boolean') {
        result={teamwork:await sessionTeamwork(controller,session,teamwork,signal,valid)}
      } else if (permission!==undefined) {
        const service=getPermissions()
        const preset=permission?.preset
        const permitted=()=>permission?.member!==true ||
          listGroups().some(group=>group.workspaceShared && group.membersCanChangePermissions &&
            shares().get(session)?.groups.includes(group.id))
        if (permitted() && service?.catalog().options.some(option=>option.value===preset) &&
          (preset!=='danger-full-access' || permission.confirmed===true)) {
          const resolved=await controller.resolveAgent(session)
          if (!valid() || !resolved.agent) return
          result=await resolved.agent.runMaintenance(async()=>{
            if (!valid() || !permitted()) return null
            return {current:service.setPreset({sessionId:session,preset}).currentValue}
          })
        }
      } else if (modelPicker) {
        // A gateway outage must not prevent picking native models or reading permissions.
        const gatewaySelection=gatewayProvider(selection?.provider)
        const reading=selection===undefined
        const extras=reading ? pickerExtras(controller,session,signal,getPermissions) : undefined
        let modelIssue, transient=false
        if (workspaceModels?.refresh && (reading || gatewaySelection)) {
          try {
            if (await workspaceModels.refresh(account,gatewaySelection)===0) modelIssue='gateway-empty'
          } catch (error) {
            modelIssue='gateway-unavailable'
            transient=error?.name==='TimeoutError' || error?.status>=500 || error?.status===429 ||
              (error instanceof TypeError && error.cause?.code?.startsWith?.('E'))
          }
          if (!valid()) return
        }
        const catalogue=await boundedRead(()=>modelController.catalog(),reading ? 4000 : gatewaySelection ? 1500 : 5000)
        let groups=(catalogue?.groups??[]).filter(group=>group && Array.isArray(group.models) && group.models.length)
        const registered=workspaceModels?.pickerGroups?.(account)??[]
        const canRecover=(!modelIssue || transient) && (reading || gatewaySelection && !modelIssue)
        if (modelIssue==='gateway-unavailable' || modelIssue==='gateway-empty') {
          groups=groups.flatMap(group=>{
            if (!gatewayProvider(group.id)) return [group]
            if (!transient || !reading || !workspaceModels?.hasModel) return []
            const models=group.models.filter(model=>workspaceModels.hasModel(account,group.id,model.id))
            return models.length ? [{...group,models}] : []
          })
        }
        // A provider failing metadata resolution can remove an entire DSH group.
        // Only restore providers belonging to this live account. DSH still validates
        // the requested model in selectModel after a successful gateway refresh.
        const recovered=canRecover ? registered.filter(item=>!groups.some(group=>group.id===item.id)) : []
        groups=[...groups,...recovered]
        if ((!catalogue || catalogue.failures?.length) && !groups.length && modelIssue!=='gateway-unavailable') modelIssue='catalogue-unavailable'
        if (reading && recovered.length && !modelIssue) modelIssue='gateway-unavailable'
        if (!valid()) return
        if (selection!==undefined) {
          const provider=groups.find(group=>group.id===selection?.provider)
          const model=provider?.models.find(model=>model.id===selection?.model)
          const effort=selection?.reasoningEffort
          if (modelIssue==='catalogue-unavailable' || (modelIssue==='gateway-unavailable' && gatewaySelection)) {
            result={modelIssue}
          } else if ((!catalogue || catalogue.failures?.some(item=>item.id===selection?.provider)) && !recovered.some(item=>item.id===selection?.provider)) {
            result={modelIssue:'catalogue-unavailable'}
          } else if (!model) {
            result={modelIssue:'model-unavailable'}
          } else if (effort!==undefined && !model.reasoning?.efforts.some(option=>option.id===effort)) {
            result={modelIssue:'effort-unavailable'}
          } else {
            const {selected}=await controller.selectModel({sessionId:session,provider:provider.id,model:model.id,reasoningEffort:effort})
            result=selected
          }
        } else {
          // DSH isolates errors by provider. Keep successful groups selectable.
          if (!modelIssue && catalogue?.failures?.some(item=>gatewayProvider(item.id))) modelIssue='gateway-unavailable'
          result={...await extras,modelIssue,fallback:catalogue?.default??null,
            groups:groups.map(group=>({id:group.id,name:group.name || group.id,models:group.models.map(model=>({
              id:model.id,name:model.name || model.id,
              reasoning:Array.isArray(model.reasoning?.efforts) ? {
                defaultEffort:model.reasoning.defaultEffort,
                efforts:model.reasoning.efforts.map(({id,name})=>({id,name:name||id})),
              } : undefined,
              supportsImage:workspaceModels.supportsImage?.(group.id,model.id) ?? model.supportsImage,
            }))})),
          }
        }
      }
    } catch {
      // The browser receives an unavailable result without host diagnostics.
    }
    if (!valid()) return
    const response={type:'model-response',id,result}
    send(Buffer.byteLength(JSON.stringify(response))<=480*1024 ? response : {...response,result:null})
  }

  async function prompt({ id:requestId, session, text, mode='queue', files = [] }, connection) {
    let status = 'rejected'
    if (allowed(session) && await allowLocalResources(id,session) && typeof text === 'string' && text.length <= textLimit &&
      ['queue','steer'].includes(mode) && Array.isArray(files) && files.length <= 3 && (text.trim() || files.length)) {
      try {
        const signal = AbortSignal.timeout(7500)
        const content = text.trim() ? [{ type: 'text', text }] : []
        content.push(...await sessionFiles(fileUploads,session,files,signal,
          ()=>allowed(session) && socket===connection && online))
        signal.throwIfAborted()
        if (!await allowLocalResources(id,session) || !allowed(session) || socket!==connection || !online) throw new Error('session unavailable')
        const receipt=await controller.prompt({ sessionId: session, requestId:'vacp:'+requestId, mode, content }, signal)
        if (receipt?.accepted!==false) status = 'accepted'
      } catch (error) {
        if (error?.name === 'TimeoutError') return
      }
    }
    if (socket === connection) send({ type: 'receipt', id:requestId, status })
  }

  // 队列条操作：引导（steer）、编辑（edit，仅文本 1..32000 且非空白）与移除（remove）。
  async function queueUpdate({ id:requestId, session, itemId, action='steer', text }, connection) {
    let status = 'rejected'
    const target = action==='steer' ? {kind:'steer'}
      : action==='edit' && typeof text==='string' && text.length>=1 && text.length<=32000 && text.trim()
        ? {kind:'edit',content:[{type:'text',text}]}
      : action==='remove' ? {kind:'remove'} : undefined
    if (target && typeof controller.updateQueue === 'function' && typeof controller.state === 'function' && allowed(session) &&
      typeof itemId === 'string' && itemId.length <= 200 && !disposed && online && socket === connection) {
      try {
        const receipt = await controller.updateQueue({ sessionId: session, itemId, action: target },
          AbortSignal.timeout(7500))
        if (receipt?.accepted !== false) status = 'accepted'
      } catch {
        // The item may have just been admitted, or the turn stopped accepting steering.
      }
    }
    if (socket === connection) send({ type: 'receipt', id:requestId, status })
  }

  // 终止当前回合：转发宿主 controller.cancel；排队消息保留，取消后按 FIFO 继续。
  async function cancel({ id:requestId, session }, connection) {
    let status = 'rejected'
    if (typeof controller.cancel === 'function' && allowed(session) &&
      !disposed && online && socket === connection) {
      try {
        const receipt = await controller.cancel({ sessionId: session }, AbortSignal.timeout(7500))
        if (receipt?.accepted !== false) status = 'accepted'
      } catch {
        // Cancellation may race with a turn that just ended; the receipt tells the caller.
      }
    }
    if (socket === connection) send({ type: 'receipt', id:requestId, status })
  }

  // 斜杠命令：resolveAgent 后交给宿主命令服务执行；未命中或抛错一律回 matched:false。
  async function commandRequest({ id:requestId, session, line }, connection) {
    let result={matched:false}
    if (allowed(session) && typeof line==='string' && line.length>=1 && line.length<=500 && line.startsWith('/') &&
      commandsService && typeof commandsService.execute==='function' && typeof controller.resolveAgent==='function' &&
      !disposed && online && socket===connection) {
      try {
        const resolved=await controller.resolveAgent(session)
        if (resolved?.agent && !disposed && online && socket===connection) {
          const outcome=await commandsService.execute(resolved.agent,line,[],AbortSignal.timeout(10000))
          if (outcome?.result && ['success','error'].includes(outcome.result.kind)) {
            result={matched:true,kind:outcome.result.kind,
              ...(typeof outcome.result.text==='string' && outcome.result.text ? {text:outcome.result.text.slice(0,2000)} : {})}
          }
        }
      } catch {
        // 命令执行失败按未命中处理，不向远端暴露宿主诊断。
      }
    }
    if (socket===connection) send({type:'command-response',id:requestId,result})
  }

  // 会话分叉：省略 atSeq 时由宿主取最近完成回合的前缀。
  async function forkRequest({ id:requestId, session, atSeq }, connection) {
    let sessionId
    if (allowed(session) && typeof controller.fork==='function' &&
      (atSeq===undefined || (Number.isSafeInteger(atSeq) && atSeq>=0)) &&
      !disposed && online && socket===connection) {
      try {
        const forked=await controller.fork({sessionId:session,...(atSeq!==undefined?{atSeq}:{})},
          AbortSignal.timeout(15000))
        if (typeof forked?.sessionId==='string') sessionId=forked.sessionId
      } catch {
        // 分叉失败：回执不带 sessionId，服务端映射为 409/504。
      }
    }
    if (socket===connection) send({type:'fork-response',id:requestId,...(sessionId?{sessionId}:{})})
  }

  // 每会话命令目录：watch 快照后推送一次；commands/change 事件经链接的 commandsChanged 去抖重推。
  async function pushCommands(watch) {
    if (!commandsService || typeof commandsService.list!=='function' || typeof controller.resolveAgent!=='function' ||
      !watch || watch.abort.signal.aborted || !online || disposed) return
    try {
      const resolved=await controller.resolveAgent(watch.session)
      if (!resolved?.agent || watch.abort.signal.aborted || !online || disposed) return
      const items=(await commandsService.list(resolved.agent))
        .filter(item=>typeof item?.name==='string').slice(0,100)
        .map(item=>({name:item.name,description:item.description,hint:item.input?.hint}))
      if (!watch.abort.signal.aborted && !disposed && online) send({type:'frame',id:watch.id,frame:{type:'commands',items}})
    } catch {
      // 目录读取失败时保留上一次推送，等待 commands/change 重试。
    }
  }
  let commandsTimer
  function commandsChanged() {
    if (!online || !commandsService || disposed) return
    clearTimeout(commandsTimer)
    commandsTimer=setTimeout(()=>{
      commandsTimer=undefined
      for (const watch of watches.values()) if (!watch.child && !watch.abort.signal.aborted && allowed(watch.session)) void pushCommands(watch)
    },500)
  }

  async function executeTeam(job, connection) {
    const delivery=outbox
    let permitted=false
    try { permitted=teamDirectory && await allowLocalResources(id) } catch { /* No verified local grant. */ }
    if (disposed || !online || socket!==connection || delivery!==outbox) return
    const failed={type:'team-result',id:job.id,lease:job.lease,status:'failed',text:''}
    if (!permitted || (teamControl && !teamControl.read().enabled)) {
      if (delivery || timedOutJobs.size) resetOutbox(!!delivery)
      send(failed)
      return
    }
    const reliable=delivery && typeof job.lease==='string'
    if (reliable && !delivery.start(job)) return
    let reported=false
    function report(result) {
      if (reported) return
      reported=true
      if (disposed || delivery!==outbox) return
      if (result.incomplete && !timedOutJobs.has(job.id)) {
        if (timedOutJobs.size>=64) {
          const oldest=timedOutJobs.keys().next().value
          clearTimeout(timedOutJobs.get(oldest).expiry)
          timedOutJobs.delete(oldest)
        }
        const expiry=setTimeout(()=>timedOutJobs.delete(job.id),600_000)
        expiry.unref?.()
        timedOutJobs.set(job.id,{expiry,text:result.text,reason:result.reason})
      }
      if (!reliable) {
        if (online && socket===connection) send(result)
        return
      }
      delivery.queue(result)
      void flushResults(socket)
    }
    // A replacement lease after a lost timeout result must not repeat side effects.
    const prior=timedOutJobs.get(job.id)
    if (prior) {
      report({...failed,status:'completed',incomplete:true,reason:prior.reason,text:prior.text})
      return
    }

    const isolated=job.context?.gitMode==='worktree'
    const slot=isolated?job.context.boardTaskId+'/'+job.context.targetAgentId:'shared'
    if (teamRuns.has(slot) || teamRuns.size>=4 || (teamRuns.size && (!isolated || teamRuns.has('shared')))) {
      report(failed)
      return
    }
    const abort=new AbortController()
    teamRuns.set(slot,abort)
    let text='', assignments, files, reason, nativeSessionId, git, incomplete
    let revision=0, latest='', process=[], published='', draftTimer
    let waiting=false, summary=''
    // Allow 300s of native waiting plus startup, leaving 15s of the 360s lease for delivery.
    // Publish before cleanup: an iterator can take arbitrarily long to close.
    const deadline=setTimeout(()=>{
      if (abort.signal.aborted || reported) return
      abort.abort()
      const progress=latest.trim() || summary
      const partial=waiting ? waitAgentPartial(progress,true) : progress && {
        incomplete:true,reason:'turn-timeout',text:('【未完成】达到插件执行时限。\n'+progress).slice(0,8000),
      }
      report(partial ? {...failed,status:'completed',...partial,nativeSessionId,process}
        : {...failed,reason:'turn-timeout',nativeSessionId,process})
    },345_000)
    deadline.unref?.()
    const valid=()=>!abort.signal.aborted && socket===connection && online
    function draft(value,steps) {
      if (abort.signal.aborted) return
      latest=value
      if (value.trim()) summary=value
      process=steps
      if (draftTimer) return
      draftTimer=setTimeout(()=>{
        draftTimer=undefined
        const fingerprint=JSON.stringify([latest,process])
        if (valid() && fingerprint!==published) {
          published=fingerprint
          send({type:'team-draft',id:job.id,lease:job.lease,revision:++revision,text:latest,process})
        }
      },120)
    }
    try {
      const result=await runTeamPrompt(controller,teamDirectory,id,job,
        abort.signal,message,
        async (session,files,signal)=>{
          const attached=await sessionFiles(fileUploads,session,files,
            AbortSignal.any([signal,AbortSignal.timeout(20_000)]),valid)
          if (files.length && valid()) send({type:'team-files-received',id:job.id,lease:job.lease})
          return attached
        },draft,prepareSessionModel,getPermissions?.(),session=>{nativeSessionId=session},
        {onWait:(active,last)=>{waiting=active;if (last) summary=last},
          registry:teamControl?.registry,preset:teamControl?.read().preset,room:await teamControl?.roomFor(job.context.roomId),onGit:value=>{git=value}})
      if (typeof result==='string') text=result
      else if (result.assignments) assignments=result.assignments
      else {
        text=result.text
        files=result.files
        if (result.incomplete) {
          incomplete=true
          reason=result.reason
        }
      }
    } catch (error) {
      // Disconnection is not evidence of a failed turn. Only replay a real final result.
      if (abort.signal.aborted) return
      if (error?.code==='VACP_MODEL_AUTH') reason='model-auth'
      if (error?.code==='VACP_TURN_FAILED') reason='turn-failed'
      if (error?.code==='VACP_MODEL') reason='model'
      if (error?.code==='VACP_TEAMWORK') reason='teamwork'
      if (error?.code==='VACP_TEAM_GIT') reason='git'
      if (error?.code==='VACP_TEAM_PERMISSION') reason=job.context?.duty==='reviewer'?'read-only':'team-permission'
    } finally {
      clearTimeout(deadline)
      clearTimeout(draftTimer)
      if (teamRuns.get(slot)===abort) teamRuns.delete(slot)
    }
    report({
      type:'team-result', id:job.id,lease:job.lease,status:assignments?'delegate':text?'completed':'failed',assignments,text,reason,nativeSessionId,files,process,git,
      // The server accepts partial text with completed + incomplete.
      ...(incomplete && {incomplete}),
    })
  }

  async function restoreImages(job,connection) {
    const valid=()=>!disposed && online && socket===connection && teamDirectory && teamControl?.read().enabled===true
    let files=[]
    try {
      if (valid() && await allowLocalResources(id)) {
        files=await recoverTeamImages(controller,teamDirectory,id,job,message,AbortSignal.timeout(10_000))
      }
    } catch { /* Offline or missing original files have no recoverable attachment. */ }
    const permitted=valid() && await allowLocalResources(id)
    if (socket===connection && online && !disposed) send({type:'team-images',id:job.request,files:permitted && valid() ? files : []})
  }

  function open() {
    if (disposed) return
    const connection = new WebSocket(url)
    const inbox=attachmentInbox()
    socket = connection
    function renewHeartbeat() {
      clearTimeout(heartbeat)
      heartbeat = setTimeout(() => connection.close(), 17000)
    }
    renewHeartbeat()
    connection.onopen = () => {
      const history=Boolean(sessionPageReader(controller))
      send({ type: 'hello', v: 1, workspace: id, token: account.token, files: true, largeFiles:true, instance,
        steer:true,chatFileInfo:true,chatFiles:history,chatImages:history && typeof controller.attachment==='function',
        history,historyProbe:true,sessionChanges:history,subagents,
        statusAck:Boolean(requestOutcome && history),historyRounds:history,
        renameChat:typeof controller.rename==='function' && Boolean(renameSession),
        archiveChat:Boolean(archiveSession),
        team:!teamControl && Boolean(teamDirectory),teamFiles:Boolean(teamDirectory),teamMembers:Boolean(teamDirectory),teamGit:Boolean(teamDirectory),
        nativeTeamwork:true,teamDelegation:Boolean(teamDirectory),teamImageRecovery:Boolean(teamControl),modelRouting:Boolean(prepareSessionModel),
        queueDock:typeof controller.updateQueue==='function' && typeof controller.state==='function',
        queueEdit:typeof controller.updateQueue==='function' && typeof controller.state==='function',
        stopChat:typeof controller.cancel==='function',
        slashCommands:Boolean(commandsService) && typeof controller.resolveAgent==='function',
        forkChat:typeof controller.fork==='function',
        modelPicker })
    }
    connection.onmessage = ({ data }) => {
      if (disposed || socket !== connection || typeof data !== 'string') return
      renewHeartbeat()
      let msg
      try { msg = JSON.parse(data) } catch { return }
      if(msg?.type==='upload-part'||(msg?.transfer && ['prompt','team-prompt'].includes(msg.type))) {
        try {inbox.receive(msg)} catch {connection.close();return}
        if(msg.type==='upload-part')return
      }
      if (msg.type === 'welcome' && msg.v === 1) {
        online = true
        if (msg.teamResultAck!==true) resetOutbox(false)
        else outbox ??= teamResultOutbox()
        supportsPages = msg.catalogPages === true
        longText = msg.longText === true
        lastCatalogue = undefined
        attempts = 0
        void publish().then(()=>{
          if (disposed || !online || socket!==connection) return
          catalogueReady=true
          void flushResults(connection,true)
        })
      } else if (online && msg.type==='heartbeat') {
        void flushResults(connection,true)
      } else if (online && typeof msg.id === 'string') {
        if (msg.type==='team-result-ack' && outbox && typeof msg.lease==='string') {
          outbox.ack(msg)
          void flushResults(connection)
        }
        if (msg.type==='team-configure' && teamControl && typeof msg.enabled==='boolean') {
          const valid=()=>!disposed && online && socket===connection && teamControl.read().webAllowed
          void teamControl.setFromWeb(msg.enabled,valid).then(()=>valid()).catch(()=>false).then(ok=>{
            if (socket===connection && !disposed) send({type:'team-configured',id:msg.id,ok,teamSettings:teamControl.read()})
          })
        }
        if (msg.type==='chat-configure' && chatControl && typeof msg.group==='string') {
          const valid=()=>online && socket===connection && !disposed && chatControl.read().webAllowed
          void chatControl.setFromWeb(msg.group,msg,valid).then(async()=>{
            await publish()
            if (socket===connection && !disposed) send({type:'chat-configured',id:msg.id,ok:true})
          }).catch(()=>{
            if (socket===connection && !disposed) send({type:'chat-configured',id:msg.id,ok:false})
          })
        }
        if (msg.type === 'unwatch') watches.get(msg.id)?.abort.abort()
        if (msg.type === 'watch' && !watches.has(msg.id)) {
          if (allowed(msg.session)) void follow(msg, connection)
          else send({ type: 'watch-ended', id: msg.id })
        }
        if (msg.type === 'prompt') void prompt(msg, connection)
        if (msg.type === 'queue-update') void queueUpdate(msg, connection)
        if (msg.type === 'cancel') void cancel(msg, connection)
        if (msg.type === 'command-request') void commandRequest(msg, connection)
        if (msg.type === 'fork-request') void forkRequest(msg, connection)
        if (msg.type === 'question-request') {
          const pending=allowed(msg.session) && questions.get(msg.session)
          const accepted=Boolean(pending && pending.answer(msg.question,msg.owner===true))
          send({type:'model-response',id:msg.id,result:accepted})
        }
        if (msg.type === 'model-request') void modelRequest(msg,connection)
        if (msg.type==='status-request') {
          const reply=checked=>{
            if (!disposed && socket===connection) send({type:'status-response',id:msg.id,checked:checked===true})
          }
          if (!allowed(msg.session) || !requestOutcome) reply(false)
          else void Promise.resolve(requestOutcome(msg.session)).then(reply,()=>reply(false))
        }
        if (msg.type === 'history-request') void historyPage(msg,connection)
        if (msg.type === 'create') void create(msg, connection)
        if (msg.type === 'team-prompt') void executeTeam(msg,connection)
        if (msg.type === 'team-image-request') void restoreImages(msg,connection).catch(()=>{})
      }
    }
    connection.onerror = () => { connection.close() }
    connection.onclose = event => {
      inbox.clear()
      if (socket !== connection) return
      clearTimeout(heartbeat)
      online = false
      catalogueReady=false
      if (disposed || event.code===1008 || event.code===4001) resetOutbox(false)
      for (const run of teamRuns.values()) run.abort()
      teamRuns.clear()
      for (const watch of watches.values()) watch.abort.abort()
      watches.clear()
      if (!disposed && event.code !== 1008 && event.code !== 4001) {
        timer = setTimeout(open, Math.min(10000, 1000 * (2 ** attempts++)))
      }
    }
  }

  open()
  return {
    online: () => online,
    shares: allowed,
    subagentsChanged(parent) {
      for (const watch of watches.values()) watch.publishAgents(parent)
    },
    questionChanged(session,pending) {
      if (!online || !allowed(session)) return
      for (const [id,watch] of watches) {
        if (!watch.child && watch.session===session && !watch.abort.signal.aborted) send({type:'frame',id,frame:questionFrame(pending,watch.owner)})
      }
      // 目录里的「待回答」黄点跟随问题出现/解决实时刷新（publish 自带快照去重）。
      void publish()
    },
    refresh() {
      if (outbox && teamControl && !teamControl.read().enabled) resetOutbox(true)
      for (const watch of watches.values()) if (!allowed(watch.session)) watch.abort.abort()
      publish()
    },
    // 宿主命令目录变化：去抖后对所有活跃 watch 且已共享的会话重推目录。
    commandsChanged,
    close() {
      disposed = true
      resetOutbox(false)
      clearTimeout(timer)
      clearTimeout(heartbeat)
      clearTimeout(commandsTimer)
      for (const run of teamRuns.values()) run.abort()
      teamRuns.clear()
      for (const watch of watches.values()) watch.abort.abort()
      socket?.close()
    },
  }
}

// An older server does not attest ownership. Never send a restricted card over that path.
export function questionFrame(card,owner) {
  if (card?.desktopOnly) return {type:'desktop-action'}
  if (card?.ownerOnly && owner!==true) return {type:'owner-action'}
  return {type:'question',pending:card ?? null}
}

export function mountQuestionBridge(ctx,connected) {
  const queues=new Map()
  const tool=new AsyncLocalStorage()
  ctx.on('tools/execute',(exec,next)=>tool.run(exec,next),{global:true,prepend:true})

  function publish(session) {
    const head=queues.get(session)?.[0]
    if (!head) queues.delete(session)
    for (const link of connected.values()) {
      if (link.shares(session)) link.questionChanged(session,head?.card ?? null)
    }
  }

  async function present(request,next,kind,items,ownerOnly,resultOf) {
    const session=(request.agent ?? tool.getStore()?.agent)?.session?.id
    if (!session || session.startsWith(teamSessionPrefix)) return next()
    const original=request.signal
    original?.throwIfAborted()
    const lifetime=new AbortController()
    const signal=original ? AbortSignal.any([original,lifetime.signal]) : lifetime.signal
    // Oversized or unrecognized requests remain answerable on the desktop.
    const desktopOnly=!items.length || items.length>32 || JSON.stringify(items).length>120000 ||
      !Reflect.set(request,'signal',signal)
    const card=desktopOnly ? {desktopOnly:true} : {id:randomUUID(),kind,ownerOnly,items}
    const reply=Promise.withResolvers()
    const abort=()=>reply.reject(signal.reason)
    let settled=false
    const entry={card,answer(input,owner){
      if (desktopOnly || settled || signal.aborted || queues.get(session)?.[0]!==entry || (ownerOnly && owner!==true) || input?.id!==card.id ||
        !Array.isArray(input.answers) || input.answers.length!==items.length) return false
      const answers=[]
      for (const [i,q] of items.entries()) {
        const a=input.answers[i]
        if (a?.id!==q.id || !Array.isArray(a.selected) || (!q.multiSelect && a.selected.length>1) ||
          new Set(a.selected).size!==a.selected.length || a.selected.some(label=>!q.options?.some(o=>o.label===label)) ||
          (a.custom!==undefined && (typeof a.custom!=='string' || a.custom.length>2000)) ||
          (q.fixed && (a.selected.length!==1 || a.custom))) return false
        answers.push({id:q.id,selected:a.selected,...(a.custom?{custom:a.custom}:{})})
      }
      settled=true
      reply.resolve(resultOf(answers))
      return true
    }}
    const queue=queues.get(session) ?? []
    queues.set(session,queue)
    queue.push(entry)
    let deadline
    try {
      publish(session)
      if (desktopOnly) return await next()
      signal.addEventListener('abort',abort,{once:true})
      const native=Promise.resolve().then(next).then(value=>{
        if (value==='unavailable') return waitForRemote(value)
        return value
      },error=>{
        if (error?.code==='NO_PROVIDER') return waitForRemote(undefined,error)
        throw error
      })
      // Without a native answerer, allow a connected remote user time to respond.
      function waitForRemote(fallback,error) {
        if (settled || signal.aborted || ![...connected.values()].some(link=>link.online() && link.shares(session))) {
          if (error) throw error
          return fallback
        }
        deadline=setTimeout(()=>error?reply.reject(error):reply.resolve(fallback),120000)
        deadline.unref?.()
        return reply.promise
      }
      return await Promise.race([native,reply.promise])
    } finally {
      settled=true
      clearTimeout(deadline)
      signal.removeEventListener('abort',abort)
      lifetime.abort()
      if (!desktopOnly) request.signal=original
      queue.splice(queue.indexOf(entry),1)
      if (queues.get(session)===queue) publish(session)
    }
  }

  ctx.on('approval/request',(request,next)=>{
    if ((request.agent??tool.getStore()?.agent)?.session?.id?.startsWith(teamSessionPrefix)) return 'rejected'
    if (typeof request.toolName!=='string') return next()
    const detail=[request.displayReason?.['zh-CN'] || request.reason || request.displayReason?.en,
      request.callId && '调用 ID · '+request.callId].filter(Boolean).join('\n')
    return present(request,next,'approval',[{id:'decision',question:'允许本次调用 '+request.toolName+'？',detail,
      fixed:true,options:[{label:'拒绝'},{label:'仅允许这一次'}]}],true,
      answers=>answers[0].selected[0]==='仅允许这一次'?'allowed-once':'rejected')
  },{global:true,prepend:true})

  ctx.on('user-questions/request',(request,next)=>{
    if (!Array.isArray(request.questions)) return next()
    if ((request.agent??tool.getStore()?.agent)?.session?.id?.startsWith(teamSessionPrefix)) {
      if (request.questions.length && request.questions.every(q=>q.intent?.kind==='approval' &&
        q.intent.reject && q.intent.reject!==q.intent.approve && q.options?.some(o=>o.label===q.intent.reject))) {
        return {answers:request.questions.map(q=>({id:q.id,selected:[q.intent.reject]}))}
      }
      throw new Error('Team 会话无法等待桌面答复，请把待确认事项发到房间。')
    }
    if (request.questions.some(q=>q.intent && !['approval','plan-review'].includes(q.intent.kind))) {
      return present(request,next,'question',[],true)
    }
    const intent=request.questions.find(q=>q.intent)?.intent
    const items=request.questions.map(({intent,...q})=>{
      if (!intent) return q
      const options=intent.kind==='approval' ? q.options?.filter(o=>o.label===intent.approve || o.label===intent.reject) : q.options
      return {...q,options,multiSelect:false,fixed:true}
    })
    // Non-tool callers can also ask questions. Only known ordinary tool calls are shareable.
    const caller=tool.getStore()
    const ownerOnly=Boolean(intent || caller?.name!=='ask_user_question' || (request.agent && caller.agent!==request.agent))
    return present(request,next,intent?.kind ?? 'question',items,ownerOnly,answers=>({answers}))
  },{global:true,prepend:true})
  return {get:session=>queues.get(session)?.[0],clear(){queues.clear()}}
}

export function mountRemoteConversations(ctx, readAccount, run, instance, prepareSessionModel, allowLocalResources=()=>true, workspaceModels) {
  const models = { ...workspaceModels, get modelController() { return ctx.get('modelController') } }
  const key = 'vacp-remote/' + ctx.profileContext.name
  const outcomesKey = 'vacp-outcomes/' + ctx.profileContext.name
  const connected = new Map()
  const questions=mountQuestionBridge(ctx,connected)
  // 运行时探测宿主命令服务：避免 inject 硬依赖，服务缺席时斜杠命令能力位为 false。
  const commandsService = typeof ctx.get==='function' ? ctx.get('commands') : ctx.commands
  let saved = new Map()
  let creationScopes = new Set()
  let groupGrants = new Map()
  let creationGroups = new Set()
  let workspaceMemberGroups = new Set()
  let readOnlyGroups = new Set()
  let pausedGroups = new Set()
  let webConfigAllowed = true
  let memberPermissionGroups = new Set()
  let shareUngrouped = false
  const outcomes = new Map()
  let outcomeWrites=Promise.resolve()
  function persistOutcomes() {
    if (!identity) return
    const owner=identity
    const entries=Array.from(outcomes,([id,item])=>[id,item.value,item.stamp])
      .filter(([,value,stamp])=>value && Number.isFinite(stamp)).sort((a,b)=>b[2]-a[2]).slice(0,2000)
    outcomeWrites=outcomeWrites.then(()=>ctx.credentials.modifyRecord(outcomesKey,async()=>({
      kind:'grant',payload:{owner,entries}
    }))).catch(()=>ctx.logger?.warn?.('无法保存会话状态'))
  }
  let nativeEntries = new Map()
  let childEntries = new Map()
  let exposed = new Map()
  let workspaceCatalogues = new Map()
  let refreshTimer
  let identity
  let account
  let workspaces = new Set()
  let disposed = false
  let teamSettings = new Map()
  let archiving=false
  const memberAccess = group => readOnlyGroups.has(group) ? 'read' : workspaceMemberGroups.has(group) ? 'operate' : 'off'
  const readTeam = scope => ({enabled:false,...teamSettings.get(scope),webAllowed:webConfigAllowed})
  const readChat = scope => ({webAllowed:webConfigAllowed,groups:chatGroups().flatMap(group=>
    groupGrants.get(group.id)===scope ? [{id:group.id,name:group.title==='default-workspace'?'默认工作区':group.title,
      enabled:!pausedGroups.has(group.id),memberAccess:memberAccess(group.id),
      membersCanChangePermissions:memberPermissionGroups.has(group.id),canCreate:creationGroups.has(group.id)}] : [])})
  const teamRoot=join(ctx.profileContext.dir,'vacp-team')
  let roomDirectories=new Map()
  let roomSnapshot
  let roomCheckAt=0
  const chatGroups=()=>ctx.workspaceRegistry.list().filter(group=>!isTeamDirectory(teamRoot,group.path))
  const isAvailable = id => !ctx.workspaceRegistry.archivedSessionIds.includes(id)
  const originMatches = (id, scope) => !id.startsWith(chatSessionPrefix) || id.startsWith(chatSessionPrefix+scope+'-')
  function membership(groups = chatGroups()) {
    const memberships = new Map()
    for (const group of groups) {
      for (const session of group.sessionIds) {
        const assigned = memberships.get(session) ?? []
        assigned.push(group.id)
        memberships.set(session,assigned)
      }
    }
    return memberships
  }

  async function refreshNative() {
    const catalogue = await ctx.sessionController.list({},AbortSignal.timeout(8000))
    nativeEntries = new Map(availableSessions(catalogue.items,teamRoot).map(entry=>[entry.id,entry]))
    childEntries = subagentIndex(catalogue.items)
    for (const channel of connected.values()) channel.subagentsChanged()
  }

  async function reconcileRooms(spaces) {
    roomCheckAt=Date.now()
    // An older server omits the catalogue. Only a complete response can retire registrations.
    if (!spaces.every(space=>Array.isArray(space.teamRooms))) return
    const rooms=spaces.flatMap(space=>space.teamRooms.filter(room=>room.instanceId===instance.instanceId)
      .map(room=>({...room,workspace:space.id})))
    const snapshot=JSON.stringify(rooms)
    if (snapshot===roomSnapshot) return
    const {items}=await ctx.sessionController.list({},AbortSignal.timeout(8000))
    roomDirectories=await syncTeamWorkspaces(ctx.workspaceRegistry,teamRoot,rooms,items.filter(s=>isAvailable(s.sessionId)))
    roomSnapshot=snapshot
  }

  async function refreshRooms(current) {
    if (!current || current.token!==account?.token || disposed) return
    roomCheckAt=Date.now()
    const spaces=await createVacpClient(current.address).listWorkspaces(current.token)
    await reconcileRooms(spaces)
  }

  async function discardGroupedGrants() {
    const memberships = membership()
    let changed = false
    for (const grants of saved.values()) {
      for (const id of grants.keys()) {
        if (memberships.has(id)) { grants.delete(id); changed = true }
      }
    }
    if (changed) await saveScopeRecord(saved,creationScopes,groupGrants)
  }

  function refreshSoon() {
    if (!account || disposed) return
    if (!archiving) syncConnections()
    if (refreshTimer) return
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      void run(async () => {
        if (!account || disposed) return
        await discardGroupedGrants()
        await refreshNative()
        syncConnections()
      }).catch(()=>{})
    },150)
    refreshTimer.unref()
  }
  ctx.on('tools/pre-execute',(exec,next)=>exec.agent?.session?.id?.startsWith(teamSessionPrefix) ? remoteQuestionPolicy(exec,next) : next(),{global:true})
  ctx.on('agent/pre-step',teamStepPolicy,{global:true,prepend:true})
  ctx.on('domain/changed', change=>{ if (change.domain==='workspace') refreshSoon() }, { global:true })
  ctx.on('workspace/session-archived', refreshSoon, { global:true })
  ctx.on('workspace/session-unarchived', refreshSoon, { global:true })
  ctx.on('api-session/added', refreshSoon, { global:true })
  ctx.on('api-session/removed', refreshSoon, { global:true })
  // api-session/activity only covers human prompts. Refresh the one live
  // child's counters when DSH commits usage, without rescanning every session.
  ctx.on('session/event', async (session,event)=>{
    if (!connected.size || !['assistant/message','assistant/attempt','turn/start','turn/end'].includes(event.type)) return
    const child=childEntries.get(session.id)
    if (!child) return
    try {
      const snapshot=await ctx.sessionController.projections({sessionId:session.id},AbortSignal.timeout(3000))
      if (!snapshot?.values || childEntries.get(session.id)!==child) return
      childEntries.set(session.id,{...child,...childMetrics(snapshot.values)})
      for (const channel of connected.values()) channel.subagentsChanged(child.parent)
    } catch { /* The next native list refresh also carries the counters. */ }
  },{global:true})
  ctx.on('api-session/activity', (session, updatedAt) => {
    const entry = nativeEntries.get(session)
    if (entry && updatedAt>entry.updatedAt) nativeEntries.set(session,{...entry,updatedAt})
    refreshSoon()
  }, { global: true })
  // 执行中（蓝点）：宿主推送每个 Agent 的运行态翻转，更新目录条目后立即重推。
  ctx.on('api-session/status', async (session, running) => {
    if (typeof session!=='string' || typeof running!=='boolean') return
    if (running && outcomes.delete(session)) persistOutcomes()
    const entry = nativeEntries.get(session)
    if (entry && entry.running!==running) {
      nativeEntries.set(session,{...entry,running})
      refreshSoon()
    } else if (!entry && (running || childEntries.has(session))) refreshSoon()
    if (!entry || running) return
    outcomes.delete(session)
    await readLastOutcome(session)
  }, { global: true })

  // A catalogue refresh serializes every exposed session. Coalesce background
  // reads, but don't hold fast sessions behind a slow request later in the list.
  let outcomeReads=new AbortController()
  let outcomeTimer
  let saveOutcomes=false
  function flushOutcomes() {
    if (!outcomeTimer) return
    clearTimeout(outcomeTimer)
    outcomeTimer=undefined
    if (saveOutcomes) persistOutcomes()
    saveOutcomes=false
    syncConnections()
  }
  async function readLastOutcome(session,background=false) {
    const entry=nativeEntries.get(session)
    if (disposed || !identity || !entry || entry.running) return false
    const read=sessionPageReader(ctx.sessionController)
    if (!read) return false
    const known=outcomes.get(session)
    if (known && known.stamp===entry.updatedAt) {
      if (known.checked) {
        if (!background) flushOutcomes()
        return true
      }
      if (known.reading) {
        if (!background) known.background=false
        return known.reading
      }
    }
    const {signal}=outcomeReads
    const pending={stamp:entry.updatedAt,checked:false,background,value:known?.stamp===entry.updatedAt?known.value:undefined}
    outcomes.set(session,pending)
    pending.reading=(async()=>{
      try {
        const page=await read({address:{kind:'session',sessionId:session},maxMessages:8},
          AbortSignal.any([signal,AbortSignal.timeout(8000)]))
        if (signal.aborted || outcomes.get(session)!==pending || nativeEntries.get(session)?.updatedAt!==pending.stamp) return false
        const last=page.records.findLast(record=>['turn/start','turn/end'].includes(record.event?.type))
        if (last?.event.type==='turn/end') {
          const {result}=turnOutcome(last.event)
          pending.value=['forked','unknown'].includes(result) ? undefined : ['completed','stopped'].includes(result) ? result : 'error'
        }
        pending.tail=chatPreview(page.records)
        pending.checked=true
        if (pending.value || pending.tail) {
          if (pending.value && pending.value!==known?.value) saveOutcomes=true
          if (!outcomeTimer) {
            outcomeTimer=setTimeout(flushOutcomes,200)
            outcomeTimer.unref()
          }
          if (!pending.background) flushOutcomes()
        }
        return true
      } catch { return false }
    })()
    try { return await pending.reading }
    finally { delete pending.reading }
  }

  let checkingHistory
  async function fillRecentOutcomes() {
    const {signal}=outcomeReads
    if (disposed || !identity || checkingHistory===signal || !sessionPageReader(ctx.sessionController)) return
    checkingHistory=signal
    try {
      const recent=new Map()
      for (const catalogue of exposed.values()) {
        for (const entry of catalogue.values()) recent.set(entry.id,entry)
      }
      for (const entry of [...recent.values()].sort((a,b)=>b.updatedAt-a.updatedAt).slice(0,50)) {
        if (signal.aborted) break
        if (![...exposed.values()].some(rows=>rows.has(entry.id))) continue
        // A failed background read is retried only when that row is requested.
        const current=nativeEntries.get(entry.id)
        const cached=outcomes.get(entry.id)
        if (current && !current.running && !current.blank && (cached?.stamp!==current.updatedAt || cached?.restored)) await readLastOutcome(entry.id,true)
      }
    } finally {
      if (checkingHistory===signal) {
        checkingHistory=undefined
        flushOutcomes()
      }
    }
  }

  // 命令目录变化：各链接自行去抖后重推活跃会话的 commands 帧。
  ctx.on('commands/change', () => { for (const link of connected.values()) link.commandsChanged?.() }, { global: true })

  async function saveScopeRecord(shares, creation, groups, includeUngrouped = shareUngrouped,
    groupSettings = { creation:creationGroups, members:workspaceMemberGroups, readOnly:readOnlyGroups, permissions:memberPermissionGroups, paused:pausedGroups },
    teams = teamSettings, allowWeb = webConfigAllowed) {
    await ctx.credentials.modifyRecord(key, async () => ({
      kind:'grant', payload:{ identity, creation:[...creation], groupCreation:[...groupSettings.creation],
        workspaceMemberGroups:[...groupSettings.members], memberPermissionGroups:[...groupSettings.permissions],teams:Object.fromEntries(teams),
        readOnlyGroups:[...groupSettings.readOnly],pausedGroups:[...groupSettings.paused],webConfigAllowed:allowWeb,
        shareUngrouped:includeUngrouped, groupGrants:Object.fromEntries(groups), shares:Object.fromEntries(
        [...shares].map(([id, entries]) => [id,[...entries.values()]])) },
    }))
  }

  async function saveChatSettings(scope,group,change) {
    if (groupGrants.get(group)!==scope || !chatGroups().some(item=>item.id===group))
      throw new Error('请先共享此 DSH 工作区。')
    const keys=['enabled','memberAccess','membersCanChangePermissions','canCreate'].filter(key=>Object.hasOwn(change,key))
    if(keys.length!==1) throw new Error('请选择单项设置')
    const key=keys[0],value=change[key]
    if(key!=='enabled' && pausedGroups.has(group))throw new Error('请先启用 Chat')
    const creation=new Set(creationGroups),members=new Set(workspaceMemberGroups),readOnly=new Set(readOnlyGroups)
    const permissions=new Set(memberPermissionGroups),paused=new Set(pausedGroups)
    const set=(items,on)=>on?items.add(group):items.delete(group)
    if(key==='memberAccess'){
      if(!['off','read','operate'].includes(value))throw new Error('无效共享模式')
      set(members,value==='operate')
      set(readOnly,value==='read')
      if(value!=='operate')permissions.delete(group)
    }else{
      if(typeof value!=='boolean')throw new Error('无效开关')
      if(key==='enabled')set(paused,!value)
      else if(key==='canCreate')set(creation,value)
      else {
        if(memberAccess(group)!=='operate')throw new Error('请先开启成员操作')
        set(permissions,value)
      }
    }
    await saveScopeRecord(saved,creationScopes,groupGrants,shareUngrouped,{creation,members,readOnly,permissions,paused})
    creationGroups=creation
    workspaceMemberGroups=members
    readOnlyGroups=readOnly
    memberPermissionGroups=permissions
    pausedGroups=paused
    syncConnections()
  }

  async function saveTeam(scope, change) {
    if (scope===defaultScope || !workspaces.has(scope)) throw new Error('Team 工作空间不可用')
    const next=new Map(teamSettings).set(scope,{enabled:false,...teamSettings.get(scope),...change})
    await saveScopeRecord(saved,creationScopes,groupGrants,shareUngrouped,undefined,next)
    teamSettings=next
    syncConnections()
  }

  async function saveScope(scope, grants, allowCreation = creationScopes.has(scope)) {
    const next = new Map(saved).set(scope, grants)
    const creation = new Set(creationScopes)
    if (allowCreation) creation.add(scope)
    else creation.delete(scope)
    await saveScopeRecord(next,creation,groupGrants)
    creationScopes = creation
    saved = next
    syncConnections()
  }

  function canCreateIn(scope, group) {
    if (group===undefined || group===ungrouped) return creationScopes.has(scope)
    return groupGrants.get(group)===scope && creationGroups.has(group) &&
      (workspaceCatalogues.get(scope)?.some(item=>item.id===group) ?? false)
  }

  function createInScope(scope, request, group, valid) {
    return run(async () => {
      if (!valid() || !workspaces.has(scope) || !canCreateIn(scope,group)) throw new Error('Chat scope unavailable')
      const target = group!==undefined && group!==ungrouped ? group : undefined
      if (target && groupGrants.get(target)!==scope) throw new Error('DSH workspace unavailable')
      const grants = saved.get(scope) ?? new Map()
      const id = chatSessionPrefix+scope+'-'+request
      if (isAvailable(id) && (target ? exposed.get(scope)?.get(id)?.groups.includes(target) : grants.has(id))) return
      if ((!target && grants.size>=grantLimit) || !isAvailable(id)) throw new Error('Chat session unavailable')
      const signal = AbortSignal.timeout(8500)
      const {items} = await ctx.sessionController.list({},signal)
      // An existing ID without a current grant may have been explicitly revoked.
      if (items.some(item=>item.sessionId===id) || !valid()) throw new Error('Chat session unavailable')
      const location = target ? {workspaceId:target} : {cwd:join(ctx.profileContext.dir,'vacp-chat',identity,scope)}
      if (location.cwd) await mkdir(location.cwd,{recursive:true})
      if (!valid()) throw new Error('Chat scope unavailable')
      const {sessionId} = await ctx.sessionController.create({...location,sessionId:id},signal)
      if (sessionId!==id || !valid()) throw new Error('Chat session unavailable')
      const entry = {id,title:'新会话',updatedAt:Date.now()}
      nativeEntries.set(id,entry)
      if (target) syncConnections()
      else await saveScope(scope,new Map(grants).set(id,entry))
    })
  }

  function syncConnections() {
    if (disposed) return
    const groups = chatGroups()
    const memberships = membership(groups)
    const catalogues = new Map([...workspaces].map(scope=>[scope,[]]))
    for (const group of groups) {
      if (pausedGroups.has(group.id)) continue
      const scope = groupGrants.get(group.id)
      const access = scope===defaultScope ? 'off' : memberAccess(group.id)
      const workspaceShared = access==='operate'
      catalogues.get(scope)?.push({id:group.id,name:group.title==='default-workspace'?'默认工作区':group.title,
        canCreate:creationGroups.has(group.id),workspaceShared,memberAccess:access,
        membersCanChangePermissions:workspaceShared && memberPermissionGroups.has(group.id)})
    }
    exposed = new Map([...workspaces].map(scope=>[scope,new Map()]))
    for (const [id, nativeEntry] of nativeEntries) {
      const known=outcomes.get(id)
      const latest=known?.stamp===nativeEntry.updatedAt ? known : undefined
      const entry={...nativeEntry,outcome:latest?.value,...latest?.tail}
      if (!isAvailable(id)) continue
      const groups = memberships.get(id)
      if (groups) {
        for (const group of groups) {
          if (pausedGroups.has(group)) continue
          const catalogue = exposed.get(groupGrants.get(group))
          if (!catalogue) continue
          const assigned = catalogue.get(id)?.groups ?? []
          catalogue.set(id,{...entry,groups:[...assigned,group]})
        }
      } else {
        let published = false
        for (const [scope, catalogue] of exposed) {
          if (!saved.get(scope)?.has(id) || !originMatches(id,scope)) continue
          catalogue.set(id,{...entry,groups:[ungrouped]})
          published = true
        }
        if (!published && shareUngrouped && originMatches(id,defaultScope)) {
          exposed.get(defaultScope)?.set(id,{...entry,groups:[ungrouped]})
        }
      }
    }
    for (const [scope, catalogue] of catalogues) {
      if (creationScopes.has(scope) || (scope===defaultScope && shareUngrouped) ||
        [...exposed.get(scope).values()].some(entry=>entry.groups.includes(ungrouped))) {
        catalogue.push({id:ungrouped,name:'未分组',canCreate:creationScopes.has(scope)})
      }
    }
    void fillRecentOutcomes()
    workspaceCatalogues = catalogues
    const needsConnection=id=>workspaces.has(id) && (catalogues.get(id)?.length || teamSettings.get(id)?.enabled ||
      (webConfigAllowed && id!==defaultScope) || exposed.get(id)?.size)
    for (const [id, link] of connected) {
      if (!needsConnection(id)) {
        link.close()
        connected.delete(id)
      }
    }
    for (const id of workspaces) {
      if (!needsConnection(id)) continue
      const link = connected.get(id)
      if (link) link.refresh()
      else {
        const source=account
        connected.set(id,connectDshChannel(ctx.sessionController,ctx.fileUploads,source,id,
        ()=>exposed.get(id)??new Map(),isAvailable,instance,id===defaultScope ? undefined : ctx.profileContext.dir,
        group=>canCreateIn(id,group),(request,group,valid)=>createInScope(id,request,group,valid),
        ()=>workspaceCatalogues.get(id)??[],prepareSessionModel &&
        ((session,model,signal)=>prepareSessionModel(ctx.sessionController,source,id,session,model,signal)),
        ()=>ctx.get('permissionPresets'),allowLocalResources,questions,id===defaultScope ? undefined : {
          read:()=>readTeam(id),registry:ctx.workspaceRegistry,
          roomFor:async room=>{
            const key=id+'/'+room
            if (!roomDirectories.has(key)) await run(async()=>{
              if (source.token!==account?.token || disposed) return
              await refreshRooms(source)
              if (roomSnapshot===undefined && workspaceId.test(room)) {
                const added=await syncTeamWorkspaces(ctx.workspaceRegistry,teamRoot,[{workspace:id,id:room}],[],{complete:false})
                roomDirectories.set(key,added.get(key))
              }
            }).catch(()=>{})
            return roomDirectories.get(key)
          },
          setFromWeb:(enabled,valid)=>run(async()=>{
            if (!valid() || source.token!==account?.token || !workspaces.has(id)) throw new Error('工作空间授权已变更')
            await saveTeam(id,{enabled})
          }),
        },id===defaultScope ? undefined : {
          read:()=>readChat(id),
          setFromWeb:(group,change,valid)=>run(async()=>{
            if (!valid() || source.token!==account?.token || !workspaces.has(id))
              throw new Error('远程配置授权已变更')
            await saveChatSettings(id,group,change)
          }),
        },typeof ctx.sessionController.rename==='function' ? (session,title,valid)=>run(async()=>{
          if (!valid() || account?.token!==source.token) return null
          const result=await ctx.sessionController.rename({sessionId:session,title})
          const entry=nativeEntries.get(session)
          if (entry && result?.title) {
            // Match availableSessions while waiting for the next host snapshot.
            nativeEntries.set(session,{...entry,title:result.title,blank:undefined})
            syncConnections()
          }
          return result
        }) : undefined, typeof ctx.workspaceRegistry.archiveSession==='function' ? (session,valid)=>run(async()=>{
          if (!valid() || account?.token!==source.token) return false
          archiving=true
          try {
            await ctx.workspaceRegistry.archiveSession(session)
            return true
          } finally {archiving=false}
        }) : undefined, commandsService,models,readLastOutcome,()=>childEntries))
      }
    }
  }

  async function sync(current, spaces = []) {
    const fingerprint = current && createHash('sha256').update((current.serverAddress??current.address) + '\n' + current.token).digest('hex')
    if (account?.address!==current?.address) disconnect()
    if (identity !== fingerprint) {
      disconnect()
      identity = undefined
      const record = fingerprint ? await ctx.credentials.readRecord(key) : undefined
      saved = new Map()
      creationScopes = new Set()
      groupGrants = new Map()
      creationGroups = new Set()
      workspaceMemberGroups = new Set()
      readOnlyGroups = new Set()
      pausedGroups = new Set()
      webConfigAllowed = true
      memberPermissionGroups = new Set()
      teamSettings = new Map()
      shareUngrouped = false
      nativeEntries = new Map()
      childEntries = new Map()
      if (record?.kind === 'grant' && record.payload?.identity === fingerprint) {
        for (const [scope,policy] of Object.entries(record.payload.teams??{})) {
          if (workspaceId.test(scope) && typeof policy?.enabled==='boolean')
            teamSettings.set(scope,{enabled:policy.enabled,preset:policy.preset===undefined?'workspace-write':policy.preset})
        }
        for (const [id, shares] of Object.entries(record.payload.shares ?? {})) {
          saved.set(id,new Map(shares.map(item=>[item.id,{...item,updatedAt:item.updatedAt??0}])))
        }
        const legacyCreation = new Set(record.payload.creation ?? [])
        if (legacyCreation.has(defaultScope)) creationScopes.add(defaultScope)
        groupGrants = new Map(Object.entries(record.payload.groupGrants ?? {}))
        creationGroups = Array.isArray(record.payload.groupCreation) ? new Set(record.payload.groupCreation)
          : new Set([...groupGrants].filter(([,scope])=>legacyCreation.has(scope)).map(([group])=>group))
        workspaceMemberGroups = new Set(record.payload.workspaceMemberGroups ?? [])
        readOnlyGroups = new Set(record.payload.readOnlyGroups ?? [])
        pausedGroups = new Set(record.payload.pausedGroups ?? [])
        webConfigAllowed = record.payload.webConfigAllowed!==false
        memberPermissionGroups = new Set(record.payload.memberPermissionGroups ?? [])
        shareUngrouped = record.payload.shareUngrouped === true
      }
      roomSnapshot=undefined
      roomDirectories=new Map()
      if (fingerprint) await refreshNative().catch(()=>{})
      outcomes.clear()
      if (fingerprint) {
        await outcomeWrites
        const cache=await ctx.credentials.readRecord(outcomesKey).catch(()=>undefined)
        if (cache?.payload?.owner===fingerprint) {
          for (const [id,value,stamp] of cache.payload.entries??[]) {
            const entry=nativeEntries.get(id)
            if (entry && !entry.running && entry.updatedAt===stamp && ['completed','stopped','error'].includes(value)) outcomes.set(id,{value,stamp,restored:true})
          }
        }
      }
      identity = fingerprint
      if (fingerprint) await discardGroupedGrants()
    }
    account = current
    if (current) await reconcileRooms(spaces).catch(error=>ctx.logger?.warn?.('VACP Team 工作区同步失败：'+error.message))
    workspaces = new Set(current ? [defaultScope,...spaces.filter(space=>space.role!=='viewer').map(space=>space.id)] : [])
    syncConnections()
  }

  function disconnect() {
    outcomeReads.abort()
    outcomeReads=new AbortController()
    checkingHistory=undefined
    clearTimeout(outcomeTimer)
    outcomeTimer=undefined
    saveOutcomes=false
    for (const [id,item] of outcomes) if (item.reading) outcomes.delete(id)
    for (const link of connected.values()) link.close()
    connected.clear()
    questions.clear()
  }

  function reply(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(body))
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: route, auth: 'required',
    async handler(req, res, peer) {
      if (!isDshOwner(ctx.connection, req, peer)) return reply(res, 403, { message: '请在 DSH 所有者会话中授权会话。' })
      if (!['GET', 'POST', 'DELETE'].includes(req.method)) return reply(res, 405, { message: '请求方式无效。' })
      const params = new URL(req.url, 'http://localhost').searchParams
      const workspace = params.get('workspace') ?? ''
      const id = params.get('session') ?? ''
      const creation = params.get('creation')
      const group = params.get('group')
      const includeUngrouped = params.get('ungrouped')
      const shareMembers = params.get('members')
      const memberPermissions = params.get('memberPermissions')
      const shareAccess = params.get('memberAccess')
      const memberFields=['members','memberPermissions','memberAccess'].filter(field=>params.has(field))
      const groupEnabled=params.get('enabled')
      const teamFields=['teamEnabled','teamPreset','webConfigAllowed'].filter(field=>params.has(field))
      const teamField=teamFields[0]
      const invalidTeamChange=teamField && (teamFields.length!==1 || req.method!=='POST' || (workspace===defaultScope && teamField!=='webConfigAllowed') ||
        !(teamField==='teamPreset'?teamPresets:['0','1']).includes(params.get(teamField)) || [...params.keys()].some(key=>key!=='workspace' && key!==teamField))
      const invalidMemberChange = memberFields.length && (workspace===defaultScope || group===null || memberFields.length!==1 ||
        req.method!=='POST' || !(shareAccess===null ? ['0','1'].includes(shareMembers ?? memberPermissions) : ['off','read','operate'].includes(shareAccess)) ||
        [...params.keys()].some(key=>!['workspace','group',memberFields[0]].includes(key)))
      const invalidEnabled=groupEnabled!==null && (workspace===defaultScope || group===null || req.method!=='POST' ||
        !['0','1'].includes(groupEnabled) || [...params.keys()].some(key=>!['workspace','group','enabled'].includes(key)))
      if (invalidEnabled || invalidTeamChange || (workspace!==defaultScope && !workspaceId.test(workspace)) || (req.method !== 'GET' &&
        (req.headers['x-vacp-account-action'] !== '1' || invalidMemberChange ||
          (!teamField && (includeUngrouped!==null ? workspace!==defaultScope || req.method!=='POST' || !['0','1'].includes(includeUngrouped) :
            group!==null ? !group || group.length>160 || (creation!==null && (req.method!=='POST' || !['0','1'].includes(creation))) :
            creation===null ? !nativeId.test(id) : workspace!==defaultScope || req.method!=='POST' || !['0','1'].includes(creation)))))) {
        return reply(res, 400, { message: '请求无效。' })
      }
      await run(async () => {
        try {
          const current = await readAccount()
          if (!current) return reply(res, 401, { message: '请先登录 VACP。' })
          const spaces = await createVacpClient(current.address).listWorkspaces(current.token)
          await sync(current, spaces)
          if (!workspaces.has(workspace)) return reply(res, 404, { message: '工作空间不可用。' })
          if (!teamField) await refreshNative()
          const groups = chatGroups()
          const memberships = membership(groups)
          const entries = [...nativeEntries.values()].filter(entry=>isAvailable(entry.id) &&
            (memberships.has(entry.id) || originMatches(entry.id,workspace)))
          const available = new Map(entries.map(entry => [entry.id,entry]))
          const otherScopes = new Set([...saved].filter(([scope])=>scope!==workspace)
            .flatMap(([, sessions])=>[...sessions.keys()]))
          const grants = saved.get(workspace) ?? new Map()
          if (teamField==='webConfigAllowed') {
            const next=params.get(teamField)==='1'
            await saveScopeRecord(saved,creationScopes,groupGrants,shareUngrouped,undefined,teamSettings,next)
            webConfigAllowed=next
          } else if (teamField && req.method==='POST') {
            await saveTeam(workspace,teamField==='teamPreset'?{preset:params.get(teamField)}:
              {enabled:params.get(teamField)==='1'})
          } else if (req.method !== 'GET') {
            const pending = new Map(grants)
            if (group===null && creation===null && memberships.has(id)) {
              return reply(res,409,{message:'请通过 DSH 工作区统一授权。'})
            }
            if (includeUngrouped!==null) {
              const next = includeUngrouped==='1'
              await saveScopeRecord(saved,creationScopes,groupGrants,next)
              shareUngrouped = next
            } else if (groupEnabled!==null) {
              if (!groups.some(local=>local.id===group)) return reply(res,404,{message:'该 DSH 工作区已不存在。'})
              if (groupGrants.get(group)!==workspace) return reply(res,409,{message:'请先共享此 DSH 工作区。'})
              await saveChatSettings(workspace,group,{enabled:groupEnabled==='1'})
            } else if (group!==null) {
              if (!groups.some(local=>local.id===group)) {
                return reply(res,404,{message:'该 DSH 工作区已不存在。'})
              }
              const currentScope = groupGrants.get(group)
              if (pausedGroups.has(group) && (creation!==null || memberFields.length))
                return reply(res,409,{message:'请先启用 Chat。'})
              if (currentScope && currentScope!==workspace) {
                return reply(res,409,{message:'该 DSH 工作区已授权到其他范围，请到原范围撤销。'})
              }
              const next = new Map(groupGrants)
              const nextCreation = new Set(creationGroups)
              const nextMembers = new Set(workspaceMemberGroups)
              const nextReadOnly = new Set(readOnlyGroups)
              const nextPermissions = new Set(memberPermissionGroups)
              const nextPaused = new Set(pausedGroups)
              if (creation!==null) {
                if (currentScope!==workspace) return reply(res,409,{message:'请先共享此 DSH 工作区。'})
                if (creation==='1') nextCreation.add(group)
                else nextCreation.delete(group)
              } else if (shareAccess!==null || shareMembers!==null) {
                if (currentScope!==workspace) return reply(res,409,{message:'请先共享此 DSH 工作区。'})
                const access=shareAccess ?? (shareMembers==='1' ? 'operate' : 'off')
                if (access==='read') nextReadOnly.add(group)
                else nextReadOnly.delete(group)
                if (access==='operate') nextMembers.add(group)
                else {
                  nextMembers.delete(group)
                  nextPermissions.delete(group)
                }
              } else if (memberPermissions!==null) {
                if (currentScope!==workspace || !nextMembers.has(group)) {
                  return reply(res,409,{message:'请先将此 DSH 工作区共享给成员。'})
                }
                if (memberPermissions==='1') nextPermissions.add(group)
                else nextPermissions.delete(group)
              } else if (req.method==='POST') {
                if (!currentScope) nextCreation.add(group)
                next.set(group,workspace)
              } else {
                next.delete(group)
                nextCreation.delete(group)
                nextMembers.delete(group)
                nextReadOnly.delete(group)
                nextPermissions.delete(group)
                nextPaused.delete(group)
              }
              await saveScopeRecord(saved,creationScopes,next,shareUngrouped,
                {creation:nextCreation,members:nextMembers,readOnly:nextReadOnly,permissions:nextPermissions,paused:nextPaused})
              groupGrants = next
              creationGroups = nextCreation
              workspaceMemberGroups = nextMembers
              readOnlyGroups = nextReadOnly
              memberPermissionGroups = nextPermissions
              pausedGroups = nextPaused
            } else if (creation!==null) {
              await saveScope(workspace,pending,creation==='1')
            } else if (req.method === 'POST') {
              const entry = available.get(id)
              if (!entry) return reply(res, 404, { message: '会话不可用。' })
              if (otherScopes.has(id)) {
                return reply(res,409,{message:'该会话已在其他范围授权，请先撤销原授权。'})
              }
              if (!pending.has(id) && pending.size >= grantLimit) {
                return reply(res, 409, { message: '当前范围最多授权 '+grantLimit+' 个会话。' })
              }
              pending.set(id, entry)
              await saveScope(workspace,pending)
            } else {
              pending.delete(id)
              await saveScope(workspace,pending)
            }
          }
          const currentGrants = saved.get(workspace) ?? grants
          const displayed = [...new Map([...currentGrants,...entries.filter(item=>memberships.has(item.id) || !otherScopes.has(item.id) || currentGrants.has(item.id))
            .map(item=>[item.id,item])]).values()].sort((a,b)=>b.updatedAt-a.updatedAt)
          syncConnections()
          return reply(res, 200, { online: connected.get(workspace)?.online() ?? false, canCreate:creationScopes.has(workspace),
            shareUngrouped,webConfigAllowed,teamSettings:readTeam(workspace),chatSettings:readChat(workspace),
            groups: groups.map(local=>({id:local.id,title:local.title,shared:groupGrants.get(local.id)===workspace,
              memberAccess:workspace!==defaultScope && groupGrants.get(local.id)===workspace ? memberAccess(local.id) : 'off',
              workspaceShared:workspace!==defaultScope && groupGrants.get(local.id)===workspace && workspaceMemberGroups.has(local.id),
              membersCanChangePermissions:workspace!==defaultScope && groupGrants.get(local.id)===workspace &&
                workspaceMemberGroups.has(local.id) && memberPermissionGroups.has(local.id),
              canCreate:groupGrants.get(local.id)===workspace && creationGroups.has(local.id),
              enabled:groupGrants.get(local.id)===workspace && !pausedGroups.has(local.id),
              sharedElsewhere:groupGrants.has(local.id) && groupGrants.get(local.id)!==workspace})),
            sessions: displayed.map(item => ({ ...item, groups:memberships.get(item.id)??[],
              shared: exposed.get(workspace)?.has(item.id) ?? false, available: available.has(item.id) })) })
        } catch (error) {
          return reply(res, error?.status === 401 ? 401 : 502, { message: '无法读取或更新授权，请检查 VACP 连接。' })
        }
      })
    },
  }))
  return { sync, async maintainRooms(current) {
    if (Date.now()-roomCheckAt>300_000) await refreshRooms(current)
  }, connectionStatus() {
    return {online:[...connected.values()].filter(channel=>channel.online()).length,total:connected.size}
  }, close() { disposed = true; clearTimeout(refreshTimer); disconnect() } }
}
