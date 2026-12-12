import type { TeamMessage } from './team-room-feed'
import type { Api } from './transport'

type Row=TeamMessage & {tag:string}
type Page={ids:string[];items:Row[];more:boolean}
type Cache=Pick<Storage,'getItem'|'setItem'|'removeItem'>
const prefix='vacp:team-history:v1:'
const indexKey=prefix+'index'
const pending=new Set(['queued','running','waiting','offline','unknown'])
const active=(item:Row)=>pending.has(item.agentStatus??'') || item.childTasks.some(child=>pending.has(child.status))
const valid=(item:Row)=>typeof item?.id==='string' && /^[a-f0-9]{24}$/.test(item.tag) && Array.isArray(item.childTasks)

// The disk cache is a dictionary, not a cursor. Only IDs freshly confirmed
// by the room endpoint may be displayed, even when the cache is complete.
export function createTeamHistory(api:Api,origin:string,user:string,path:string,store?:Cache) {
  const key=prefix+JSON.stringify([origin,user,path])
  let cached=new Map<string,Row>()
  let generation=0
  let messages:Row[]=[]
  let earlier=false,closed=false,changed=false
  let saveTimer:ReturnType<typeof setTimeout>|undefined
  let lastCheck=0
  try {
    const entries=JSON.parse(store?.getItem(key)??'[]')
    if (Array.isArray(entries)) for (const item of entries.slice(-160)) if (valid(item)) cached.set(item.id,item)
  } catch { /* Storage is optional. */ }

  function save() {
    saveTimer=undefined
    if (!store || !changed || closed) return
    try {
      const retained:string[]=[]
      let size=2
      for (const item of [...cached.values()].reverse()) {
        const json=JSON.stringify(item)
        if (size+json.length+1>200_000) continue
        retained.push(json)
        size+=json.length+1
      }
      const index:unknown=JSON.parse(store.getItem(indexKey)??'[]')
      const keys:string[]=Array.isArray(index)?index.filter(k=>typeof k==='string' && k.startsWith(prefix+'[') && k!==key):[]
      while (keys.length>=5) store.removeItem(keys.shift()!)
      store.setItem(indexKey,JSON.stringify([...keys,key]))
      store.setItem(key,'['+retained.reverse().join(',')+']')
      changed=false
    } catch { /* A full cache must never interrupt a conversation. */ }
  }

  function clear() {
    generation++
    clearTimeout(saveTimer)
    saveTimer=undefined
    messages=[]
    cached.clear()
    earlier=changed=false
    try {store?.removeItem(key)} catch { /* Storage is optional. */ }
  }

  async function read(older:boolean) {
    const current=generation
    const before=older?messages[0]?.id:undefined
    const after=older?undefined:messages.at(-1)?.id
    const reconcile=Date.now()-lastCheck>=120_000
    const watched=after?messages.filter((m,i)=>active(m) || (reconcile && i>=messages.length-40)):[]
    const updates=new Map<string,Row>()
    let ids:string[]=[],more=false
    // Recheck older pending jobs even after a burst has moved them off page one.
    for (let index=0;index<Math.max(1,watched.length);index+=60) {
      const watch=watched.slice(index,index+60)
      const known=(after?watch:[...cached.values()]).map(({id,tag})=>({id,tag}))
      const page=await api<Page>(path+'/sync','POST',{
        before,after:ids.at(-1)??after,known,watch:watch.map(item=>item.id),
      })
      if (closed || current!==generation) return
      if (!Array.isArray(page.ids) || !Array.isArray(page.items) || !page.items.every(valid) ||
          (page.more && !page.ids.length)) throw new Error('消息同步响应不完整')
      ids.push(...page.ids)
      more=page.more
      for (const item of page.items) updates.set(item.id,item)
    }
    const added=ids.map(id=>{
      const item=updates.get(id)??cached.get(id)
      if (!item) throw new Error('缺少消息内容，请重新同步')
      return item
    })
    if (!after) earlier=more
    if (after && reconcile) lastCheck=Date.now()
    if (!after && !before) lastCheck=Date.now()
    if (updates.size || added.length) {
      const existing=updates.size ? messages.map(item=>updates.get(item.id)??item) : messages
      messages=before ? added.concat(existing) : existing.concat(added)
      // Keep recently viewed rows last for eviction. A large row can be
      // skipped on disk, so pagination never depends on cache size.
      for (const item of messages.slice(-160)) {
        cached.delete(item.id)
        cached.set(item.id,item)
      }
      if (cached.size>160) cached=new Map([...cached].slice(-160))
      if (updates.size) {
        changed=true
        if (!saveTimer) saveTimer=setTimeout(save,1500)
      }
    }
    return {messages,earlier,catchUp:Boolean(after && more)}
  }
  return {
    read,clear,
    close(){clearTimeout(saveTimer);save();closed=true},
  }
}
export type TeamHistory=ReturnType<typeof createTeamHistory>
