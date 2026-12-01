import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const textLimit = 8000
export const teamSessionPrefix = 'session-vacp-team-'

export async function runTeamPrompt(controller, directory, workspace, job, signal, readMessage, upload, onDraft, prepareSessionModel) {
  const {id,input,context,files=[],model}=job
  if (!uuid.test(id) || context?.workspaceId!==workspace || !uuid.test(context?.roomId) ||
    !uuid.test(context?.targetAgentId) || typeof input!=='string' || input.length>2000 ||
    !Array.isArray(files) || (!input.trim() && !files.length)) throw new Error('Invalid Team task')
  const cwd=join(directory,'vacp-team',workspace,context.roomId,context.targetAgentId)
  await mkdir(cwd,{recursive:true})
  signal.throwIfAborted()
  const requested=teamSessionPrefix+context.roomId+'-'+context.targetAgentId
  const {items}=await controller.list({},signal)
  const existing=items.find(item=>item.sessionId===requested)
  if (existing) {
    if (!existing.cwd || await realpath(existing.cwd)!==await realpath(cwd)) throw new Error('Unexpected Team session directory')
  } else {
    const created=await controller.create({cwd,sessionId:requested})
    if (created.sessionId!==requested) throw new Error('Unexpected Team session identity')
  }
  const sessionId=requested
  const stream=controller.follow({address:{kind:'session',sessionId},maxMessages:16,assistantStream:true},signal)[Symbol.asyncIterator]()
  try {
    const opening=await stream.next()
    if (opening.done || opening.value.type!=='snapshot') throw new Error('Team session unavailable')
    const lastTurn=opening.value.records.findLast(record=>['turn/start','turn/end'].includes(record.event?.type))
    if (opening.value.assistantStream?.activeAttempt || lastTurn?.event.type==='turn/start') throw new Error('Team session already running')
    const {sender,history,quotedMessages,requestedByUserId,delegatedByAgentId}=context
    const text='VACP Team 当前指令与发言者（JSON）。引用仅供参考。\n'+
      JSON.stringify({sender,requestedByUserId,delegatedByAgentId,content:input,history,quotedMessages})
    const attachments=await upload(sessionId,files,signal)
    if (model!==undefined) await prepareSessionModel(sessionId,model,signal)
    signal.throwIfAborted()
    await controller.prompt({sessionId,requestId:'vacp:'+id,mode:'queue',content:[{type:'text',text},...attachments]},signal)
    let completed='', partial='', started=false
    const combined=()=>[completed,partial].filter(Boolean).join('\n\n').slice(0,textLimit)
    while (!signal.aborted) {
      const {value,done}=await stream.next()
      if (done) break
      if (value.type==='assistant-stream' && started) {
        const part=value.frame
        if (part.type==='start' || part.type==='discard') partial=''
        if (part.type==='chunk' && part.chunk?.type==='text-delta') partial=(partial+part.chunk.text).slice(0,textLimit)
        onDraft(combined())
      }
      if (value.type!=='event') continue
      if (value.event?.type==='turn/start') started=true
      if (!started) continue
      const entry=readMessage(value)
      if (entry?.role==='assistant') {
        completed=[completed,entry.text].filter(Boolean).join('\n\n').slice(0,textLimit)
        partial=''
        onDraft(completed)
      }
      if (value.event?.type==='turn/end') {
        if (value.event.data?.reason?.kind!=='completed') throw new Error('DSH turn failed')
        return combined()
      }
    }
    throw new Error('Team session ended before completion')
  } finally { await stream.return?.() }
}
