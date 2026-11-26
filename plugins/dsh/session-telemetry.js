const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
const identifier = value => typeof value === 'string' && /^[\w./:-]{1,100}$/.test(value) ? value : undefined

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
    case 'tool/call': return {...entry,name:identifier(data?.name),callId:identifier(data?.callId)}
    case 'tool/result': return {...entry,callId:identifier(data?.message?.source?.callId),
      result:data?.message?.isError || data?.error ? 'error':'completed'}
    case 'compaction/end': return {...entry,compactionId:identifier(data?.compactionId),result:data?.error?'error':'completed'}
  }
}
