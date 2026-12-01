import { createHash, randomUUID } from 'node:crypto'
import { pool } from './database.js'
import { teamChanged } from './team-updates.js'
import { readFileRelaySettings, reserveFileRelay } from './file-relay-settings.js'
import { defaultGatewayModel } from './model-preferences.js'

type Context = {roomId:string;messageId:string;targetAgentId:string}
type TeamTask = {id:string;input:string;context:Context;parentId:string|null;workspace:string}

export async function bindTeamDevice(workspace:string, account:string, instance:string, name:string, files:boolean) {
  const {rows:[node]}=await pool.query<{id:string}>(`
    INSERT INTO vacp_mock_nodes(id,workspace_id,name,credential,last_seen,dsh_account_id,dsh_instance_id,dsh_team_files)
    VALUES($1,$2,$3,$4,now(),$5,$6,$7)
    ON CONFLICT(workspace_id,dsh_account_id,dsh_instance_id) WHERE dsh_account_id IS NOT NULL
    DO UPDATE SET last_seen=now(),name=EXCLUDED.name,dsh_team_files=EXCLUDED.dsh_team_files RETURNING id
  `,[randomUUID(),workspace,name,createHash('sha256').update(randomUUID()).digest('hex'),account,instance,files])
  return node.id
}

export async function claimTeamDshTask(node:string) {
  const db=await pool.connect()
  let releaseFiles:(()=>void)|undefined
  try {
    await db.query('BEGIN')
    await db.query('UPDATE vacp_mock_nodes SET last_seen=now() WHERE id=$1',[node])
    const {rows:[task]}=await db.query<TeamTask>(`
      WITH next AS (
        SELECT t.id FROM vacp_mock_tasks t JOIN vacp_mock_nodes n ON n.id=t.node_id
        JOIN vacp_plugin_accounts a ON a.id=n.dsh_account_id
        JOIN vacp_chat_messages msg ON msg.task_id=COALESCE(t.parent_task_id,t.id)
        JOIN vacp_chat_rooms r ON r.id=msg.room_id AND r.workspace_id=n.workspace_id
        JOIN vacp_chat_agents roster ON roster.room_id=r.id AND roster.node_id=n.id
        JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=a.user_id
        JOIN vacp_members m ON m.workspace_id=r.workspace_id AND m.user_id=a.user_id AND m.role<>'viewer'
        WHERE t.node_id=$1 AND t.status='queued' AND t.dispatch_until>now()
          AND msg.sender_id=a.user_id AND a.expires_at>now()
          AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations
            WHERE account_id=a.id AND workspace_id=r.workspace_id)
          AND NOT EXISTS (SELECT 1 FROM vacp_mock_tasks active
            WHERE active.node_id=$1 AND active.status='running' AND active.lease_until>=now())
        ORDER BY t.created_at,t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED
      )
      UPDATE vacp_mock_tasks t SET status='running',lease_until=now()+interval '6 minutes'
      FROM vacp_mock_nodes n WHERE t.id=(SELECT id FROM next) AND n.id=t.node_id
      RETURNING t.id,t.input,t.team_context AS context,t.parent_task_id AS "parentId",
        n.workspace_id AS workspace
    `,[node])
    if (!task) { await db.query('COMMIT'); return }
    const model=await defaultGatewayModel(db,task.workspace)
    const {rows:files}=task.parentId ? {rows:[]} : await db.query<{name:string;content:Buffer}>(`
      SELECT f.name,CASE WHEN f.cached_bytes IS NULL THEN f.content ELSE c.payload END AS content
      FROM vacp_team_files f LEFT JOIN vacp_team_file_cache c ON c.file_id=f.id AND c.expires_at>now()
      WHERE f.message_id=$1 ORDER BY f.position
    `,[task.context.messageId])
    if (files.length) {
      const settings = await readFileRelaySettings(db)
      const expired=files.some(file=>!file.content)
      if (expired || !settings.enabled || files.length>settings.maxFiles || files.reduce((n,file)=>n+file.content.length,0)>settings.maxTotalKiB*1024) {
        await db.query(`UPDATE vacp_mock_tasks SET status='succeeded',runtime_error=$2 WHERE id=$1`,
          [task.id,expired?'附件缓存已过期，请重新上传。':'附件中转已停用或超过当前限制。'])
        await db.query('COMMIT')
        teamChanged(task.context.roomId)
        return
      }
      releaseFiles=reserveFileRelay(settings.maxConcurrent)
      if (!releaseFiles) {
        await db.query(`UPDATE vacp_mock_tasks SET status='queued',lease_until=NULL WHERE id=$1`,[task.id])
        await db.query('COMMIT')
        return
      }
    }
    const {rows:history}=await db.query(`
      SELECT * FROM (
        SELECT m.id AS "messageId",left(m.body,600) AS content,m.sequence,
          jsonb_build_object('kind','human','id',m.sender_id,'displayName',COALESCE(m.sender_name,u.email)) AS sender
        FROM vacp_chat_messages m JOIN vacp_users u ON u.id=m.sender_id
        WHERE m.room_id=$1 AND m.sequence<(SELECT sequence FROM vacp_chat_messages WHERE id=$2 AND room_id=$1)
          AND m.sequence>COALESCE((
          SELECT max(prior.sequence) FROM vacp_chat_messages prior JOIN vacp_mock_tasks processed ON processed.id=prior.task_id
          WHERE prior.room_id=$1 AND prior.sequence<(SELECT sequence FROM vacp_chat_messages WHERE id=$2 AND room_id=$1)
            AND prior.target_node_id=$3 AND
            processed.status='succeeded' AND processed.runtime_error IS NULL
        ),0) ORDER BY m.sequence DESC LIMIT 10
      ) recent ORDER BY sequence
    `,[task.context.roomId,task.context.messageId,node])
    await db.query('COMMIT')
    teamChanged(task.context.roomId)
    return {releaseFiles,packet:{id:task.id,input:task.input,model,context:{...task.context,history},files:files.map(file=>({
      name:file.name,data:file.content.toString('base64'),
    }))}}
  } catch (error) {
    releaseFiles?.()
    await db.query('ROLLBACK')
    throw error
  } finally { db.release() }
}

export async function finishTeamDshTask(node:string,id:string,result:string|null,error:string|null) {
  const {rows:[updated]} = await pool.query<{room:string}>(`
    UPDATE vacp_mock_tasks t SET status='succeeded',result=$3,runtime_error=$4,live_text=NULL
    FROM vacp_mock_nodes n JOIN vacp_plugin_accounts a ON a.id=n.dsh_account_id
    JOIN vacp_members m ON m.workspace_id=n.workspace_id AND m.user_id=a.user_id AND m.role<>'viewer'
    WHERE t.id=$1 AND t.node_id=$2 AND n.id=$2 AND t.status='running' AND t.lease_until>=now()
      AND a.expires_at>now()
      AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations WHERE account_id=a.id AND workspace_id=n.workspace_id)
    RETURNING t.team_context->>'roomId' AS room
  `,[id,node,result,error])
  if (updated) teamChanged(updated.room)
}

export async function updateTeamDshDraft(node:string,id:string,revision:number,text:string) {
  const {rows:[updated]} = await pool.query<{room:string}>(`
    UPDATE vacp_mock_tasks t SET live_revision=$3,live_text=$4
    FROM vacp_mock_nodes n JOIN vacp_plugin_accounts a ON a.id=n.dsh_account_id
    JOIN vacp_members m ON m.workspace_id=n.workspace_id AND m.user_id=a.user_id AND m.role<>'viewer'
    WHERE t.id=$1 AND t.node_id=$2 AND n.id=$2 AND t.status='running' AND t.lease_until>=now()
      AND t.live_revision<$3 AND a.expires_at>now()
      AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations WHERE account_id=a.id AND workspace_id=n.workspace_id)
    RETURNING t.team_context->>'roomId' AS room
  `,[id,node,revision,text])
  if (updated) teamChanged(updated.room)
}
