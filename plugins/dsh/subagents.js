import { sessionStats } from './session-telemetry.js'
import { sessionPageReader } from './session-history.js'
import { teamSessionPrefix } from './team-run.js'

const localModes = ['one-shot', 'continuable', 'unknown']
const validId = id => typeof id === 'string' && /^[a-z0-9_-]{1,160}$/i.test(id) &&
  !id.toLowerCase().startsWith(teamSessionPrefix)
const title = value => typeof value === 'string' ? value.trim().replace(/\s+/g,' ').slice(0, 200) || undefined : undefined

export function childMetrics(values) {
  return {timing:values?.subagentTiming,tokens:sessionStats(values).totalTokens,
    descriptor:values?.subagent?.seq,turn:values?.turnBoundary?.lastTurn}
}

// Only retain the child summary fields used by the remote chat. No extra full
// Session list scans on token deltas, and no child enters the share catalogue.
export function subagentIndex(items) {
  const index = new Map()
  for (const item of items) {
    if (item.origin !== 'subagent' || !validId(item.sessionId)) continue
    index.set(item.sessionId, {parent: item.parentSessionId, running: item.running === true,
      ...childMetrics(item.projections?.values)})
  }
  return index
}

// A resumed child has independent turns. Its catalogue creation time and
// cumulative duration cannot locate the gaps, nor can a parent's wait calls.
const maxRuns=16
export async function readChildRuns(controller,address,descriptor,signal) {
  const sessionId=address.childSessionId
  if (descriptor===undefined) {
    const projection=await controller.projections({sessionId},signal)
    descriptor=projection?.values?.subagent?.seq
  }
  if (!Number.isSafeInteger(descriptor) || descriptor<0) return []
  const read=sessionPageReader(controller)
  if (!read) return []
  const ends=new Map(), runs=[]
  let beforeSeq
  // Read backwards with the native parent-bound address. Retain no message
  // text, tool arguments, or events inherited by a fork.
  pages: while (!signal.aborted && runs.length<maxRuns) {
    const page=await read({address,beforeSeq,maxMessages:128,
      turnWindow:{minMessages:1,minTurns:maxRuns+1}},signal)
    if (!page?.records?.length) break
    for (let i=page.records.length-1;i>=0;i--) {
      const event=page.records[i].event
      if (runs.length>=maxRuns) break pages
      // Like DSH's timing projection, keep a turn already open at the
      // descriptor, but never pick up a turn completed by the parent.
      const prior=event.seq<=descriptor
      if (prior && (!ends.size || event.type==='turn/end')) break pages
      const turn=event.data?.turn
      if (!Number.isSafeInteger(turn) || turn<0 || !Number.isSafeInteger(event.time) || event.time<0) continue
      if (event.type==='turn/end') ends.set(turn,event.time)
      if (event.type==='turn/start') {
        const end=ends.get(turn)
        if (end!==undefined && end>=event.time) runs.push({turn,start:event.time,end})
        ends.delete(turn)
        if (prior) break pages
      }
    }
    const before=page.records[0].event.seq
    if (!page.hasMore || (before<=descriptor+1 && !ends.size) ||
        (beforeSeq!==undefined && before>=beforeSeq)) break
    beforeSeq=before
  }
  return runs.reverse()
}

// One small cache per authorised watch. Refresh only on turn boundaries,
// cap concurrent native reads and coalesce completed batches into one frame.
export function childRunCache(controller,signal,notify,available) {
  const cache=new Map(), queue=new Map()
  let busy=0, timer
  signal.addEventListener('abort',()=>{queue.clear();cache.clear();clearTimeout(timer)},{once:true})
  function drain() {
    while (!signal.aborted && busy<3 && queue.size) {
      const [id,job]=queue.entries().next().value
      queue.delete(id)
      if (cache.get(id)!==job || !available(id)) continue
      busy++
      const readSignal=AbortSignal.any([signal,AbortSignal.timeout(8000)])
      void readChildRuns(controller,job.address,job.descriptor,readSignal).then(runs=>{
        if (signal.aborted || cache.get(id)!==job) return
        job.runs=runs
        if (!timer) timer=setTimeout(()=>{timer=undefined;notify()},40)
      }).catch(()=>{
        if (cache.get(id)===job) job.retryAfter=Date.now()+15000
      }).finally(()=>{busy--;drain()})
    }
  }
  return (entry,parent,child)=>{
    const {id,mode}=entry
    const key=JSON.stringify([parent,mode,child.descriptor,child.turn,child.timing?.settledMs,
      child.timing?.lastTurnCompleted,child.running])
    const prev=cache.get(id)
    if (prev?.key===key && (!prev.retryAfter || prev.retryAfter>Date.now())) return prev.runs
    const job={key,descriptor:child.descriptor,runs:prev?.descriptor===child.descriptor ? prev?.runs??[] : [],
      address:{kind:'subagent',parentSessionId:parent,childSessionId:id,mode}}
    cache.set(id,job)
    if (!child.running || child.timing?.settledMs!==0) {
      queue.set(id,job)
      drain()
    }
    return job.runs
  }
}

function summary(entry, parent, index, available,history,now) {
  const { id, mode } = entry
  const row = { id, mode, label: title(entry.label), name: title(entry.name) }
  if (mode === 'external') return {...row, status: 'external'}
  const child = index.get(id)
  if (child?.parent !== parent || !available(id)) return {...row, status: 'unavailable'}
  const { running, timing, tokens } = child
  const status = running ? 'running' : timing?.lastTurnCompleted === true ? 'completed'
    : timing?.lastTurnCompleted === false ? 'stopped' : 'inactive'
  const active = timing?.active
  const duration = timing && timing.settledMs + (active
    ? Math.max(0, (running ? now : active.through) - active.since) : 0)
  let runs=history?.(entry,parent,child)
  if (runs && running && Number.isSafeInteger(active?.since) && active.since<=now) {
    runs=[...runs.filter(run=>run.end<=active.since),{start:active.since,end:now,turn:child.turn,live:true}].slice(-maxRuns)
  }
  return {...row, status, tokens, runs, duration: Number.isSafeInteger(duration) && duration >= 0 ? duration : undefined}
}

export function subagentFrame(catalog, target, index, available, history) {
  const items = new Map()
  for (const entry of catalog ?? []) {
    if (!validId(entry?.id) || entry.id === target.id ||
        !(localModes.includes(entry.mode) || entry.mode === 'external')) continue
    items.set(entry.id, entry)
  }
  const now=Date.now()
  const current = target.entry && summary(target.entry, target.address.parentSessionId, index, available,undefined,now)
  const rows=[...items.values()].slice(-128).map(entry=>summary(entry,target.id,index,available,history,now))
  return {type: 'subagents', items:rows, current, total:items.size}
}

export function branchAvailable(root, path, index, available) {
  return path.every((id,i)=>index.get(id)?.parent===(i ? path[i-1] : root) && available(id))
}

// A remote caller supplies only IDs. Resolve every hop from the trusted
// parent catalogue and child header, never treating a child as a root grant.
export async function resolveSubagent(controller, root, branch, index, available, signal) {
  if (typeof branch !== 'string' || branch.length > 960) return
  const path = branch.split('.')
  if (path.length > 8 || new Set([root, ...path]).size !== path.length + 1 || !path.every(validId) ||
      !branchAvailable(root,path,index,available)) return
  let parent = root, target
  let projection = await controller.projections({sessionId: root}, signal)
  for (const id of path) {
    const entry = projection?.values?.subagentCatalog?.find(item => item.id === id)
    if (!entry || !localModes.includes(entry.mode)) return
    projection = await controller.projections({sessionId: id}, signal)
    const identity = projection?.values?.subagent
    if (projection?.kind === 'migration-required' || !Number.isSafeInteger(identity?.seq) || identity.seq < 0 ||
        (entry.mode !== 'unknown' && identity.mode !== entry.mode)) return
    target = {id, entry, path, start: identity.seq,
      address: {kind: 'subagent', parentSessionId: parent, childSessionId: id, mode: entry.mode}}
    parent = id
  }
  return target
}
