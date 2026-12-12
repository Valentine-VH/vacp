import type { ServerResponse } from 'node:http'
import { pool } from './database.js'
import { browserSessionHash } from './identity.js'
import { isMobileRequest, mobileSessionHash, type MobileRequest } from './mobile-access.js'

type Grant={workspace:string;room:string;uid:string;mobile:boolean;token:string}
type Group={grant:Grant;streams:Set<ServerResponse>}
const groups=new Map<string,Group>()
let timer:ReturnType<typeof setInterval>|undefined
let checking=false

// Subscribe only after actor() and room() succeed. Keep no positive
// authorization cache: each sweep validates both membership and this session.
export function watchRoomAccess(req:MobileRequest,workspace:string,room:string,uid:string,response:ServerResponse) {
  const mobile=isMobileRequest(req)
  const token=mobile?mobileSessionHash(req):browserSessionHash(req)
  const grant={workspace:workspace.toLowerCase(),room:room.toLowerCase(),uid,mobile,token}
  const key=JSON.stringify(grant)
  const group=groups.get(key)??{grant,streams:new Set<ServerResponse>()}
  groups.set(key,group)
  group.streams.add(response)
  if (!timer) {
    timer=setInterval(checkRoomAccess,5000)
    timer.unref()
  }
  response.once('close',()=>{
    group.streams.delete(response)
    if (!group.streams.size && groups.get(key)===group) groups.delete(key)
    if (!groups.size) {clearInterval(timer);timer=undefined}
  })
}

function closeGroup(group:Group) {
  for (const stream of group.streams) if (!stream.writableEnded) stream.end()
}

export function revokeRoomAccess(room:string,uid?:string) {
  for (const group of groups.values()) {
    if (group.grant.room===room.toLowerCase() && (!uid || uid===group.grant.uid)) closeGroup(group)
  }
}

export async function checkRoomAccess() {
  if (checking || !groups.size) return
  checking=true
  const batch=[...groups.values()]
  try {
    const {rows}=await pool.query<{idx:number}>(`
      SELECT b.idx FROM jsonb_to_recordset($1::jsonb)
        AS b(idx int,workspace uuid,room uuid,uid uuid,mobile boolean,token text)
      JOIN vacp_chat_rooms r ON r.id=b.room AND r.workspace_id=b.workspace
      JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=b.uid
      JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id
      WHERE CASE WHEN b.mobile THEN EXISTS (
        SELECT 1 FROM vacp_mobile_sessions s WHERE s.access_hash=b.token AND s.user_id=b.uid
          AND s.access_until>now() AND s.expires_at>now()
      ) ELSE EXISTS (
        SELECT 1 FROM vacp_sessions s WHERE s.token=b.token AND s.user_id=b.uid AND s.expires_at>now()
      ) END
    `,[JSON.stringify(batch.map(({grant},idx)=>({...grant,idx})))])
    const valid=new Set(rows.map(row=>row.idx))
    batch.forEach((group,idx)=>{
      if (!valid.has(idx)) return closeGroup(group)
      for (const stream of group.streams) {
        if (!stream.writableEnded && !stream.write(': heartbeat\n\n')) stream.end()
      }
    })
  } catch {
    for (const group of batch) closeGroup(group)
  } finally { checking=false }
}
