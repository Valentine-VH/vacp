const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
const identifier = value => typeof value === 'string' && /^[\w./:-]{1,100}$/.test(value) ? value : undefined
// 单行摘要：取首行、压缩空白并截断，用于工具参数与命令参数的展示。
const oneLine = value => value.trim().split('\n')[0].replace(/\s+/g,' ').slice(0,200)

// 工具参数摘要：尽力解析原始 JSON，按优先级取首个非空字符串字段；解析失败或无可取字段返回 undefined。
export function argSummary(raw) {
  if (typeof raw !== 'string') return
  let parsed
  try { parsed = JSON.parse(raw) } catch { return }
  if (!parsed || typeof parsed !== 'object') return
  if (!Array.isArray(parsed) && !Object.keys(parsed).length) return '空参数 {}'
  for (const key of ['title','description','command','cmd','path','pattern','url','query','name']) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim()) return oneLine(value)
  }
}

export function sessionStats(values={}) {
  const {sessionStats:activity,tokenUsage:usage,contextPressure:context}=values
  const input=usage && [usage.uncachedInputTokens,usage.cacheReadTokens,usage.cacheWriteTokens]
  const totalInput=input?.every(value=>count(value)!==undefined) ? input.reduce((sum,value)=>sum+value,0) : undefined
  const totalTokens=totalInput!==undefined && count(usage.outputTokens)!==undefined ? count(totalInput+usage.outputTokens) : undefined
  const used=count(context?.projectedTokens)??count(context?.pressureTokens)
  const window=count(context?.contextWindow)
  return {turns:count(activity?.turns),steps:count(activity?.steps),totalTokens,
    tokensPerSecond:activity?.decodeMs>0 && count(activity.decodeTokens)!==undefined ? activity.decodeTokens*1000/activity.decodeMs : undefined,
    cachePercent:totalInput>0 ? usage.cacheReadTokens*100/totalInput : undefined,
    contextPercent:window>0 && used!==undefined ? used*100/window : undefined,
  }
}

// Report schema errors without transmitting arbitrary tool output, paths or credentials.
function validationDetail(data) {
  const parts=data?.message?.content
  const message=Array.isArray(parts) ? parts.find(part=>part?.type==='text')?.text : parts
  const text=typeof message==='string' ? message : data?.error?.message
  if (typeof text!=='string') return
  const missing=/^(?:Error:\s*)?invalid arguments:\s*missing required property ["']([\w.\[\]-]{1,80})["']/i.exec(text)
  if (missing) return '缺少必填参数 '+missing[1]
  if (/^(?:Error:\s*)?invalid arguments:/i.test(text)) return '参数校验失败'
}

export function traceEvent(event) {
  if (!event || count(event.seq)===undefined || count(event.time)===undefined) return
  const {seq,time,type,data}=event
  const entry={seq,time,type,turn:count(data?.turn),step:count(data?.step)}
  switch(type) {
    case 'user/message': {
      const source=data?.source?.kind
      if (source==='user') return entry
      if (['runtime-context','skill-catalog','time-context','model-selection'].includes(source)) {
        return {...entry,type:'context/update'}
      }
      return
    }
    case 'assistant/message': return entry
    case 'turn/start':
    case 'step/start': return entry
    case 'compaction/start': return {...entry,compactionId:identifier(data?.compactionId)}
    case 'turn/end':
    case 'step/end': {
      const reason=data?.reason?.kind
      return {...entry,result:['completed','error','canceled','cancelled','aborted'].includes(reason)?reason:undefined}
    }
    case 'request/header': return {...entry,name:identifier(data?.header?.config?.model)}
    case 'tool/call': return {...entry,name:identifier(data?.name),callId:identifier(data?.callId),detail:argSummary(data?.arguments)}
    // 斜杠命令执行轨迹：run 携带命令名与参数摘要，done 按宿主 kind 映射结果。
    case 'command/run': return {...entry,name:identifier(data?.name),
      detail:typeof data?.args==='string' && data.args.trim() ? oneLine(data.args) : undefined}
    case 'command/done': return {...entry,result:data?.kind==='error'?'error':'completed'}
    case 'tool/result': {
      const failed=data?.message?.isError || data?.error
      const detail=failed && validationDetail(data)
      return {...entry,callId:identifier(data?.message?.source?.callId ?? data?.message?.toolCallId ?? data?.callId),
        result:failed ? 'error':'completed',...(detail?{detail}:{})}
    }
    case 'compaction/end': return {...entry,compactionId:identifier(data?.compactionId),result:data?.error?'error':'completed'}
  }
}
