import { WebSocket } from 'ws'
import { devices, deviceKey } from './agent-presence.js'
import { digest } from './crypto.js'
import { pool } from './database.js'
import { canCreateIn, defaultScope, sessionView, visibleGroups, type ChatAccess, type Device } from './dsh-session-access.js'

type GroupRequest = {id:string; known?:string}
type Recent = {scope:string|null;native_session:string;sent_at:Date}
// Only coalesce concurrent reads. Visibility and catalogue tags are evaluated per request.
const pendingReceipts=new Map<string,Promise<Recent[]>>()
type Entry = ReturnType<typeof sessionView> & {scope:string;lastSentAt?:number}
type GroupResult = {
  id:string; available:boolean; unavailableReason?:'unauthorized'|'offline'
  syncedAt?:number; createScope?:string; tag?:string; sessions?:Entry[]
}

// Requests without a workspace can see the same native session over multiple routes.
export const catalogueScopeOrder=(a:Device,b:Device)=>
  Number(b.workspace===defaultScope)-Number(a.workspace===defaultScope) || a.workspace.localeCompare(b.workspace)

// The old single-group endpoint and the batch endpoint share the exact same
// authorization, scope precedence, and receipt rules.
export async function readCatalogues(access:ChatAccess,id:string,online:Device[],requested:GroupRequest[]):Promise<GroupResult[]> {
  const wanted=new Set(requested.map(group=>group.id))
  const names=new Set<string>()
  const scopes=new Set<string>()
  for (const device of online) {
    const visible=new Set(visibleGroups(device,access.userId).map(group=>group.id).filter(key=>wanted.has(key)))
    if (!visible.size) continue
    scopes.add(device.workspace)
    for (const session of device.sessions.values()) {
      if (session.groups.some(key=>visible.has(key))) names.add(session.id)
    }
  }
  const sent=new Map<string,number>()
  if (names.size) {
    const params=[access.userId,id,[...names],scopes.has(defaultScope),[...scopes].filter(key=>key!==defaultScope)]
    const key=digest(JSON.stringify(params))
    const pending=pendingReceipts.get(key)??pool.query<Recent>(`
      SELECT workspace_id AS scope,native_session,max(created_at) AS sent_at FROM vacp_remote_prompts
      WHERE user_id=$1 AND device_route=$2 AND status='accepted' AND native_session=ANY($3::text[])
        AND ((workspace_id IS NULL AND $4::boolean) OR workspace_id=ANY($5::uuid[]))
      GROUP BY workspace_id,native_session
    `,params).then(result=>result.rows).finally(()=>pendingReceipts.delete(key))
    pendingReceipts.set(key,pending)
    const rows=await pending
    for (const row of rows) sent.set((row.scope??defaultScope)+'/'+row.native_session,row.sent_at.getTime())
  }

  // A catalogue or grant may have changed during the DB read. Do not render
  // from the old sessions, or treat a client's hash as an authorization.
  const sources=online.filter(device=>devices.get(deviceKey(device.workspace,id))===device && device.ready &&
    device.ws.readyState===WebSocket.OPEN)
    .sort(catalogueScopeOrder)
  const groups=new Map<string,{devices:Device[];entries:Map<string,Entry>}>()
  for (const source of sources) {
    const visible=new Set<string>()
    for (const {id:key} of visibleGroups(source,access.userId)) {
      if (!wanted.has(key) || visible.has(key)) continue
      visible.add(key)
      if (!groups.has(key)) groups.set(key,{devices:[],entries:new Map()})
      groups.get(key)!.devices.push(source)
    }
    for (const session of source.sessions.values()) {
      let entry:Entry|undefined
      for (const key of session.groups) {
        if (!visible.has(key)) continue
        const entries=groups.get(key)!.entries
        if (entries.has(session.id)) continue
        entry??={...sessionView(source,access,session),scope:source.workspace,lastSentAt:sent.get(source.workspace+'/'+session.id)}
        entries.set(session.id,entry)
      }
    }
  }
  // Leave headroom for the Android transport envelope. Keep groups atomic
  // and return an ordered prefix so the client can request the remainder.
  const result:GroupResult[]=[]
  let bytes=0
  for (const {id:key,known} of requested) {
    const group=groups.get(key)
    if (!group) {
      result.push({id:key,available:false,unavailableReason:sources.length?'unauthorized':'offline',sessions:[]})
      continue
    }
    const createScope=group.devices.find(device=>canCreateIn(device,key,access.userId))?.workspace
    const syncedAt=Math.max(...group.devices.map(device=>device.catalogueAt??0))
    const sessions=[...group.entries.values()].sort((a,b)=>b.updatedAt-a.updatedAt)
    // Exclude the heartbeat timestamp. Include permissions, activity and last
    // send time, so even a title-only or read-only change replaces the list.
    const serialized=JSON.stringify([key,createScope,sessions])
    const tag=digest(serialized).slice(0,24)
    if (known!==tag) {
      bytes+=Buffer.byteLength(serialized)
      if (result.length && bytes>4*1024*1024) break
    }
    result.push({id:key,available:true,syncedAt,createScope,tag,...(known===tag?{}:{sessions})})
  }
  return result
}
