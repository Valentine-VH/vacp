import { EventEmitter } from 'node:events'
import type { PoolClient } from 'pg'

const updates = new EventEmitter()
updates.setMaxListeners(0)

export function teamChanged(room: string) {
  updates.emit(room)
}

export function watchTeam(room: string, notify: () => void) {
  updates.on(room,notify)
  return () => { updates.off(room,notify) }
}

// The caller holds the room lock and has checked the actor's permissions.
export async function deleteChatRoom(db:PoolClient,id:string) {
  await db.query(`DELETE FROM vacp_mock_tasks WHERE (team_context IS NOT NULL AND team_context->>'roomId'=($1::uuid)::text)
    OR id IN (SELECT task_id FROM vacp_chat_messages WHERE room_id=$1::uuid)`,[id])
  await db.query('DELETE FROM vacp_chat_rooms WHERE id=$1',[id])
}
