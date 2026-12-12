import type {ChatMessage} from './ChatTranscript'

// Only values used by Bubble.List itself belong here. The slots read their
// content and actions from the current render, including fresh callbacks.
export function bubbleLayout(messages:readonly ChatMessage[],feedback:boolean,retry:boolean) {
  return messages.map(message=>{
    const {id,role,status,author,timestamp,own,avatar}=message
    const assistant=role==='assistant'
    const waiting=status==='loading'
    const loading=waiting && !message.text && !message.progress && !message.summary && !message.reasoning &&
      !message.steps?.length && !message.files?.length && !message.sources?.length
    const footer=!waiting && status!=='streaming' && Boolean(message.text || message.actions?.length ||
      (assistant && (retry || (feedback && status!=='error'))))
    const announce=!message.progress || status==='error' || status==='aborted'
    return {id,role,status,author,timestamp,own,avatar,loading,footer,announce}
  })
}

export type BubbleLayout=ReturnType<typeof bubbleLayout>

export function sameLayout(a:BubbleLayout,b:BubbleLayout) {
  return a===b || (a.length===b.length && a.every((row,i)=>{
    const other=b[i]
    return row.id===other.id && row.role===other.role && row.status===other.status && row.author===other.author &&
      row.timestamp===other.timestamp && row.own===other.own && row.avatar===other.avatar &&
      row.loading===other.loading && row.footer===other.footer && row.announce===other.announce
  }))
}

export function scrollPosition(el:Pick<HTMLElement,'scrollHeight'|'clientHeight'|'scrollTop'>) {
  const extent=el.scrollHeight-el.clientHeight
  const bottom=extent-el.scrollTop<=8
  return {bottom,top:!bottom && extent>24 && el.scrollTop<=24}
}

// Keep the first bubble at its original screen position. The history loader
// above the list can change height, the latest answer can grow below, and
// native scroll anchoring may already have adjusted scrollTop.
function contentOffset(el:HTMLElement,node:Element) {
  return node.getBoundingClientRect().top+el.scrollTop
}

export function readAnchor(el:HTMLElement,id:ChatMessage['id']) {
  const node=el.lastElementChild?.firstElementChild
  // A page that starts mid-turn gets a different first assistant bubble
  // when its preceding prompt arrives. Keep the next bubble as a fallback.
  const next=node?.nextElementSibling
  const fallback=next ? {node:next,offset:contentOffset(el,next)} : undefined
  return {id,node,top:el.scrollTop,offset:node?contentOffset(el,node):el.scrollHeight,fallback}
}

export function restoredTop(el:HTMLElement,anchor:ReturnType<typeof readAnchor>) {
  const point=anchor.node && !el.contains(anchor.node) ? anchor.fallback : anchor
  if (!point || (point.node && !el.contains(point.node))) return undefined
  const offset=point.node?contentOffset(el,point.node):el.scrollHeight
  return Math.max(0,anchor.top+offset-point.offset)
}

// A local page can prepend synchronously without reporting a loading state.
// An offline request can also return without starting any work.
export function settleAnchor(el:HTMLElement|null|undefined,anchor:ReturnType<typeof readAnchor>,
  firstId:ChatMessage['id']|undefined,loading?:boolean) {
  if (firstId===anchor.id) return loading ? 'pending' : undefined
  return el ? restoredTop(el,anchor) : undefined
}
