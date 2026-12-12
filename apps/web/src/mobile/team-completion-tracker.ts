export type TeamCompletion = 'member' | 'leader'
type Totals = Record<TeamCompletion,number>

// Stay mounted through reconnects. A burst while the phone sleeps needs only
// one Android alert per category, including when distinct tasks end together.
export function completionTracker(notify:(kind:TeamCompletion)=>void) {
  let last:Totals | undefined
  return (frame:string)=>{
    let next:Totals
    try { next=JSON.parse(frame) } catch { return }
    if (!next || !Number.isSafeInteger(next.member) || !Number.isSafeInteger(next.leader)
      || next.member<0 || next.leader<0) return
    if (!last) { last=next;return }
    for (const kind of ['member','leader'] as const) {
      if (next[kind]<=last[kind]) continue
      last[kind]=next[kind]
      notify(kind)
    }
  }
}
