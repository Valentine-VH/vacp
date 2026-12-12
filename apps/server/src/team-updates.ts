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

// Increment in the same transaction as the successful lease transition. The
// counters are per recipient, so reconnects never need to read room history.
export async function recordTeamCompletion(db:PoolClient,task:string) {
  const {rows}=await db.query<{workspace_id:string;user_id:string}>(`
    INSERT INTO vacp_team_completion_counts AS c(workspace_id,user_id,member_count,leader_count,member_message_id,leader_message_id)
    SELECT r.workspace_id,p.user_id,CASE WHEN role.leader THEN 0 ELSE 1 END,CASE WHEN role.leader THEN 1 ELSE 0 END,
      CASE WHEN role.leader THEN NULL ELSE msg.id END,CASE WHEN role.leader THEN msg.id END
    FROM vacp_mock_tasks t
    JOIN vacp_chat_messages msg ON msg.task_id=COALESCE(t.parent_task_id,t.id)
    JOIN vacp_chat_rooms r ON r.id=msg.room_id
    JOIN vacp_chat_people p ON p.room_id=r.id
    JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id
    LEFT JOIN vacp_chat_room_preferences pref ON pref.room_id=r.id AND pref.user_id=p.user_id
    CROSS JOIN LATERAL (SELECT t.parent_task_id IS NULL AND
      COALESCE(t.team_context->>'targetAgentId',msg.target_node_id::text,t.node_id::text)
        =COALESCE(r.leader_member_id,r.leader_node_id)::text AS leader) role
    WHERE t.id=$1 AND t.status='succeeded' AND t.runtime_error IS NULL AND NOT COALESCE(pref.archived,false)
    ORDER BY p.user_id
    ON CONFLICT(workspace_id,user_id) DO UPDATE SET
      member_count=c.member_count+excluded.member_count,leader_count=c.leader_count+excluded.leader_count,
      member_message_id=COALESCE(excluded.member_message_id,c.member_message_id),
      leader_message_id=COALESCE(excluded.leader_message_id,c.leader_message_id)
    RETURNING workspace_id,user_id
  `,[task])
  // Wake only the relevant subscriptions, and only after COMMIT.
  return () => {
    for (const row of rows) updates.emit('completed:'+row.workspace_id+':'+row.user_id)
  }
}

export function watchTeamCompletions(workspace:string,user:string,notify:()=>void) {
  const key='completed:'+workspace.toLowerCase()+':'+user
  updates.on(key,notify)
  return () => { updates.off(key,notify) }
}

// The caller holds the room lock and has checked the actor's permissions.
export async function deleteChatRoom(db:PoolClient,id:string) {
  await db.query(`DELETE FROM vacp_mock_tasks WHERE (team_context IS NOT NULL AND team_context->>'roomId'=($1::uuid)::text)
    OR id IN (SELECT task_id FROM vacp_chat_messages WHERE room_id=$1::uuid)`,[id])
  await db.query('DELETE FROM vacp_chat_rooms WHERE id=$1',[id])
}
