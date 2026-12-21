import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common'
import type { Pool, PoolClient } from 'pg'
import { field } from './identity.js'
import { rootProblemCases } from './team-room-activity.js'

type User = {id:string;platformRole:string}
type Db = Pool|PoolClient
type Task = {
  id:string;roomId:string;projectId:string|null;previousProjectId:string|null;agentId:string;title:string;goal:string;criteria:string;context:string
  runtimeError:string|null;status:string;revision:number;lastMessageId:string|null;previousResult:string|null;requestedModel:string|null;needsDispatch:boolean
}

const briefChanged = 'm.project_requirements IS DISTINCT FROM jsonb_build_array(b.goal,b.criteria,b.context)'
// A review belongs to a specific delivery. Runtime errors can also be stored on succeeded jobs.
const taskQuery = (view:'board'|'detail'|'counts'='board') => `
  SELECT ${view==='counts'?'':`b.id,b.room_id AS "roomId",r.name AS "roomName",b.agent_id AS "agentId",
    COALESCE(a.display_name,t.team_context->>'memberName',n.name) AS "agentName",
    b.project_id AS "projectId",b.title,b.revision,b.updated_at AS "updatedAt",b.accepted_at AS "acceptedAt",
    left(COALESCE(NULLIF(trim(t.runtime_error),''),
      CASE WHEN t.team_context ? 'parallel' THEN (
        SELECT NULLIF(trim(c.runtime_error),'') FROM vacp_mock_tasks c
        WHERE c.parent_task_id=t.id AND NULLIF(trim(c.runtime_error),'') IS NOT NULL
        ORDER BY c.id LIMIT 1
      ) END),1000) AS "runtimeError",
    t.team_context->>'closedAt' AS "closedAt",`}
    CASE WHEN b.accepted_at IS NOT NULL THEN 'accepted' WHEN b.last_message_id IS NULL THEN 'todo'
      WHEN t.status='succeeded' AND EXISTS (SELECT 1 FROM vacp_mock_tasks c WHERE c.parent_task_id=t.id
        AND c.status='running' AND c.lease_until>=now()) THEN 'running'
      ${rootProblemCases}
      WHEN t.status='succeeded' AND t.team_context ? 'parallel' AND EXISTS (
        SELECT 1 FROM vacp_mock_tasks c WHERE c.parent_task_id=t.id AND (c.runtime_error IS NOT NULL OR c.status<>'succeeded')
      ) THEN 'failed'
      WHEN t.status='succeeded' AND ${briefChanged} THEN 'todo'
      WHEN t.status='succeeded' THEN 'review'
      WHEN t.id IS NULL THEN 'failed' ELSE 'running' END AS status
    ${view==='detail'?`,b.goal,b.criteria,b.context,b.last_message_id AS "lastMessageId",left(t.result,3000) AS "previousResult",
      t.team_context->>'projectId' AS "previousProjectId",t.team_context->>'modelAlias' AS "requestedModel",
      (b.accepted_at IS NULL AND m.id IS NOT NULL AND ${briefChanged}) AS "needsDispatch"`:''}
  FROM vacp_project_tasks b JOIN vacp_chat_rooms r ON r.id=b.room_id
  JOIN vacp_chat_people p ON p.room_id=b.room_id AND p.user_id=b.owner_id
  JOIN vacp_effective_members access ON access.workspace_id=r.workspace_id AND access.user_id=p.user_id
  ${view==='counts'?'':'LEFT JOIN vacp_team_roster_v2 a ON a.room_id=b.room_id AND a.member_id=b.agent_id'}
  LEFT JOIN vacp_chat_messages m ON m.id=b.last_message_id AND m.room_id=r.id
  LEFT JOIN vacp_mock_tasks t ON t.id=m.task_id LEFT JOIN vacp_mock_nodes n ON n.id=t.node_id
  WHERE r.workspace_id=$1 AND b.owner_id=$2`

export async function boardProjects(db:Db,workspace:string,user:User) {
  const {rows:projects}=await db.query(`SELECT id,name,personal_owner IS NOT NULL AS personal FROM vacp_projects
    WHERE workspace_id=$1 AND (personal_owner=$2 OR (personal_owner IS NULL AND $3)) ORDER BY name,id`,
    [workspace,user.id,user.platformRole==='super_admin'])
  return projects
}

export async function executionOptions(db:Db,workspace:string,room:string,user:string) {
  const {rows:agents}=await db.query(`
    SELECT a.member_id AS id,a.display_name AS name,a.duty,a.node_id AS "nodeId",
      n.dsh_account_id IS NOT NULL AS dsh,n.dsh_account_id IS NOT NULL AND n.owner_id=$3 AS "ownDevice",
      COALESCE(n.last_seen>now()-interval '20 seconds',false) AS online
    FROM vacp_team_roster_v2 a JOIN vacp_chat_rooms r ON r.id=a.room_id
    JOIN vacp_available_team_nodes n ON n.id=a.node_id AND n.workspace_id=r.workspace_id
    WHERE r.workspace_id=$1 AND a.room_id=$2 AND
      (n.dsh_account_id IS NULL OR n.owner_id=$3 OR (r.kind='group' AND n.dsh_team_shared))
      AND (a.config_version=0 OR n.dsh_team_members)
    ORDER BY a.joined_at,a.member_id`,[workspace,room,user])
  const {rows:models}=await db.query(`SELECT alias,is_default AS "isDefault" FROM vacp_gateway_routes
    WHERE workspace_id=$1 AND enabled ORDER BY is_default DESC,alias`,[workspace])
  return {agents,models}
}

export async function readBoard(db:Db,workspace:string,user:User) {
  const projects=await boardProjects(db,workspace,user)
  const {rows:tasks}=await db.query(taskQuery()+' ORDER BY b.updated_at DESC,b.id',[workspace,user.id])
  return {projects,tasks}
}

export async function readBoardCounts(db:Db,workspace:string,user:User) {
  // Evaluate the child/lease checks once per open delivery for both counters.
  const {rows:[counts]}=await db.query<{review:number;issues:number}>(`
    WITH pending AS MATERIALIZED (
      ${taskQuery('counts')}
      AND b.accepted_at IS NULL AND b.last_message_id IS NOT NULL
      AND NULLIF(t.team_context->>'closedAt','') IS NULL
    )
    SELECT count(*) FILTER (WHERE status='review')::int AS review,
      count(*) FILTER (WHERE status IN ('failed','expired','unknown'))::int AS issues
    FROM pending`,[workspace,user.id])
  return counts
}

export async function getTask(db:Db,workspace:string,owner:string,id:string,lock=false) {
  const {rows:[task]}=await db.query<Task>(taskQuery('detail')+
    ' AND b.id=$3'+(lock?' FOR UPDATE OF b':''),[workspace,owner,id])
  if (!task) throw new NotFoundException('任务不存在或权限已变更')
  return task
}

export async function checkProject(db:PoolClient,workspace:string,user:User,project:string|null) {
  if (!project) return
  const result=await db.query(`SELECT 1 FROM vacp_projects WHERE workspace_id=$1 AND id=$2
    AND (personal_owner=$3 OR (personal_owner IS NULL AND $4)) FOR SHARE`,
    [workspace,project,user.id,user.platformRole==='super_admin'])
  if (!result.rowCount) throw new NotFoundException('项目不可用')
}

export function taskFields(input:unknown) {
  return [field(input,'title',1,100),field(input,'goal',1,2000),field(input,'criteria',0,2000),field(input,'context',0,2000)]
}

export function checkRevision(task:Task,input:Record<string,unknown>) {
  if (task.revision!==input?.revision) throw new ConflictException('任务已更新，请刷新后重试')
}

// The board row is already locked. Lock the entire round before deciding whether
// a late result won the race with the owner's confirmation.
export async function closeUnconfirmedRound(db:PoolClient,task:Task,owner:string,input:Record<string,unknown>) {
  if (input.confirmed!==true) throw new BadRequestException('请先核实设备上的执行已经停止')
  if (task.status!=='unknown' || !task.lastMessageId || input.messageId!==task.lastMessageId)
    throw new ConflictException('本轮状态已变化，请刷新后核实')
  const {rows}=await db.query<{id:string;root:boolean;active:boolean;lost:boolean}>(`
    SELECT t.id,t.id=m.task_id AS root,
      t.status='running' AND t.lease_until>=now() AS active,
      t.status='running' AND t.lease_until<now() AND n.dsh_account_id IS NOT NULL AS lost
    FROM vacp_chat_messages m JOIN vacp_mock_tasks t ON t.id=m.task_id OR t.parent_task_id=m.task_id
    JOIN vacp_mock_nodes n ON n.id=t.node_id
    WHERE m.id=$1 AND m.project_task_id=$2 AND m.room_id=$3 AND m.sender_id=$4
    ORDER BY t.id FOR UPDATE OF t`,[task.lastMessageId,task.id,task.roomId,owner])
  const root=rows.find(row=>row.root)
  if (!root || !rows.some(row=>row.lost)) throw new ConflictException('已收到新的执行结果，请刷新后核实')
  if (rows.some(row=>row.active)) throw new ConflictException('仍有成员在执行，请等待执行结束再核实')
  await db.query(`UPDATE vacp_mock_tasks SET status='succeeded',lease=NULL,lease_until=NULL,
    runtime_error='发起人已核实并结束本轮，未完成的执行不再接收结果。',
    team_context=team_context || jsonb_build_object('closedBy',$2::uuid,'closedAt',now())
    WHERE id=ANY($1::uuid[]) AND (status<>'succeeded' OR id=$3)`,
    [rows.map(row=>row.id),owner,root.id])
  await db.query('UPDATE vacp_project_tasks SET updated_at=now(),revision=revision+1 WHERE id=$1',[task.id])
}

// The caller already holds the room lock. Use the first message id as a stable key.
export async function trackDelivery(db:PoolClient,room:string,owner:string,message:string,agent:string,content:string) {
  const goal=content||'处理原消息中的附件'
  await db.query(`INSERT INTO vacp_project_tasks(id,room_id,owner_id,agent_id,title,goal,last_message_id)
    VALUES($1,$2,$3,$4,left($5,64),$5,$1)`,[message,room,owner,agent,goal])
  await db.query(`UPDATE vacp_chat_messages SET project_task_id=id,project_requirements=jsonb_build_array($2::text,'','')
    WHERE id=$1`,[message,goal])
}

export function taskPrompt(task:Task,instruction:string) {
  if (task.status==='unknown') throw new ConflictException('执行结果待核实，请先确认执行已停止并结束本轮，避免重复派发')
  if (!['todo','review','expired','failed'].includes(task.status)) throw new ConflictException('当前任务状态不能派发')
  const prompt=['任务目标\n'+task.goal,task.criteria && '验收标准\n'+task.criteria,
    task.context && '长期上下文\n'+task.context,task.lastMessageId && '本次要求\n'+instruction].filter(Boolean).join('\n\n')
  if (prompt.length>2000) throw new BadRequestException('目标、验收标准、上下文及修改要求合计超过 Team 的 2000 字符限制，请精简后再发送')
  return prompt
}
