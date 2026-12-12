import type { Api } from './mobile/transport'

export type GroupCatalogue<T> = {
  available:boolean; syncedAt?:number; unavailableReason?:'unauthorized'|'offline'
  createScope?:string; sessions?:T[]; tag?:string
}

type Reading<T>={id:string;data:GroupCatalogue<T>}

type CachedGroup<T>={tag:string;sessions:T[]}
// A device can be remounted by tab navigation. Retain versions together with
// their rows, never expose a saved title until this request confirms access.
export function createCatalogueCache<T>(limit=8) {
  const devices=new Map<string,Map<string,CachedGroup<T>>>()
  return {
    open(origin:string,user:string,path:string) {
      const key=JSON.stringify([origin,user,path])
      let snapshot=devices.get(key)??new Map<string,CachedGroup<T>>()
      let hydrate=true
      return {
        versions:()=>new Map([...snapshot].map(([id,entry])=>[id,entry.tag])),
        clear(){devices.delete(key);snapshot=new Map()},
        accept(readings:Reading<T>[]) {
          const next=new Map<string,CachedGroup<T>>()
          let count=0
          const result=readings.map(({id,data})=>{
            if (!data.available || !data.tag) return {id,data}
            const saved=snapshot.get(id)
            const sessions=data.sessions??(data.tag===saved?.tag?saved.sessions:undefined)
            if (!sessions) throw new Error('会话目录缓存不完整')
            count+=sessions.length
            next.set(id,{sessions,tag:data.tag})
            return {id,data:hydrate && !data.sessions ? {...data,sessions} : data}
          })
          hydrate=false
          snapshot=next
          devices.delete(key)
          if (next.size && count<=5000) devices.set(key,next)
          if (devices.size>limit) devices.delete(devices.keys().next().value!)
          return result
        },
      }
    },
  }
}

export function mergeCatalogueSessions<T extends {group?:string;updatedAt?:number}>(
  previous:T[],ids:string[],readings:Reading<T>[],retainOffline:boolean,
) {
  const keep=new Set(ids)
  const updates:T[]=[]
  for (const {id,data} of readings) {
    if (data.available) {
      if (!data.sessions) continue
      keep.delete(id)
      for (const session of data.sessions) updates.push({...session,group:id})
    } else if (!retainOffline || data.unavailableReason!=='offline') keep.delete(id)
  }
  if (!updates.length && previous.every(item=>keep.has(item.group??''))) return previous
  return previous.filter(item=>keep.has(item.group??'')).concat(updates)
    .sort((a,b)=>(b.updatedAt??0)-(a.updatedAt??0))
}

// A missing sessions array means "keep this group", never "no sessions".
export async function loadCatalogues<T>(api:Api,path:string,ids:string[],known:ReadonlyMap<string,string>,batch:boolean) {
  if (!batch) {
    const results=await Promise.allSettled(ids.map(id=>api<GroupCatalogue<T>>(path+'?group='+encodeURIComponent(id))))
    return results.flatMap((result,index)=>{
      if (result.status==='fulfilled') return [{id:ids[index],data:result.value}]
      if ([401,403,404].includes(result.reason?.status)) return [{id:ids[index],data:{available:false,unavailableReason:'unauthorized' as const,sessions:[]}}]
      return []
    })
  }
  const readings:Reading<T>[]=[]
  while (readings.length<ids.length) {
    const slice=ids.slice(readings.length,readings.length+1000)
    const {groups}=await api<{groups:(GroupCatalogue<T>&{id:string})[]}>(path,'POST',{
      groups:slice.map(id=>({id,known:known.get(id)})),
    })
    if (!groups.length || groups.length>slice.length) throw new Error('工作区目录响应不完整')
    for (const [index,data] of groups.entries()) {
      if (data.id!==slice[index] || (data.available && !Array.isArray(data.sessions) &&
        (!data.tag || data.tag!==known.get(data.id)))) throw new Error('工作区目录版本不一致')
      readings.push({id:data.id,data})
    }
  }
  return readings
}
