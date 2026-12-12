import type { NotificationTarget } from '@vacp/web/mobile-workbench'

type Store=Pick<Storage,'getItem'|'setItem'>
type Entry={key:string;at:number;route:NotificationTarget}
const slot='vacp.notification-routes.v1'
const lifetime=7*24*3600*1000
const isId=(value:unknown):value is string=>typeof value==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
const isSession=(value:unknown):value is string=>typeof value==='string' && /^[a-z0-9_-]{1,160}$/i.test(value)
function isDevice(value:unknown) {
  if (typeof value!=='string' || value.length>73)return false
  const parts=value.split('~')
  return parts.length<=2 && parts.every(isId)
}
function isOrigin(value:unknown) {
  if(typeof value!=='string' || value.length>512)return false
  try {
    const url=new URL(value)
    return (url.protocol==='https:' || url.protocol==='http:') && url.origin===value
  } catch {return false}
}

// Do not put destinations, origins or account IDs into an exported Android
// intent. Persist a short-lived one-use lookup with exactly the route fields.
function route(value?:NotificationTarget):NotificationTarget|undefined {
  if(!value || !isOrigin(value.origin) || !isId(value.userId) ||
    (value.workspaceId!=='' && !isId(value.workspaceId)))return
  const {origin,userId,workspaceId,target}=value
  if(!target)return
  if(target.kind==='chat' && isSession(target.id) && isDevice(target.deviceId) && isSession(target.group) &&
    (target.view==='mine' || target.view==='space') && (workspaceId || target.view==='mine')){
    return {origin,userId,workspaceId,target:{kind:'chat',id:target.id,deviceId:target.deviceId,group:target.group,view:target.view}}
  }
  if(workspaceId && (target.kind==='room'||target.kind==='task') && isId(target.id)){
    return {origin,userId,workspaceId,target:{kind:target.kind,id:target.id}}
  }
}

function entries(storage:Store,now:number):Entry[] {
  // A read error must not overwrite a valid index with an empty one.
  const raw=storage.getItem(slot)
  try {
    const data=JSON.parse(raw??'[]')
    if(Array.isArray(data))return data.slice(0,32).flatMap(e=>{
      if(!isId(e?.key) || !Number.isSafeInteger(e.at) || e.at<0 || e.at>now || now-e.at>=lifetime)return []
      const destination=route(e.route)
      return destination?[{key:e.key,at:e.at,route:destination}]:[]
    })
  } catch { /* Ignore a corrupted index. */ }
  return []
}

export function rememberNotification(storage:Store,target:NotificationTarget,now=Date.now()) {
  const destination=route(target)
  if(!destination || !Number.isSafeInteger(now) || now<0)return
  try{
    const key=crypto.randomUUID()
    storage.setItem(slot,JSON.stringify([{key,at:now,route:destination},...entries(storage,now).slice(0,31)]))
    return key
  }catch{return undefined}
}
export function consumeNotification(storage:Store,key:string,now=Date.now()) {
  if(!isId(key) || !Number.isSafeInteger(now) || now<0)return
  try{
    const data=entries(storage,now)
    const entry=data.find(e=>e.key===key)
    storage.setItem(slot,JSON.stringify(data.filter(e=>e.key!==key)))
    return entry?.route
  }catch{return}
}

type Listen=(onOpen:(event:{token:string})=>void)=>Promise<{remove():Promise<void>}>

// Capacitor replays the cold-start event on registration. Use the very same
// single-use lookup for that event and for clicks while the app is running.
export function listenNotificationOpens(storage:Store,listen:Listen,open:(target:NotificationTarget)=>void) {
  let active=true
  const subscribe=async()=>listen(event=>{
    if(!active || !event)return
    const target=consumeNotification(storage,event.token)
    if(target)open(target)
  })
  const listener=subscribe().catch(()=>undefined)
  return ()=>{
    if(!active)return
    active=false
    void listener.then(handle=>handle?.remove()).catch(()=>{})
  }
}
