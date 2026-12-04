type TimelineEvent = {seq:number;time:number;turn?:number;duration?:number;startSeq?:number}
type TimeWindow = {start:number;end:number}

export function layoutTraceTime(rows:readonly TimelineEvent[]) {
  const windows:TimeWindow[]=[]
  const rounds=new Map<number,TimeWindow>()
  let loose:TimeWindow|undefined
  for (const row of rows) {
    let window=row.turn===undefined ? loose : rounds.get(row.turn)
    const start=row.time-(row.duration??0)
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
  const bands:TimeWindow[]=[]
  for (const window of windows.sort((a,b)=>a.start-b.start)) {
    const previous=bands.at(-1)
    if (previous && previous.end>=window.start) previous.end=Math.max(previous.end,window.end)
    else bands.push({...window})
  }
  const duration=bands.reduce((sum,band)=>sum+band.end-band.start,0)
  const scale=Math.min(0.052,4800/Math.max(duration,1))
  const gap=14
  let width=5
  const placed=bands.map(band=>{
    const offset=width
    width+=(band.end-band.start)*scale+gap
    return {...band,offset}
  })
  function position(time:number) {
    const band=placed.find(item=>time>=item.start && time<=item.end)
    return band ? band.offset+(time-band.start)*scale : 5
  }
  const ticks=[...rounds].map(([turn,window])=>({turn,offset:position(window.start),duration:window.end-window.start}))
    .sort((a,b)=>a.offset-b.offset || a.turn-b.turn)
  const labelOffsets=[...new Set(ticks.map(tick=>tick.offset))]
  const labels=labelOffsets.map((offset,index)=>({
    offset,width:(labelOffsets[index+1]??width)-offset,rounds:ticks.filter(tick=>tick.offset===offset),
  }))
  const intervals=new Map(rows.map(row=>[row.seq,{start:position(row.time-(row.duration??0)),end:position(row.time)}]))
  return {width,labels,intervals}
}
