type TimelineEvent = {seq:number;time:number;turn?:number;duration?:number;lane?:string}
type TimeWindow = {start:number;end:number}

function mergedWindows(windows:TimeWindow[]) {
  const bands:TimeWindow[]=[]
  for (const window of windows.sort((a,b)=>a.start-b.start)) {
    const previous=bands.at(-1)
    if (previous && previous.end>=window.start) previous.end=Math.max(previous.end,window.end)
    else bands.push({...window})
  }
  return bands
}

// Use elapsed time, not the sum of concurrent tool calls.
export function occupiedTime(rows:readonly {startTime:number;time:number}[]) {
  return mergedWindows(rows.map(row=>({start:row.startTime,end:row.time})))
    .reduce((sum,span)=>sum+(span.end-span.start),0)
}

export function layoutTraceTime(rows:readonly TimelineEvent[]) {
  const windows:TimeWindow[]=[]
  const rounds=new Map<number,TimeWindow>()
  let loose:TimeWindow|undefined
  // The detail list is sorted by duration. Walk the original event order
  // when grouping records without a turn number into consecutive windows.
  for (const row of [...rows].sort((a,b)=>a.seq-b.seq)) {
    let window=row.turn===undefined ? loose : rounds.get(row.turn)
    const start=row.time-(row.duration??0)
    // A child can outlive the parent turn or run between two turns. Keep
    // the child's actual interval without moving either parent boundary.
    if (row.lane==='subagent') {
      windows.push({start,end:row.time})
      continue
    }
    if (!window) {
      window={start,end:row.time}
      windows.push(window)
      if (row.turn!==undefined) rounds.set(row.turn,window)
    } else {
      window.start=Math.min(window.start,start)
      window.end=Math.max(window.end,row.time)
    }
    loose=row.turn===undefined ? window : undefined
  }
  // Overlapping intervals share a time axis. Compress only the idle gaps between them.
  const bands=mergedWindows(windows)
  const duration=bands.reduce((sum,band)=>sum+(band.end-band.start),0)
  // Logical coordinates, rendered as percentages of the actual drawer width.
  // Reserve a small break between turns without stretching any single lane.
  const width=1000, inset=5, gaps=Math.max(0,bands.length-1)
  const gap=Math.min(14,200/Math.max(1,gaps))
  const scale=(width-2*inset-gap*gaps)/Math.max(duration,1)
  let cursor=inset
  const placed=bands.map(band=>{
    const offset=cursor
    cursor+=(band.end-band.start)*scale+gap
    return {...band,offset}
  })
  function position(time:number) {
    const band=placed.find(item=>time>=item.start && time<=item.end)
    return band ? band.offset+(time-band.start)*scale : inset
  }
  const ticks=[...rounds].map(([turn,window])=>({turn,offset:position(window.start),duration:window.end-window.start}))
    .sort((a,b)=>a.offset-b.offset || a.turn-b.turn)
  const labelOffsets=[...new Set(ticks.map(tick=>tick.offset))]
  const labels=labelOffsets.map((offset,index)=>({
    offset,width:(labelOffsets[index+1]??width)-offset,rounds:ticks.filter(tick=>tick.offset===offset),
  }))
  const intervals=new Map(rows.map(row=>[row.seq,{start:position(row.time-(row.duration??0)),end:position(row.time)}]))
  // Tick times exclude the same idle gaps as the intervals.
  const ruler=(duration>1 ? [0,Math.round(duration/2),duration] : duration ? [0,duration] : [0]).map(ms=>{
    let remaining=ms
    for (const band of placed) {
      const span=band.end-band.start
      if (remaining<=span) return {ms,offset:band.offset+remaining*scale}
      remaining-=span
    }
    return {ms,offset:inset}
  })
  return {width,labels,intervals,ruler}
}
