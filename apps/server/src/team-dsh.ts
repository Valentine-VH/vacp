import { createHash, randomUUID } from 'node:crypto'
import { pool } from './database.js'
import { recordTeamCompletion, teamChanged } from './team-updates.js'
import { promptFiles, readFileRelaySettings, reserveFileRelay } from './file-relay-settings.js'
import { HttpException, ServiceUnavailableException } from '@nestjs/common'
import { cacheTeamFiles, defaultTTLHours } from './team-file-cache.js'
import { defaultGatewayModel } from './model-preferences.js'
import { readGitReport } from './team-git.js'
import { uuid } from './identity.js'
import type { PoolClient } from 'pg'

import { projectSession } from './team-project-session.js'

type Context = {projectId?:string;dshTeamwork?:boolean;workspaceId:string;roomId:string;messageId:string;targetAgentId:string;requestedByUserId:string;binding?:'fixed'|'task';canDelegate?:boolean;delegated?:boolean;modelAlias?:string;executingModel?:string;gitMode?:'worktree'|'diff';parallel?:boolean}
type TeamTask = {id:string;input:string;context:Context;parentId:string|null;workspace:string;lease:string}
type Role = {id:string;name:string}
type Peer = {id:string;node_id:string;host:string|null;roleCapable:boolean;name:string;binding:'fixed'|'task';duty:'worker'|'reviewer';
  instructions:string;config_version:number;roles:Role[];online:boolean;busy:boolean}
type Roster = {leaderName:string;roles:Role[];peers:Peer[]}
type Delegation = {input:string;peer:Peer;role?:Role}

// Recheck room membership and device sharing both when offering a repair and when
// accepting it. Existing file metadata (including expired files) is never revived.
const recoverableImages = `
  FROM vacp_mock_tasks t JOIN vacp_available_team_nodes n ON n.id=t.node_id
  JOIN vacp_chat_messages msg ON msg.task_id=COALESCE(t.parent_task_id,t.id)
  JOIN vacp_chat_rooms r ON r.id=msg.room_id AND r.workspace_id=n.workspace_id
  JOIN vacp_team_roster_v2 roster ON roster.room_id=r.id AND roster.node_id=n.id AND roster.member_id::text=t.team_context->>'targetAgentId'
  JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=msg.sender_id
  JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id AND m.role<>'viewer'
  LEFT JOIN vacp_workspace_cache_policy pol ON pol.workspace_id=r.workspace_id
  WHERE t.node_id=$1 AND n.dsh_account_id IS NOT NULL AND (n.owner_id=p.user_id OR (r.kind='group' AND n.dsh_team_shared))
    AND t.status='succeeded' AND t.runtime_error IS NULL AND t.team_context ? 'nativeSessionId'
    AND t.created_at>now()-LEAST(COALESCE(pol.ttl_hours,$2),72)*interval '1 hour'
    AND position('](' in t.result)>0 AND t.result ~* '[.](png|jpe?g|gif|webp)'
    AND NOT EXISTS(SELECT 1 FROM vacp_team_files f WHERE f.task_id=t.id)`

export async function missingTeamImages(node:string) {
  const limits=await readFileRelaySettings(pool)
  if (!limits.enabled) return []
  const {rows}=await pool.query(`SELECT t.id,r.id AS room,roster.member_id AS member,t.team_context->>'binding' AS binding,
    t.team_context->>'projectId' AS "projectId",
    CASE WHEN t.team_context->>'nativeSessionId'='session-vacp-team-' || (t.team_context->>'projectSessionKey')
      THEN t.team_context->>'projectSessionKey' END AS "projectSessionKey",
    t.team_context->>'nativeSessionId' AS session,t.team_context->>'requestedByUserId' AS requester,t.input,t.result
    ${recoverableImages} ORDER BY t.created_at DESC LIMIT 8`,[node,defaultTTLHours])
  return rows.map(({result,input,...job})=>({...job,limits,inputDigest:createHash('sha256').update(input).digest('hex'),digest:createHash('sha256').update(result).digest('hex')}))
}

export async function restoreTeamImages(node:string,task:string,files:unknown[]) {
  const db=await pool.connect()
  let release:(()=>void)|undefined
  try {
    await db.query('BEGIN')
    const {rows:[entry]}=await db.query(`SELECT r.id AS room,r.workspace_id AS workspace,msg.id AS message,t.result
      ${recoverableImages} AND t.id=$3 FOR UPDATE OF t`,[node,defaultTTLHours,task])
    if (entry && !(await db.query('SELECT 1 FROM vacp_team_files WHERE task_id=$1 LIMIT 1',[task])).rowCount) {
      const settings=await readFileRelaySettings(db)
      const images=promptFiles(files,settings)
      if (!images.length || images.some(f=>!entry.result.includes(f.name) || !/\.(?:png|jpe?g|gif|webp)$/i.test(f.name))) throw new Error('Unexpected recovered image')
      release=reserveFileRelay(settings.maxConcurrent)
      if (!release) throw new ServiceUnavailableException()
      await cacheTeamFiles(db,entry.workspace,entry.message,images,task)
    }
    await db.query('COMMIT')
    if (entry) teamChanged(entry.room)
  } catch (e) {await db.query('ROLLBACK');throw e}
  finally {release?.();db.release()}
}

// Look up logical members, including several sessions hosted by the same device.
// The human who started this task must still be allowed to use both ends.
async function collaborators(db:PoolClient, context:Context):Promise<Roster|undefined> {
  const {rows:[leader]}=await db.query<{name:string;roles:Role[]}>(`
    SELECT leader.display_name AS name,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',role.id,'name',role.name) ORDER BY role.name),'[]'::jsonb)
       FROM vacp_team_roles role WHERE role.room_id=r.id) AS roles
    FROM vacp_chat_rooms r JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=$3
    JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id AND m.role<>'viewer'
    JOIN vacp_team_roster_v2 leader ON leader.room_id=r.id AND leader.member_id=$2
    JOIN vacp_available_team_nodes ln ON ln.id=leader.node_id AND ln.workspace_id=r.workspace_id
    WHERE r.id=$1 AND r.kind='group' AND COALESCE(r.leader_member_id,r.leader_node_id)=leader.member_id
      AND (ln.owner_id=p.user_id OR ln.dsh_team_shared)
  `,[context.roomId,context.targetAgentId,context.requestedByUserId])
  if (!leader) return
  const {rows:peers}=await db.query<Peer>(`
    SELECT a.member_id AS id,a.node_id,n.dsh_instance_id AS host,(n.dsh_account_id IS NOT NULL AND n.dsh_team_members) AS "roleCapable",
      a.display_name AS name,a.binding,a.duty,a.instructions,a.config_version,
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('id',role.id,'name',role.name) ORDER BY role.name),'[]'::jsonb)
        FROM vacp_team_roles role WHERE role.room_id=a.room_id AND role.id=ANY(a.role_ids)) AS roles,
      n.last_seen>now()-interval '20 seconds' AS online, EXISTS (
        SELECT 1 FROM vacp_mock_tasks active JOIN vacp_mock_nodes host ON host.id=active.node_id
        WHERE host.dsh_instance_id=n.dsh_instance_id AND active.status='running' AND active.lease_until>=now()
      ) AS busy
    FROM vacp_team_roster_v2 a JOIN vacp_available_team_nodes n ON n.id=a.node_id AND n.workspace_id=$4
    WHERE a.room_id=$1 AND a.member_id<>$2
      AND (n.owner_id=$3 OR n.dsh_team_shared) AND (a.config_version=0 OR n.dsh_team_members)
    ORDER BY a.joined_at,a.member_id
  `,[context.roomId,context.targetAgentId,context.requestedByUserId,context.workspaceId])
  return {leaderName:leader.name,roles:leader.roles,peers}
}

function resolveDelegations(actions:unknown,roster:Roster|undefined):Delegation[]|string {
  const invalid='无法委派，请检查当前房间成员、Leader 和设备执行授权。'
  if (!roster || !Array.isArray(actions) || actions.length<1 || actions.length>4) return invalid
  const requests:{input:string;role?:Role;choices:Peer[]}[]=[]
  for (const action of actions) {
    if (!action || typeof action.input!=='string' || !action.input.trim() || action.input.length>2000) return invalid
    const byRole=action.roleId!==undefined
    if (byRole===(action.targetAgentId!==undefined)) return invalid
    const key=byRole?action.roleId:action.targetAgentId
    if (typeof key!=='string' || !uuid.test(key)) return invalid
    if (action.duty!==undefined && (!byRole || !['worker','reviewer'].includes(action.duty))) return invalid
    const id=key.toLowerCase()
    const role=byRole ? roster.roles.find(r=>r.id===id) : undefined
    if (byRole && !role) return '无法委派，业务角色不在当前房间。'
    const choices=roster.peers.filter(p=>role
      ? p.roleCapable && p.roles.some(r=>r.id===id) && (!action.duty || p.duty===action.duty)
      : p.id===id)
    const duty=action.duty==='reviewer'?'复核':action.duty==='worker'?'执行':''
    if (!choices.length) return role ? `缺少可派发的「${role.name}」${duty}成员，请配置成员角色、职责或设备授权后重新发起。` : invalid
    requests.push({input:action.input.trim(),role,choices})
  }

  // Resolve the entire (at most four-action) batch before writing any children.
  // Pin named targets first. Backtrack when a multi-role member is the only fit for another action.
  const order=requests.map((_,i)=>i).sort((a,b)=>Number(!!requests[a].role)-Number(!!requests[b].role) ||
    requests[a].choices.length-requests[b].choices.length)
  const plan:Delegation[]=[]
  function match(index:number):boolean {
    if (index===order.length) return true
    const slot=order[index],{input,role,choices}=requests[slot]
    const rank=(p:Peer)=>!p.online ? 2 : Number(p.busy || plan.some(entry=>entry.peer.host===p.host))
    const available=choices.filter(p=>!plan.some(entry=>entry.peer.id===p.id)).sort((a,b)=>rank(a)-rank(b))
    for (const peer of available) {
      plan[slot]={input,role,peer}
      if (match(index+1)) return true
      delete plan[slot]
    }
    return false
  }
  if (match(0)) return plan
  const roles=[...new Set(requests.flatMap(r=>r.role?[r.role.name]:[]))]
  return roles.length ? `「${roles.join('、')}」可分派成员不足，每人每轮只能接一项，请调整分工或补充成员。` : invalid
}

export async function delegateTeamDshTask(node:string,id:string,lease:string,actions:unknown) {
  const db=await pool.connect()
  try {
    await db.query('BEGIN')
    // Roster edits lock the room before touching pending tasks. Take the same order so
    // configuration changes either precede the match or invalidate the newly queued child.
    await db.query(`SELECT r.id FROM vacp_chat_rooms r JOIN vacp_chat_messages m ON m.room_id=r.id
      JOIN vacp_mock_tasks t ON t.id=m.task_id WHERE t.id=$1 AND t.node_id=$2 AND t.lease=$3
      FOR SHARE OF r`,[id,node,lease])
    const {rows:[parent]}=await db.query<TeamTask & {late:boolean}>(`
      SELECT id,team_context AS context,lease_until<now() AS late FROM vacp_mock_tasks
      WHERE id=$1 AND node_id=$2 AND status='running' AND lease=$3 AND lease_until>=now()-interval '10 minutes'
        AND is_chat AND parent_task_id IS NULL AND team_context->>'canDelegate'='true'
        AND NOT team_context ? 'delegated' FOR UPDATE
    `,[id,node,lease])
    if (!parent) {await db.query('COMMIT');return}
    const roster=await collaborators(db,parent.context)
    // A late delivery may complete existing work, never start new work on another host.
    const assignments=parent.late ? '分工请求已过期，未启动子任务。请核实后重新派发。' : resolveDelegations(actions,roster)
    if (typeof assignments!=='string' && roster) {
      for (const {input,role,peer} of assignments) {
        const child={workspaceId:parent.context.workspaceId,dshTeamwork:parent.context.dshTeamwork,
          roomId:parent.context.roomId,messageId:parent.context.messageId,requestedByUserId:parent.context.requestedByUserId,
          parentTaskId:id,delegatedByAgentId:parent.context.targetAgentId,targetAgentId:peer.id,
          sender:{kind:'agent',id:parent.context.targetAgentId,displayName:roster.leaderName},
          ...(role && {requestedRoleId:role.id,requestedRoleName:role.name}),
          canDelegate:false,dshDelegation:true,memberName:peer.name,memberVersion:peer.config_version,binding:peer.binding,
          ...projectSession(parent.context.projectId,parent.context.workspaceId,parent.context.roomId,peer.id,peer.binding==='task'),
          duty:peer.duty,roles:peer.roles,instructions:peer.instructions}
        await db.query(`INSERT INTO vacp_mock_tasks (id,node_id,input,is_chat,team_context,dispatch_until,parent_task_id,delegation_key)
          VALUES($1,$2,$3,true,$4,now()+interval '10 minutes',$5,$6)`,
          [randomUUID(),peer.node_id,input,child,id,peer.id])
      }
      await db.query(`UPDATE vacp_mock_tasks SET status='queued',lease=NULL,lease_until=NULL,live_text=NULL,live_revision=0,
        team_context=team_context || '{"delegated":true}'::jsonb,dispatch_until=now()+interval '25 minutes' WHERE id=$1`,[id])
    } else {
      await db.query(`UPDATE vacp_mock_tasks SET status='succeeded',live_text=NULL,runtime_error=$2 WHERE id=$1`,[id,assignments])
    }
    await db.query('COMMIT')
    teamChanged(parent.context.roomId)
  } catch(error) {await db.query('ROLLBACK');throw error} finally {db.release()}
}

export async function bindTeamDevice(workspace:string, account:string, instance:string, name:string, files:boolean, members:boolean,shared=false) {
  const {rows:[node]}=await pool.query<{id:string}>(`
    INSERT INTO vacp_mock_nodes(id,workspace_id,name,credential,last_seen,dsh_account_id,dsh_instance_id,dsh_team_files,dsh_team_members,dsh_team_shared)
    VALUES($1,$2,$3,$4,now(),$5,$6,$7,$8,$9)
    ON CONFLICT(workspace_id,dsh_account_id,dsh_instance_id) WHERE dsh_account_id IS NOT NULL
    DO UPDATE SET last_seen=now(),name=EXCLUDED.name,dsh_team_files=EXCLUDED.dsh_team_files,
      dsh_team_members=EXCLUDED.dsh_team_members,dsh_team_shared=EXCLUDED.dsh_team_shared RETURNING id
  `,[randomUUID(),workspace,name,createHash('sha256').update(randomUUID()).digest('hex'),account,instance,files,members,shared])
  return node.id
}

export async function disableTeamDevice(workspace:string,account:string,instance:string) {
  const db=await pool.connect()
  try {
    await db.query('BEGIN')
    const {rows:[node]}=await db.query(`UPDATE vacp_mock_nodes SET last_seen=NULL,dsh_team_members=false,
      dsh_team_files=false,dsh_team_shared=false WHERE workspace_id=$1 AND dsh_account_id=$2 AND dsh_instance_id=$3
      RETURNING id`,[workspace,account,instance])
    if (node) await db.query(`UPDATE vacp_mock_tasks SET status='succeeded',runtime_error='设备已关闭 Team 执行'
      WHERE node_id=$1 AND is_chat AND status='queued'`,[node.id])
    await db.query('COMMIT')
  } catch(error) {await db.query('ROLLBACK');throw error} finally {db.release()}
}

export async function claimTeamDshTask(node:string) {
  const db=await pool.connect()
  let releaseFiles:(()=>void)|undefined
  try {
    await db.query('BEGIN')
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended(dsh_instance_id::text, 105)) FROM vacp_mock_nodes WHERE id=$1',[node])
    await db.query('UPDATE vacp_mock_nodes SET last_seen=now() WHERE id=$1 AND last_seen IS NOT NULL',[node])
    const {rows:[task]}=await db.query<TeamTask>(`
      WITH next AS (
        SELECT t.id FROM vacp_mock_tasks t JOIN vacp_available_team_nodes n ON n.id=t.node_id AND n.dsh_account_id IS NOT NULL
        JOIN vacp_chat_messages msg ON msg.task_id=COALESCE(t.parent_task_id,t.id)
        JOIN vacp_chat_rooms r ON r.id=msg.room_id AND r.workspace_id=n.workspace_id
        JOIN vacp_team_roster_v2 roster ON roster.room_id=r.id AND roster.node_id=n.id
          AND roster.member_id::text=t.team_context->>'targetAgentId'
        JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=msg.sender_id
        JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id AND m.role<>'viewer'
        WHERE t.node_id=$1 AND t.status='queued' AND t.dispatch_until>now()
          AND (t.parent_task_id IS NULL OR EXISTS (SELECT 1 FROM vacp_mock_tasks root
            WHERE root.id=t.parent_task_id AND root.status='queued' AND root.runtime_error IS NULL))
          AND (roster.config_version=0 OR n.dsh_team_members)
          AND (msg.sender_id=n.owner_id OR (r.kind='group' AND n.dsh_team_shared))
          AND (NOT t.team_context ? 'delegated' OR t.team_context ? 'parallel' OR roster.member_id=COALESCE(r.leader_member_id,r.leader_node_id))
          AND (NOT t.team_context ?| ARRAY['gitMode','parallel'] OR n.owner_id=msg.sender_id)
          AND (NOT t.team_context ? 'dshDelegation' OR EXISTS (
            SELECT 1 FROM vacp_team_roster_v2 leader JOIN vacp_available_team_nodes ln ON ln.id=leader.node_id
            WHERE leader.room_id=r.id AND leader.member_id=COALESCE(r.leader_member_id,r.leader_node_id)
              AND leader.member_id::text=t.team_context->>'delegatedByAgentId' AND (ln.owner_id=msg.sender_id OR ln.dsh_team_shared)))
          -- Never summarize an unconfirmed DSH result. Its original lease can still report back.
          AND NOT EXISTS (SELECT 1 FROM vacp_mock_tasks c JOIN vacp_mock_nodes worker ON worker.id=c.node_id
            WHERE c.parent_task_id=t.id AND ((c.status='running' AND (c.lease_until>=now() OR worker.dsh_account_id IS NOT NULL))
              OR (c.status='queued' AND c.dispatch_until>now())))
          AND (t.parent_task_id IS NOT NULL OR NOT EXISTS (
            SELECT 1 FROM vacp_mock_tasks waiting WHERE waiting.node_id=t.node_id AND waiting.status='queued'
              AND waiting.team_context ? 'delegated' AND waiting.dispatch_until>now()
              AND waiting.team_context->>'roomId'=t.team_context->>'roomId'
              AND waiting.team_context->>'targetAgentId'=t.team_context->>'targetAgentId'
              AND (waiting.created_at,waiting.id)<(t.created_at,t.id)))
          AND (SELECT count(*)<4 AND count(*) FILTER (WHERE
            t.team_context->>'gitMode' IS DISTINCT FROM 'worktree' OR active.team_context->>'gitMode' IS DISTINCT FROM 'worktree'
            OR (t.team_context->>'boardTaskId',t.team_context->>'targetAgentId') IS NOT DISTINCT FROM
               (active.team_context->>'boardTaskId',active.team_context->>'targetAgentId')
          )=0
            FROM vacp_mock_tasks active JOIN vacp_mock_nodes host ON host.id=active.node_id
            WHERE host.dsh_instance_id=n.dsh_instance_id AND active.status='running' AND active.lease_until>=now())
        ORDER BY t.created_at,t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED
      )
      UPDATE vacp_mock_tasks t SET status='running',lease=$2,lease_until=now()+interval '6 minutes'
      FROM vacp_mock_nodes n WHERE t.id=(SELECT id FROM next) AND n.id=t.node_id
      RETURNING t.id,t.input,t.team_context AS context,t.parent_task_id AS "parentId",
        n.workspace_id AS workspace,t.lease
    `,[node,randomUUID()])
    if (!task) { await db.query('COMMIT'); return }
    const model=task.context.modelAlias??task.context.executingModel??await defaultGatewayModel(db,task.workspace)
    if (model) {
      if (!(await db.query('SELECT 1 FROM vacp_gateway_routes WHERE workspace_id=$1 AND alias=$2 AND enabled',[task.workspace,model])).rowCount) {
        await db.query("UPDATE vacp_mock_tasks SET status='succeeded',runtime_error='所选模型已停用，请选择其他模型重新派发' WHERE id=$1",[task.id])
        await db.query('COMMIT')
        teamChanged(task.context.roomId)
        return
      }
      await db.query("UPDATE vacp_mock_tasks SET team_context=team_context || jsonb_build_object('executingModel',$2::text) WHERE id=$1",[task.id,model])
    }
    const {rows:files}=task.parentId || task.context.delegated ? {rows:[]} : await db.query<{name:string;content:Buffer}>(`
      SELECT f.name,CASE WHEN f.cached_bytes IS NULL THEN f.content ELSE c.payload END AS content
      FROM vacp_team_files f LEFT JOIN vacp_team_file_cache c ON c.file_id=f.id AND c.expires_at>now()
      WHERE f.message_id=$1 AND f.task_id IS NULL ORDER BY f.position
    `,[task.context.messageId])
    const settings = await readFileRelaySettings(db)
    if (files.length) {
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
    const roster=task.context.canDelegate && !task.context.delegated ? await collaborators(db,task.context) : undefined
    const {rows:childResults}=task.context.delegated ? await db.query(`
      SELECT team_context->>'targetAgentId' AS "memberId",team_context->>'memberName' AS name,input,
        CASE WHEN runtime_error IS NOT NULL THEN 'failed' WHEN status='succeeded' THEN 'completed'
          WHEN status='running' THEN 'unknown' ELSE 'expired' END AS status,
        COALESCE(result,runtime_error) AS result,team_git->>'branch' AS branch FROM vacp_mock_tasks WHERE parent_task_id=$1 ORDER BY created_at,id
    `,[task.id]) : {rows:[]}
    const {rows:history}=task.context.binding==='task' || task.parentId || task.context.delegated ? {rows:[]} : await db.query(`
      SELECT * FROM (
        SELECT m.id AS "messageId",left(m.body,600) AS content,m.sequence,
          jsonb_build_object('kind','human','id',m.sender_id,'displayName',COALESCE(u.nickname,u.email)) AS sender
        FROM vacp_chat_messages m JOIN vacp_users u ON u.id=m.sender_id
        WHERE m.room_id=$1 AND NOT EXISTS (SELECT 1 FROM vacp_mock_tasks scoped
          WHERE scoped.id=m.task_id AND scoped.team_context ? 'projectId')
          AND m.sequence<(SELECT sequence FROM vacp_chat_messages WHERE id=$2 AND room_id=$1)
          AND m.sequence>COALESCE((
          SELECT max(prior.sequence) FROM vacp_chat_messages prior JOIN vacp_mock_tasks processed ON processed.id=prior.task_id
          WHERE prior.room_id=$1 AND prior.sequence<(SELECT sequence FROM vacp_chat_messages WHERE id=$2 AND room_id=$1)
            AND NOT (processed.team_context ? 'projectId') AND processed.team_context->>'targetAgentId'=$3 AND
            processed.status='succeeded' AND processed.runtime_error IS NULL
        ),0) ORDER BY m.sequence DESC LIMIT 10
      ) recent ORDER BY sequence
    `,[task.context.roomId,task.context.messageId,task.context.targetAgentId])
    await db.query('COMMIT')
    teamChanged(task.context.roomId)
    return {releaseFiles,packet:{id:task.id,lease:task.lease,input:task.input,model,
      outputLimits:{enabled:settings.enabled,maxFiles:settings.maxFiles,maxTotalKiB:Math.min(256,settings.maxTotalKiB)},context:{...task.context,history,
      ...(roster && {roleDelegation:true,delegationRoles:roster.roles}),
      collaborators:roster?.peers.map(({id,name,duty,roles,online})=>({id,name,duty,roles,online}))??[],childResults},files:files.map(file=>({
      name:file.name,data:file.content.toString('base64'),
    }))}}
  } catch (error) {
    releaseFiles?.()
    await db.query('ROLLBACK')
    throw error
  } finally { db.release() }
}

export type TeamProcess = {kind:'progress'|'tool'|'thinking';text:string}[]

export async function finishTeamDshTask(node:string,id:string,result:string|null,error:string|null,nativeSessionId:string|null=null,lease:string|null=null,files?:unknown,process?:TeamProcess,git?:unknown) {
  const db=await pool.connect()
  let release:(()=>void)|undefined
  try {
    await db.query('BEGIN')
    const {rows:[updated]} = await db.query<{room:string;workspace:string;message:string}>(`
    UPDATE vacp_mock_tasks t SET status='succeeded',result=$3,runtime_error=$4,live_text=NULL,team_process=COALESCE($7::jsonb,t.team_process),
      team_git=CASE WHEN t.team_context ? 'gitMode' AND t.lease=$6::uuid THEN $8::jsonb END,
      team_context=CASE WHEN $5::text='session-vacp-team-' || (t.team_context->>'projectSessionKey')
        OR $5::text='session-vacp-team-' || CASE WHEN t.team_context->>'binding'='task'
          THEN t.id::text ELSE (t.team_context->>'roomId') || '-' || (t.team_context->>'targetAgentId') END
        THEN t.team_context || jsonb_build_object('nativeSessionId',$5::text) ELSE t.team_context END
    FROM vacp_mock_nodes n JOIN vacp_plugin_accounts a ON a.id=n.dsh_account_id
    JOIN vacp_members m ON m.workspace_id=n.workspace_id AND m.user_id=a.user_id AND m.role<>'viewer'
    WHERE t.id=$1 AND t.node_id=$2 AND n.id=$2 AND t.status='running'
      AND (t.lease_until>=now() OR (t.lease=$6::uuid AND t.lease_until>=now()-interval '10 minutes' AND EXISTS (
        SELECT 1 FROM vacp_chat_messages msg
        LEFT JOIN vacp_project_tasks b ON b.id=msg.project_task_id AND b.last_message_id=msg.id
          AND b.room_id=msg.room_id AND b.owner_id=msg.sender_id
        JOIN vacp_chat_rooms r ON r.id=msg.room_id
        JOIN vacp_chat_people person ON person.room_id=r.id AND person.user_id=msg.sender_id
        JOIN vacp_available_team_nodes host ON host.id=t.node_id AND host.workspace_id=r.workspace_id
        JOIN vacp_team_roster_v2 roster ON roster.room_id=r.id AND roster.node_id=host.id
          AND roster.member_id::text=t.team_context->>'targetAgentId'
        JOIN vacp_effective_members requester ON requester.user_id=msg.sender_id AND requester.workspace_id=r.workspace_id
        JOIN vacp_mock_tasks root ON root.id=msg.task_id
        WHERE msg.task_id=COALESCE(t.parent_task_id,t.id) AND b.accepted_at IS NULL AND requester.role<>'viewer'
          AND (msg.project_task_id IS NULL OR b.id IS NOT NULL)
          AND (host.owner_id=msg.sender_id OR (r.kind='group' AND host.dsh_team_shared))
          AND (t.parent_task_id IS NULL OR root.status='queued')
      )))
      AND (t.lease=$6::uuid OR ($6 IS NULL AND NOT t.team_context ? 'delegated')) AND a.expires_at>now()
      AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations WHERE account_id=a.id AND workspace_id=n.workspace_id)
    RETURNING t.team_context->>'roomId' AS room,n.workspace_id AS workspace,t.team_context->>'messageId' AS message
  `,[id,node,result,error,nativeSessionId,lease,process && JSON.stringify(process),readGitReport(git)])
    if (updated && lease && !error && Array.isArray(files) && files.length) {
      try {
        const settings=await readFileRelaySettings(db)
        const validated=promptFiles(files,settings)
        release=reserveFileRelay(settings.maxConcurrent)
        if (!release) throw new ServiceUnavailableException('附件中转繁忙，请稍后重新发布。')
        await cacheTeamFiles(db,updated.workspace,updated.message,validated,id)
      } catch (cause) {
        if (!(cause instanceof HttpException)) throw cause
        await db.query("UPDATE vacp_mock_tasks SET result=left(result,7800) || $2 WHERE id=$1",[id,'\n\n文件未同步：'+cause.message])
      }
    }
    const notify=updated && error===null ? await recordTeamCompletion(db,id) : undefined
    await db.query('COMMIT')
    notify?.()
    if (updated) teamChanged(updated.room)
  } catch (cause) {await db.query('ROLLBACK');throw cause}
  finally {release?.();db.release()}
}

export async function updateTeamDshDraft(node:string,id:string,revision:number,text:string,lease:string|null=null,process?:TeamProcess) {
  const {rows:[updated]} = await pool.query<{room:string}>(`
    UPDATE vacp_mock_tasks t SET live_revision=$3,live_text=$4,team_process=COALESCE($6::jsonb,t.team_process)
    FROM vacp_mock_nodes n JOIN vacp_plugin_accounts a ON a.id=n.dsh_account_id
    JOIN vacp_members m ON m.workspace_id=n.workspace_id AND m.user_id=a.user_id AND m.role<>'viewer'
    WHERE t.id=$1 AND t.node_id=$2 AND n.id=$2 AND t.status='running' AND t.lease_until>=now()
      AND t.live_revision<$3 AND (t.lease=$5::uuid OR ($5 IS NULL AND NOT t.team_context ? 'delegated')) AND a.expires_at>now()
      AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations WHERE account_id=a.id AND workspace_id=n.workspace_id)
    RETURNING t.team_context->>'roomId' AS room
  `,[id,node,revision,text,lease,process && JSON.stringify(process)])
  if (updated) teamChanged(updated.room)
}
