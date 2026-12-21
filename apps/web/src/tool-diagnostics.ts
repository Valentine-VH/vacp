type Event = {
  seq:number; type:string; turn?:number; callId?:string; name?:string; result?:string
  detail?:string; duration?:number; time:number
}

export type ToolRun = {
  seq:number; time:number; name:string; turn?:number; input?:string; error?:string
  result?:string; duration?:number; callId?:string; streak:number
}

// Rows come from the bounded trace window. A missing start or end is not proof of failure.
export function toolDiagnostics(rows:readonly Event[]) {
  const open=new Map<string,ToolRun>()
  const runs:ToolRun[]=[]
  const streaks=new Map<string,ToolRun>()
  let turn:number|undefined
  for (const row of rows) {
    if (row.type==='turn/start' || (row.turn!==undefined && turn!==row.turn)) {
      turn=row.turn
      streaks.clear()
      open.clear()
    }
    if (row.type==='tool/call' && row.name && row.name!=='wait_agent') {
      const run={seq:row.seq,time:row.time,name:row.name,turn,input:row.detail,callId:row.callId,streak:0}
      runs.push(run)
      if (row.callId) open.set(row.callId,run)
    }
    if (row.type!=='tool/result' || !row.callId) continue
    const run=open.get(row.callId)
    if (!run) continue
    open.delete(row.callId)
    run.result=row.result
    run.duration=row.duration
    if (row.result==='error') {
      run.error=row.detail
      run.streak=(streaks.get(run.name)?.streak??0)+1
      streaks.delete(run.name)
      streaks.set(run.name,run)
    } else if (row.result==='completed') {
      streaks.delete(run.name)
    }
  }
  const summary=new Map<string,{total:number;failed:number;completed:number}>()
  for (const run of runs) {
    const counts=summary.get(run.name)??{total:0,failed:0,completed:0}
    counts.total++
    if (run.result==='error') counts.failed++
    if (run.result==='completed') counts.completed++
    summary.set(run.name,counts)
  }
  const latest=[...streaks.values()].filter(run=>run.streak>=3).at(-1)
  return {runs,summary,latest}
}
