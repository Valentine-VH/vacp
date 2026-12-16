// Shared with messageRows. Runtime failures are stored as succeeded + runtime_error.
export const rootProblemCases = `WHEN n.dsh_account_id IS NOT NULL AND t.status='running' AND t.lease_until<now() THEN 'unknown'
  WHEN EXISTS (
    SELECT 1 FROM vacp_mock_tasks lost JOIN vacp_mock_nodes source ON source.id=lost.node_id
    WHERE lost.parent_task_id=t.id AND source.dsh_account_id IS NOT NULL AND lost.status='running' AND lost.lease_until<now()
  ) THEN 'unknown'
  WHEN t.runtime_error IS NOT NULL THEN 'failed'
  WHEN (t.status='queued' OR (t.status='running' AND t.lease_until<now()))
    AND t.dispatch_until<=now() THEN 'expired'`
export const childProblemCases = `WHEN child.runtime_error IS NOT NULL THEN 'failed'
  WHEN worker.dsh_account_id IS NOT NULL AND child.status='running' AND child.lease_until<now() THEN 'unknown'
  WHEN child.status<>'succeeded' AND child.dispatch_until<=now()
    AND (child.lease_until IS NULL OR child.lease_until<now()) THEN 'expired'`

// Correlate both lookups to the authorized room. Running tasks may overlap; only
// the newest task-bearing turn (by the history cursor) can keep a failure visible.
export const roomActivityFields = `
  EXISTS (
    SELECT 1 FROM vacp_mock_tasks active
    JOIN vacp_chat_messages msg ON msg.task_id=COALESCE(active.parent_task_id,active.id)
    WHERE active.status='running' AND active.lease_until>=now() AND active.runtime_error IS NULL
      AND active.team_context->>'roomId'=r.id::text AND msg.room_id=r.id
  ) AS "activeTask",
  ARRAY(
    WITH latest AS (
      SELECT msg.task_id FROM vacp_chat_messages msg
      WHERE msg.room_id=r.id AND msg.task_id IS NOT NULL
      ORDER BY COALESCE(msg.sequence,-1) DESC,msg.created_at DESC,msg.id DESC LIMIT 1
    )
    SELECT CASE ${rootProblemCases} END FROM latest
      JOIN vacp_mock_tasks t ON t.id=latest.task_id JOIN vacp_mock_nodes n ON n.id=t.node_id
    UNION ALL
    SELECT CASE ${childProblemCases} END FROM latest
      JOIN vacp_mock_tasks child ON child.parent_task_id=latest.task_id
      JOIN vacp_mock_nodes worker ON worker.id=child.node_id
  ) AS "latestProblems"`

export type RoomActivity = { activeTask:boolean; latestProblems:('failed'|'unknown'|'expired'|null)[] }

// Queued, offline and waiting for delegation are not user questions.
export function activityStatus({activeTask,latestProblems}:RoomActivity) {
  return activeTask ? 'running' : latestProblems.includes('failed') ? 'error' : null
}
