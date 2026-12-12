export type TeamCompletion = 'member' | 'leader'
type Target={kind:'room'|'task';id:string}
type Totals = Record<TeamCompletion,number> & {targets?:Partial<Record<TeamCompletion,Target>>}

// Stay mounted through reconnects. A burst while the phone sleeps needs only
// one Android alert per category, including when distinct tasks end together.
export function completionTracker(notify:(kind:TeamCompletion,target?:Target)=>void) {
  let last:Record<TeamCompletion,number> | undefined
  return (frame:string)=>{
    let next:Totals
    try { next=JSON.parse(frame) } catch { return }
    if (!next || !Number.isSafeInteger(next.member) || !Number.isSafeInteger(next.leader)
      || next.member<0 || next.leader<0) return
    if (!last) {last={member:next.member,leader:next.leader};return}
    for (const kind of ['member','leader'] as const) {
      if (next[kind]<=last[kind]) continue
      last[kind]=next[kind]
      const target=next.targets?.[kind]
      if(target && (target.kind==='room' || target.kind==='task') && typeof target.id==='string'
        && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(target.id))notify(kind,{kind:target.kind,id:target.id})
      else notify(kind)
    }
  }
}
