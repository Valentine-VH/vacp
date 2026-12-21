import { Readable } from 'node:stream'
import { StreamableFile } from '@nestjs/common'
import { previewMaxBytes, previewAttachment, downloadAttachment } from './file-preview.js'
import { Body, Controller, Delete, GoneException, ForbiddenException, Get, Header, HttpCode, NotFoundException, Query, Param, Patch, Post, Put, Req, Res, BadRequestException, ConflictException } from '@nestjs/common'
import {agentOnline} from './agent-presence.js'
import { projectSession } from './team-project-session.js'
import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { Pool, PoolClient } from 'pg'
import { digest as digestBytes } from './crypto.js'
import { pool, inTransaction } from './database.js'
import { parallelPlan, queueParallel } from './team-git.js'
import { revokeRoomAccess, watchRoomAccess } from './team-stream-access.js'
import { actor, field, uuid } from './identity.js'
import { boardProjects, checkProject, checkRevision, closeUnconfirmedRound, executionOptions, getTask, readBoard, readBoardCounts, taskFields, taskPrompt, trackDelivery } from './project-board.js'
import type { WorkspaceRequest } from './workspace-access.js'
import {resolveFiles,stagePart} from './upload-parts.js'
import { readFileRelaySettings } from './file-relay-settings.js'
import { cacheTeamFiles } from './team-file-cache.js'
import { activityStatus, roomActivityFields, rootProblemCases, childProblemCases, type RoomActivity } from './team-room-activity.js'
import { deleteChatRoom, teamChanged, watchTeam, watchTeamCompletions } from './team-updates.js'

type Request = WorkspaceRequest
// Rebuild ordinary text turns through send. Project dispatches and attachments
// need their own execution options or file grants and cannot be replayed as text.
const retryableTurn = `(
  CASE ${rootProblemCases} ELSE t.status END IN ('failed','expired')
  AND (t.status='succeeded' OR (t.runtime_error IS NULL AND t.dispatch_until<=now()))
  AND t.parent_task_id IS NULL AND m.target_node_id=t.node_id
  AND t.team_context->>'targetAgentId' IS NOT NULL
  AND NOT (t.team_context ?| ARRAY['closedAt','gitMode','parallel','projectId','boardTaskId','handoffFrom'])
  AND NOT EXISTS (SELECT FROM vacp_team_files f WHERE f.message_id=m.id AND f.task_id IS NULL)
  AND NOT EXISTS (SELECT FROM vacp_mock_tasks c WHERE c.parent_task_id=t.id AND c.status<>'succeeded')
  AND (m.project_task_id IS NULL OR ((m.project_task_id=m.id OR t.team_context ? 'retryOf')
    AND EXISTS (SELECT FROM vacp_project_tasks b WHERE b.id=m.project_task_id AND b.room_id=m.room_id
      AND b.owner_id=m.sender_id AND b.last_message_id=m.id AND b.accepted_at IS NULL)))
)`
type Room = { dshTeamwork:boolean; id:string; kind:'group'|'direct'; name:string|null; createdBy:string|null; replyMode:'mention'|'leader'; leaderId:string|null }
type Participant = { id:string; name:string; kind:'human'|'agent'; online:boolean; runtime:'mock'|'dsh'|null; canInvoke?:boolean }
const checkId = (id:string) => { if (!uuid.test(id)) throw new NotFoundException() }


function ids(body:unknown, key:string) {
  const value = body && typeof body === 'object' ? Reflect.get(body,key) : undefined
  if (!Array.isArray(value) || value.length > 30 ||
      value.some(id => typeof id !== 'string' || !uuid.test(id))) throw new BadRequestException('会话成员格式无效')
  return [...new Set<string>(value.map(id => id.toLowerCase()))]
}

async function member(db:Pool|PoolClient, workspace:string, user:string, write=false) {
  const { rows:[entry] } = await db.query<{role:string}>(
    "SELECT CASE WHEN u.platform_role='super_admin' THEN 'admin' ELSE m.role END AS role FROM vacp_members m JOIN vacp_users u ON u.id=m.user_id WHERE m.workspace_id=$1 AND m.user_id=$2" + (write ? ' FOR SHARE' : ''),
    [workspace,user],
  )
  if (!entry) {
    const elevated=await db.query("SELECT 1 FROM vacp_users u,vacp_workspaces w WHERE u.id=$2 AND u.platform_role='super_admin' AND w.id=$1"+(write?' FOR SHARE OF u,w':''),[workspace,user])
    if (elevated.rowCount) return {role:'admin'}
    throw new NotFoundException()
  }
  if (write && entry.role === 'viewer') throw new ForbiddenException('只读成员无法创建会话或发送消息')
  return entry
}

const roomFields = `r.id,r.kind,r.name,r.dsh_teamwork AS "dshTeamwork",
  COALESCE(r.direct_key LIKE 'human:%',false) AS "memberChat",r.created_by AS "createdBy",COALESCE(r.leader_member_id,r.leader_node_id) AS "leaderId",
  CASE WHEN COALESCE(r.leader_member_id,r.leader_node_id) IS NULL THEN 'mention' ELSE r.reply_mode END AS "replyMode"`

const memberRoles = (alias:'a'|'roster') => `COALESCE((SELECT jsonb_agg(jsonb_build_object('id',role.id,'name',role.name) ORDER BY role.name)
  FROM vacp_team_roles role WHERE role.id=ANY(${alias}.role_ids) AND role.room_id=${alias}.room_id),'[]'::jsonb)`

// Match the physical instance capacity used by the DSH dispatcher across workspaces.
function hostWaitReason(task:'t'|'child', node:'n'|'worker') {
  return `CASE WHEN ${task}.status='queued' AND ${task}.dispatch_until>now()
    ${task==='t' ? 'AND NOT pending.children' : ''}
    AND ${node}.last_seen>now()-interval '20 seconds' AND EXISTS (
      SELECT 1 FROM vacp_mock_tasks active JOIN vacp_mock_nodes host ON host.id=active.node_id
      WHERE host.dsh_instance_id=${node}.dsh_instance_id AND active.status='running' AND active.lease_until>=now()
    ) THEN 'host_busy' END`
}

function optionalId(body:Record<string,unknown>, key:string) {
  const value = body[key]
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !uuid.test(value)) throw new BadRequestException('无效标识 · '+key)
  return value.toLowerCase()
}

async function room(db:Pool|PoolClient, workspace:string, roomId:string, userId:string, lock=false) {
  checkId(roomId)
  const {rows:[entry]} = await db.query<Room>(`
    SELECT ${roomFields} FROM vacp_chat_rooms r
    JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=$3
    JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id
    WHERE r.id=$1 AND r.workspace_id=$2 ${lock ? 'FOR UPDATE OF r' : ''}
  `, [roomId,workspace,userId])
  if (!entry) throw new NotFoundException()
  return entry
}

async function managedGroup(db:PoolClient,workspace:string,id:string,user:string) {
  const access=await member(db,workspace,user,true)
  const current=await room(db,workspace,id,user,true)
  if (current.kind!=='group') throw new BadRequestException('只有群聊可以修改房间设置和成员')
  const canMaintain=['owner','admin','maintainer'].includes(access.role)
  if (!canMaintain && current.createdBy!==user) throw new ForbiddenException('仅群聊创建者、维护或工作空间管理员可编辑')
  return {...current,canMaintain}
}

async function eligibleParticipants(db:PoolClient,workspace:string,user:string,humans:string[],agents:string[],allowShared:boolean) {
  const people=await db.query('SELECT user_id FROM vacp_members WHERE workspace_id=$1 AND user_id=ANY($2::uuid[]) FOR SHARE',[workspace,humans])
  const nodes=await db.query(`SELECT n.id FROM vacp_available_team_nodes n WHERE n.workspace_id=$1 AND n.id=ANY($2::uuid[])
    AND (n.dsh_account_id IS NULL OR n.owner_id=$3 OR ($4 AND n.dsh_team_shared))`,[workspace,agents,user,allowShared])
  if (people.rowCount!==humans.length || nodes.rowCount!==agents.length) throw new NotFoundException('成员或 Agent 不在当前工作空间或未授权')
}

const rosterSql = `
  SELECT p.room_id,u.id,COALESCE(u.nickname,u.email) AS name,'human' AS kind,true AS online,NULL::uuid AS account,NULL AS runtime,false AS "canInvoke",false AS "canParallel",
    NULL::uuid AS "nodeId",NULL AS "hostName",NULL AS "serviceAlias",NULL::uuid AS "instanceId",NULL AS "memberName",NULL AS email,u.nickname AS nickname,
    NULL AS duty,NULL AS binding,NULL AS instructions,NULL::integer AS version,NULL::integer AS "configVersion",'[]'::jsonb AS roles FROM vacp_chat_people p
  JOIN vacp_chat_rooms r ON r.id=p.room_id JOIN vacp_users u ON u.id=p.user_id
  JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=u.id WHERE p.room_id=ANY($1::uuid[])
  UNION ALL
  SELECT a.room_id,a.member_id,CASE WHEN a.display_name=n.name AND v.service_alias IS NOT NULL
      THEN v.service_alias || ' · ' || n.name ELSE a.display_name END,'agent',COALESCE(v.last_seen > now()-interval '20 seconds',false),n.dsh_account_id,
    CASE WHEN n.dsh_account_id IS NULL THEN 'mock' ELSE 'dsh' END,
    n.dsh_account_id IS NULL OR (v.id IS NOT NULL AND (v.owner_id=$2 OR (r.kind='group' AND v.dsh_team_shared))
      AND (a.config_version=0 OR n.dsh_team_members)),
    COALESCE(n.dsh_account_id IS NOT NULL AND v.owner_id=$2 AND n.dsh_team_members AND a.duty<>'reviewer',false),
    n.id,COALESCE(v.host_name,n.name),v.service_alias,v.dsh_instance_id,NULLIF(a.display_name,n.name),
    CASE WHEN v.owner_id=$2 OR (v.dsh_team_shared AND vacp_can_maintain_workspace(r.workspace_id,$2)) THEN v.owner_email END,
    CASE WHEN v.owner_id=$2 OR (v.dsh_team_shared AND vacp_can_maintain_workspace(r.workspace_id,$2)) THEN owner_user.nickname END,
    a.duty,a.binding,a.instructions,a.version,a.config_version,${memberRoles('a')}
  FROM vacp_team_roster_v2 a JOIN vacp_mock_nodes n ON n.id=a.node_id
  JOIN vacp_chat_rooms r ON r.id=a.room_id LEFT JOIN vacp_available_team_nodes v ON v.id=n.id
  LEFT JOIN vacp_users owner_user ON owner_user.id=v.owner_id
  WHERE a.room_id=ANY($1::uuid[])`

@Controller('api/v1/workspaces/:workspaceId/agent-teams')
export class AgentTeamsController {
  @Get('board')
  @Header('Cache-Control','no-store')
  async board(@Req() req:Request,@Param('workspaceId') workspace:string,@Query() query:Record<string,unknown>={}) {
    checkId(workspace)
    const user=await actor(req)
    await member(pool,workspace,user.id)
    const keys=Object.keys(query)
    if (!keys.length) return readBoard(pool,workspace,user)
    if (keys.length!==1 || query.summary!=='counts') throw new BadRequestException('看板查询参数无效')
    return readBoardCounts(pool,workspace,user)
  }

  @Post('board/projects')
  async addProject(@Req() req:Request,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    checkId(workspace)
    const user=await actor(req)
    return inTransaction(async db=>{
      await member(db,workspace,user.id,true)
      const {rows:[project]}=await db.query(`INSERT INTO vacp_projects(id,workspace_id,personal_owner,name)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id,name`,[randomUUID(),workspace,user.id,field(body,'name',1,80)])
      if (!project) throw new ConflictException('已有同名的个人项目')
      return project
    })
  }

  @Patch('board/projects/:project')
  async renameProject(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('project') project:string,@Body() body:unknown) {
    checkId(workspace)
    checkId(project)
    const user=await actor(req)
    try {
      return await inTransaction(async db=>{
        await member(db,workspace,user.id,true)
        const {rows:[saved]}=await db.query(`UPDATE vacp_projects SET name=$4 WHERE workspace_id=$1 AND id=$2 AND personal_owner=$3 RETURNING id,name`,
          [workspace,project,user.id,field(body,'name',1,80)])
        if (!saved) throw new NotFoundException()
        return saved
      })
    } catch (error) {
      if ((error as {code?:string}).code==='23505') throw new ConflictException('已有同名的个人项目')
      throw error
    }
  }

  @Post('board/tasks')
  async addTask(@Req() req:Request,@Param('workspaceId') workspace:string,@Body() input:Record<string,unknown>) {
    checkId(workspace)
    const user=await actor(req)
    const roomId=field(input,'roomId',1,36)
    const agentId=optionalId(input,'agentId')
    const project=optionalId(input,'projectId')
    const messageId=optionalId(input,'messageId')
    return inTransaction(async db=>{
      await member(db,workspace,user.id,true)
      await room(db,workspace,roomId,user.id,true)
      if (messageId) {
        const {rows:[msg]}=await db.query(`SELECT m.project_task_id,m.body,
          COALESCE(t.team_context->>'targetAgentId',m.target_node_id::text,t.node_id::text) AS agent
          FROM vacp_chat_messages m JOIN vacp_mock_tasks t ON t.id=m.task_id
          WHERE m.id=$1 AND m.sender_id=$2 AND m.room_id=$3 FOR UPDATE OF m`,[messageId,user.id,roomId])
        if (!msg) throw new NotFoundException('仅可收录自己发起的 Agent 任务')
        if (msg.project_task_id) return {id:msg.project_task_id}
        await trackDelivery(db,roomId,user.id,messageId,msg.agent,msg.body)
        return {id:messageId}
      }
      await checkProject(db,workspace,user,project)
      const roster=await db.query('SELECT 1 FROM vacp_team_roster_v2 WHERE room_id=$1 AND member_id=$2',[roomId,agentId])
      if (!roster.rowCount) throw new NotFoundException('请选择会话中的 Agent')
      const id=randomUUID()
      await db.query(`INSERT INTO vacp_project_tasks(id,room_id,owner_id,agent_id,project_id,title,goal,criteria,context)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,[id,roomId,user.id,agentId,project,...taskFields(input)])
      return {id}
    })
  }

  @Get('board/tasks/:task')
  @Header('Cache-Control','no-store')
  async boardTask(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('task') id:string,
    @Query('before') before?:string,@Query('reports') reportMode?:string) {
    checkId(workspace)
    checkId(id)
    if (before!==undefined && (typeof before!=='string' || !uuid.test(before))) throw new BadRequestException('无效的任务历史游标')
    if (reportMode!==undefined && reportMode!=='summary') throw new BadRequestException('无效的报告格式')
    const user=await actor(req)
    await member(pool,workspace,user.id)
    const {previousResult,...task}=await getTask(pool,workspace,user.id,id)
    // Page whole rounds, using the room history order even for pre-sequence messages.
    const pageSize=20
    const {rows:[page]}=await pool.query<{anchor:string|null;total:number;ids:string[]}>(`
      WITH rounds AS (
        SELECT id,COALESCE(sequence,-1) AS seq,created_at FROM vacp_chat_messages
        WHERE project_task_id=$1 AND room_id=$2 AND sender_id=$3
      ), anchor AS (SELECT * FROM rounds WHERE id=$4)
      SELECT (SELECT id FROM anchor) AS anchor,(SELECT count(*)::int FROM rounds) AS total,ARRAY(
        SELECT id FROM rounds WHERE $4::uuid IS NULL OR (seq,created_at,id)<(SELECT seq,created_at,id FROM anchor)
        ORDER BY seq DESC,created_at DESC,id DESC LIMIT $5
      ) AS ids`,[id,task.roomId,user.id,before??null,pageSize+1])
    if (before && !page.anchor) throw new ConflictException('任务历史游标已失效，请刷新任务')
    const ids=page.ids.slice(0,pageSize)
    const projects=await boardProjects(pool,workspace,user)
    const options=await executionOptions(pool,workspace,task.roomId,user.id)
    const messages=ids.length?await this.messageRows(workspace,task.roomId,user.id,ids,true):[]
    // New clients load patches on expansion. Older clients still expect inline reports.
    const {rows:reports}=await pool.query(`SELECT m.id AS "messageId",t.id,
      CASE WHEN $4::boolean THEN (t.team_git - 'files') ||
        jsonb_build_object('fileCount',jsonb_array_length(t.team_git->'files')) ELSE t.team_git END AS report,
      t.team_context->>'gitMode' AS mode,
      t.team_context ? 'parallel' AS parallel,t.team_context->>'targetAgentId' AS "agentId"
      FROM vacp_chat_messages m JOIN vacp_mock_tasks t ON (t.id=m.task_id OR t.parent_task_id=m.task_id)
      WHERE m.project_task_id=$1 AND m.sender_id=$2 AND m.id=ANY($3::uuid[])
        AND (t.team_context ? 'gitMode' OR t.team_context ? 'parallel')
      ORDER BY m.sequence DESC,t.id`,[id,user.id,messages.map(m=>m.id),reportMode==='summary'])
    // Leave room for the mobile response envelope (8 MiB). Never split a round.
    const detail={...task,projects,...options,totalRounds:page.total}
    let bytes=Buffer.byteLength(JSON.stringify(detail))
    const sizes=new Map<string,number>()
    for (const report of reports) sizes.set(report.messageId,(sizes.get(report.messageId)??0)+Buffer.byteLength(JSON.stringify(report))+1)
    let first=messages.length
    while (first>0) {
      const row=messages[first-1]
      bytes+=Buffer.byteLength(JSON.stringify(row))+1+(sizes.get(row.id)??0)
      if (first<messages.length && bytes>6*1024*1024) break
      first--
    }
    const visible=messages.slice(first)
    const included=new Set(visible.map(m=>m.id))
    const nextBefore=first || page.ids.length>pageSize ? visible[0]?.id??null : null
    return {...detail,messages:visible,reports:reports.filter(r=>included.has(r.messageId)),nextBefore}
  }

  @Get('board/tasks/:task/reports/:execution')
  @Header('Cache-Control','no-store')
  async boardReport(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('task') id:string,
    @Param('execution') execution:string) {
    checkId(workspace)
    checkId(id)
    checkId(execution)
    const user=await actor(req)
    await member(pool,workspace,user.id)
    const task=await getTask(pool,workspace,user.id,id)
    const {rows:[row]}=await pool.query(`SELECT t.team_git AS report
      FROM vacp_chat_messages m JOIN vacp_mock_tasks t ON (t.id=m.task_id OR t.parent_task_id=m.task_id)
      WHERE m.project_task_id=$1 AND m.room_id=$2 AND m.sender_id=$3 AND t.id=$4
        AND t.team_context ? 'gitMode' AND t.team_git IS NOT NULL`,[id,task.roomId,user.id,execution])
    if (!row) throw new NotFoundException('Git 报告不存在或权限已变更')
    return row.report
  }

  @Patch('board/tasks/:task')
  async updateTask(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('task') id:string,@Body() input:Record<string,unknown>) {
    checkId(workspace)
    checkId(id)
    const user=await actor(req)
    const changedRoom=await inTransaction(async db=>{
      await member(db,workspace,user.id,true)
      const task=await getTask(db,workspace,user.id,id,true)
      checkRevision(task,input)
      if (input.action==='closeUnknown') {
        await closeUnconfirmedRound(db,task,user.id,input)
        return task.roomId
      }
      if (input.action==='accept') {
        if (task.needsDispatch) throw new ConflictException('执行要求与上轮派发内容不一致，请重新派发后再验收')
        if (task.status!=='review') throw new ConflictException('只能验收已成功交付的任务')
        await db.query('UPDATE vacp_project_tasks SET accepted_at=now(),updated_at=now(),revision=revision+1 WHERE id=$1',[id])
      } else {
        if (input.action!=='edit') throw new BadRequestException('无效的任务操作')
        const project=optionalId(input,'projectId')
        await checkProject(db,workspace,user,project)
        const fields=taskFields(input)
        if (task.status==='accepted' && (task.goal!==fields[1] || task.criteria!==fields[2] || task.context!==fields[3]))
          throw new ConflictException('已验收任务的执行要求不可更改')
        await db.query(`UPDATE vacp_project_tasks SET project_id=$2,title=$3,goal=$4,criteria=$5,context=$6,
          updated_at=now(),revision=revision+1 WHERE id=$1`,[id,project,...fields])
      }
    })
    if (changedRoom) teamChanged(changedRoom)
    return {id}
  }

  @Get('directory')
  async directory(@Req() req:Request,@Param('workspaceId') workspace:string) {
    checkId(workspace)
    const user = await actor(req)
    const access = await member(pool,workspace,user.id)
    if (access.role === 'viewer') throw new ForbiddenException()
    const {rows} = await pool.query<Participant & {account:string|null;instanceId:string|null}>(`
      SELECT u.id,COALESCE(u.nickname,u.email) AS name,'human' AS kind,true AS online,NULL AS runtime,false AS "sessionMembers",
        u.email,u.nickname,NULL AS "hostName",NULL::uuid AS "instanceId",false AS "sharedDevice",NULL AS "serviceAlias",NULL::uuid AS account,true AS "canInvite"
      FROM vacp_members m JOIN vacp_users u ON u.id=m.user_id WHERE m.workspace_id=$1 AND u.id<>$2
      UNION ALL SELECT n.id,n.name,'agent',COALESCE(n.last_seen > now()-interval '20 seconds',false),
        CASE WHEN n.dsh_account_id IS NULL THEN 'mock' ELSE 'dsh' END,n.dsh_team_members,
        n.owner_email,owner_user.nickname,n.host_name,n.dsh_instance_id,n.owner_id IS NOT NULL AND n.owner_id<>$2,n.service_alias,n.dsh_account_id,
        n.dsh_account_id IS NULL OR n.owner_id=$2 OR (n.dsh_team_shared AND $3)
      FROM vacp_available_team_nodes n LEFT JOIN vacp_users owner_user ON owner_user.id=n.owner_id
      WHERE n.workspace_id=$1 AND (n.dsh_account_id IS NULL OR n.owner_id=$2 OR n.dsh_team_shared) ORDER BY kind,name
    `,[workspace,user.id,['owner','admin','maintainer'].includes(access.role)])
    return rows.map(({account,...p})=>({...p,online:account ? p.online && agentOnline(workspace,account,p.instanceId??undefined) : p.online}))
  }

  @Get('rooms')
  async list(@Req() req:Request,@Param('workspaceId') workspace:string,@Query('kind') kind?:string,@Query('archived') archived?:string) {
    if(kind!==undefined && kind!=='member') throw new BadRequestException('会话类型无效')
    if(archived!==undefined && archived!=='1') throw new BadRequestException('归档筛选无效')
    checkId(workspace)
    const user = await actor(req)
    const {rows} = await pool.query<Room & RoomActivity>(`
      SELECT ${roomFields},${roomActivityFields},r.updated_at AS "updatedAt",pref.label AS "personalLabel",
        (SELECT jsonb_build_object('id',last.id,'sequence',COALESCE(last.sequence,0),'senderId',last.sender_id,
           'reply',task.result IS NOT NULL OR task.runtime_error IS NOT NULL,
           'recent',(SELECT jsonb_agg(jsonb_build_object('sequence',recent.sequence,'mine',recent.sender_id=$2,
                          'reply',answer.result IS NOT NULL OR answer.runtime_error IS NOT NULL) ORDER BY recent.sequence DESC)
             FROM (SELECT x.sequence,x.sender_id,x.task_id FROM vacp_chat_messages x WHERE x.room_id=r.id
               AND x.sequence IS NOT NULL ORDER BY COALESCE(x.sequence,-1) DESC,x.created_at DESC,x.id DESC LIMIT 8) recent
             LEFT JOIN vacp_mock_tasks answer ON answer.id=recent.task_id),
           'preview',left(COALESCE(NULLIF(task.result,''),NULLIF(task.runtime_error,''),NULLIF(last.body,''),'[附件]'),120))
         FROM vacp_chat_messages last LEFT JOIN vacp_mock_tasks task ON task.id=last.task_id
         WHERE last.room_id=r.id ORDER BY COALESCE(last.sequence,-1) DESC,last.created_at DESC,last.id DESC LIMIT 1) AS tail,
        (r.kind='direct' OR (m.role<>'viewer' AND
          (r.created_by=p.user_id OR m.role IN ('owner','admin','maintainer')))) AS "canRename",
        (m.role IN ('owner','admin') OR (m.role<>'viewer' AND COALESCE(r.created_by=p.user_id,false))) AS "canDissolve",
        COALESCE((SELECT jsonb_agg(jsonb_build_object('id',role.id,'name',role.name) ORDER BY role.name)
        FROM vacp_team_roles role WHERE role.room_id=r.id),'[]'::jsonb) AS roles FROM vacp_chat_rooms r
      JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=$2
      JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id
      LEFT JOIN vacp_chat_room_preferences pref ON pref.room_id=r.id AND pref.user_id=p.user_id
      WHERE r.workspace_id=$1 AND (NOT $3::boolean OR r.direct_key LIKE 'human:%')
        AND COALESCE(pref.archived,false)=$4 ORDER BY r.updated_at DESC,r.id
    `,[workspace,user.id,kind==='member',archived==='1'])
    const {rows:roster} = await pool.query<Participant & {room_id:string;account:string|null;instanceId:string|null}>(rosterSql,[rows.map(r=>r.id),user.id])
    const participants=roster.map(({account,...person})=>({...person,online:account
      ? person.online && agentOnline(workspace,account,person.instanceId??undefined) : person.online}))
    return rows.map(({activeTask,latestProblems,...r})=>({...r,activityStatus:activityStatus({activeTask,latestProblems}),
      messageSync:true,participants:participants.filter(row=>row.room_id===r.id)}))
  }

  @Put('rooms/:id/title')
  async rename(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    checkId(workspace)
    const user=await actor(req)
    const title=field(body,'title',1,80)
    if (/[\u0000-\u001f\u007f]/.test(title)) throw new BadRequestException('请输入单行会话名称')
    return inTransaction(async db=>{
      const current=await room(db,workspace,id,user.id)
      if(current.kind==='group') {
        await managedGroup(db,workspace,id,user.id)
        await db.query('UPDATE vacp_chat_rooms SET name=$2 WHERE id=$1',[id,title])
      } else {
        await db.query(`INSERT INTO vacp_chat_room_preferences(room_id,user_id,label) VALUES($1,$2,$3)
          ON CONFLICT(room_id,user_id) DO UPDATE SET label=excluded.label`,[id,user.id,title])
      }
      return {title}
    })
  }

  @Put('rooms/:id/archive')
  async archive(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:{archived?:unknown}) {
    checkId(workspace)
    const user=await actor(req)
    if (typeof body?.archived!=='boolean') throw new BadRequestException('请选择有效的归档状态')
    await inTransaction(async db=>{
      await room(db,workspace,id,user.id)
      await db.query(`INSERT INTO vacp_chat_room_preferences(room_id,user_id,archived) VALUES($1,$2,$3)
        ON CONFLICT(room_id,user_id) DO UPDATE SET archived=excluded.archived`,[id,user.id,body.archived])
    })
    return {archived:body.archived}
  }

  @Delete('rooms/:id')
  async dissolve(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string) {
    checkId(workspace)
    checkId(id)
    id=id.toLowerCase()
    const user=await actor(req)
    await inTransaction(async db=>{
      const access=await member(db,workspace,user.id,true)
      if (access.role==='owner' || access.role==='admin') {
        const existing=await db.query('SELECT 1 FROM vacp_chat_rooms WHERE id=$1 AND workspace_id=$2 FOR UPDATE',[id,workspace])
        if (!existing.rowCount) throw new NotFoundException('会话已解散或不存在')
      } else {
        const current=await room(db,workspace,id,user.id,true)
        if (current.createdBy!==user.id) throw new ForbiddenException('仅创建者或工作空间管理员可以解散会话')
      }
      await deleteChatRoom(db,id)
    })
    revokeRoomAccess(id)
    teamChanged(id)
    return {id}
  }

  @Post('rooms/:id/agent-members')
  addSessionMember(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    return this.writeSessionMember(req,workspace,id,body)
  }

  @Post('rooms/:id/participants')
  async addParticipants(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    checkId(workspace)
    const user=await actor(req)
    const humans=ids(body,'userIds'), agents=ids(body,'agentIds')
    if (!humans.length && !agents.length) throw new BadRequestException('请选择成员或 Agent')
    await inTransaction(async db=>{
      const group=await managedGroup(db,workspace,id,user.id)
      await eligibleParticipants(db,workspace,user.id,humans,agents,group.canMaintain)
      await db.query('INSERT INTO vacp_chat_people(room_id,user_id) SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING',[id,humans])
      await db.query('INSERT INTO vacp_chat_agents(room_id,node_id) SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING',[id,agents])
      const {rows:[counts]}=await db.query(`SELECT (SELECT count(*) FROM vacp_chat_people WHERE room_id=$1) AS people,
        (SELECT count(*) FROM vacp_team_roster_v2 WHERE room_id=$1) AS agents`,[id])
      if (counts.people>31 || counts.agents>30) throw new ConflictException('群聊最多容纳 31 位用户和 30 个 Agent')
    })
    teamChanged(id)
    return {id}
  }

  @Delete('rooms/:id/participants/:kind/:participantId')
  async removeParticipant(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,
    @Param('kind') kind:string,@Param('participantId') participantId:string) {
    checkId(workspace)
    checkId(participantId)
    const target=participantId.toLowerCase()
    if (kind!=='human' && kind!=='agent') throw new BadRequestException('无效成员类型')
    const user=await actor(req)
    await inTransaction(async db=>{
      const group=await managedGroup(db,workspace,id,user.id)
      if (kind==='human') {
        if (target===user.id) throw new ConflictException('无法在成员管理中移除自己')
        if (target===group.createdBy) throw new ConflictException('无法移除群聊创建者')
        const removed=await db.query('DELETE FROM vacp_chat_people WHERE room_id=$1 AND user_id=$2',[id,target])
        if (!removed.rowCount) throw new NotFoundException('成员不在当前群聊')
      } else {
        if (group.leaderId===target) await db.query("UPDATE vacp_chat_rooms SET leader_member_id=NULL,leader_node_id=NULL,reply_mode='mention' WHERE id=$1",[id])
        const session=await db.query('DELETE FROM vacp_team_session_members WHERE room_id=$1 AND id=$2',[id,target])
        if (!session.rowCount) {
          const node=await db.query('DELETE FROM vacp_chat_agents WHERE room_id=$1 AND node_id=$2',[id,target])
          if (!node.rowCount) throw new NotFoundException('Agent 不在当前群聊')
        }
      }
      await db.query(`UPDATE vacp_mock_tasks SET status='succeeded',runtime_error='群成员已移除',live_text=NULL
        WHERE status IN ('queued','running') AND team_context->>'roomId'=$1
        AND (team_context->>($3::text)=$2 OR ($3='targetAgentId' AND team_context->>'delegatedByAgentId'=$2))`,
        [id,target,kind==='human'?'requestedByUserId':'targetAgentId'])
    })
    if (kind==='human') revokeRoomAccess(id,target)
    teamChanged(id)
    return {id}
  }

  @Patch('rooms/:id/agent-members/:memberId')
  editSessionMember(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,
    @Param('memberId') memberId:string,@Body() body:unknown) {
    checkId(memberId)
    return this.writeSessionMember(req,workspace,id,body,memberId)
  }

  private async writeSessionMember(req:Request,workspace:string,id:string,body:unknown,memberId?:string) {
    checkId(workspace)
    const user=await actor(req)
    const input=(body??{}) as Record<string,unknown>
    const name=field(body,'displayName',1,80)
    const instructions=field({...input,instructions:input.instructions??''},'instructions',0,2000)
    if (!['worker','reviewer'].includes(String(input.duty))) throw new BadRequestException('请选择成员职责')
    const saved=await inTransaction(async db=>{
      const current=await managedGroup(db,workspace,id,user.id)
      const {rows:[existing]}=memberId ? await db.query(
        'SELECT * FROM vacp_team_roster_v2 WHERE room_id=$1 AND member_id=$2',[id,memberId]) : {rows:[]}
      if (memberId && !existing) throw new NotFoundException()
      if (existing && existing.config_version!==input.version) throw new ConflictException('成员配置已更新，请重新打开')
      const legacy=existing?.version===0
      if (memberId===current.leaderId && input.duty==='reviewer') throw new ConflictException('请先更换 Leader，再设为只读复核')
      const node=existing?.node_id ?? optionalId(input,'nodeId')
      const binding=existing?.binding ?? input.binding
      if (!node || (binding!=='fixed' && binding!=='task')) throw new BadRequestException('请选择宿主和会话方式')
      const eligible=await db.query(`
        SELECT n.id FROM vacp_available_team_nodes n WHERE n.id=$1 AND n.workspace_id=$2 AND (
          ($4 AND n.dsh_account_id IS NULL) OR (n.dsh_team_members AND (n.owner_id=$3 OR ($5 AND n.dsh_team_shared))))
      `,[node,workspace,user.id,legacy,current.canMaintain || Boolean(existing)])
      if (!eligible.rowCount) throw new NotFoundException('宿主未授权或需要更新插件')
      if (!existing && (await db.query('SELECT 1 FROM vacp_team_roster_v2 WHERE room_id=$1 OFFSET 29 LIMIT 1',[id])).rowCount) {
        throw new ConflictException('每个群聊最多添加 30 个 Agent 成员')
      }
      const duplicate=await db.query(`SELECT 1 FROM vacp_team_roster_v2 WHERE room_id=$1 AND display_name=$2
        AND member_id IS DISTINCT FROM $3::uuid`,[id,name,memberId??null])
      if (duplicate.rowCount) throw new ConflictException('房间已有同名成员')
      const {rows:[row]}=legacy ? await db.query(`UPDATE vacp_chat_agents
        SET display_name=$3,duty=$4,instructions=$5,config_version=config_version+1 WHERE room_id=$1 AND node_id=$2
        RETURNING node_id AS id,config_version AS version`,[id,node,name,input.duty,instructions]) : existing ? await db.query(`UPDATE vacp_team_session_members
        SET display_name=$2,duty=$3,instructions=$4,version=version+1 WHERE id=$1 RETURNING id,version`,
        [memberId,name,input.duty,instructions]) : await db.query(`INSERT INTO vacp_team_session_members
        (id,room_id,node_id,display_name,duty,binding,instructions) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,version`,
        [randomUUID(),id,node,name,input.duty,binding,instructions])
      if (input.roles!==undefined) {
        if (!Array.isArray(input.roles) || input.roles.length>12) throw new BadRequestException('每位成员最多选择 12 个业务角色')
        const roleIds:string[]=[]
        for (const item of input.roles) {
          if (!item || typeof item!=='object') throw new BadRequestException('无效的业务角色')
          const roleId=optionalId(item,'id')
          const role=roleId ? await db.query('SELECT id FROM vacp_team_roles WHERE room_id=$1 AND id=$2',[id,roleId])
            : await db.query(`INSERT INTO vacp_team_roles(id,room_id,name) VALUES($1,$2,$3)
                ON CONFLICT(room_id,name) DO UPDATE SET name=EXCLUDED.name RETURNING id`,[randomUUID(),id,field(item,'name',1,40)])
          if (!role.rowCount) throw new NotFoundException('业务角色不在此 Team')
          roleIds.push(role.rows[0].id)
        }
        if (legacy) await db.query('UPDATE vacp_chat_agents SET role_ids=$3 WHERE room_id=$1 AND node_id=$2',[id,node,[...new Set(roleIds)]])
        else {
          await db.query('DELETE FROM vacp_team_member_roles WHERE member_id=$1',[row.id])
          await db.query('INSERT INTO vacp_team_member_roles SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING',[row.id,roleIds])
        }
      }
      if (existing) await db.query(`UPDATE vacp_mock_tasks SET status='succeeded',runtime_error='成员配置已更新，请重新点名。'
        WHERE team_context->>'roomId'=$3 AND status='queued' AND
          ((node_id=$1 AND team_context->>'targetAgentId'=$2) OR team_context->>'delegatedByAgentId'=$2)`,[node,memberId,id])
      return row
    })
    teamChanged(id)
    return saved
  }

  @Patch('rooms/:id/settings')
  async settings(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    checkId(workspace)
    const user=await actor(req)
    const input=(body ?? {}) as Record<string,unknown>
    return inTransaction(async db=>{
      const current=await managedGroup(db,workspace,id,user.id)
      if (input.dshTeamwork!==undefined && typeof input.dshTeamwork!=='boolean') throw new BadRequestException('请选择有效的 DSH 协作设置')
      const dshTeamwork=input.dshTeamwork??current.dshTeamwork
      const name=input.name===undefined ? current.name : field(input,'name',1,80)
      const mode=input.replyMode===undefined ? current.replyMode : input.replyMode
      const leader=input.leaderId===undefined ? current.leaderId : optionalId(input,'leaderId')
      if (mode!=='mention' && mode!=='leader') throw new BadRequestException('回复模式无效')
      if (mode==='leader' && !leader) throw new BadRequestException('请先选择 Leader')
      if (input.createdBy!==undefined) throw new BadRequestException('创建者由系统记录')
      let memberLeader=false
      if (leader) {
        const eligible=await db.query(`
          SELECT a.version,a.duty FROM vacp_team_roster_v2 a JOIN vacp_mock_nodes n ON n.id=a.node_id
          WHERE a.room_id=$1 AND a.member_id=$2 AND n.workspace_id=$3
        `,[id,leader,workspace])
        if (!eligible.rowCount) throw new NotFoundException('Leader 不在当前房间')
        if (eligible.rows[0].duty==='reviewer') throw new ConflictException('只读复核成员不能担任 Leader')
        memberLeader=eligible.rows[0].version>0
      }
      await db.query(`UPDATE vacp_chat_rooms SET leader_node_id=$2,leader_member_id=$3,reply_mode=$4,
        name=$5,dsh_teamwork=$6,updated_at=clock_timestamp() WHERE id=$1`,[id,memberLeader?null:leader,memberLeader?leader:null,mode,name,dshTeamwork])
      return {id,name,createdBy:current.createdBy,leaderId:leader,replyMode:mode,dshTeamwork}
    })
  }

  @Post('rooms')
  async create(@Req() req:Request,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    checkId(workspace)
    const user = await actor(req)
    const kind = field(body,'kind',5,6)
    if (kind !== 'direct' && kind !== 'group') throw new BadRequestException('会话类型无效')
    const humans = ids(body,'userIds').filter(id=>id!==user.id)
    const agents = ids(body,'agentIds')
    const count = humans.length + agents.length
    if (count > 30 || (kind === 'direct' && count !== 1)) throw new BadRequestException('请选择合适的会话成员')
    const name = kind === 'group' ? field(body,'name',1,80) : null
    const directKey = kind==='direct' ? (agents[0] ? 'agent:'+user.id+':'+agents[0] : 'human:'+ [user.id,humans[0]].sort().join(':')) : null
    return inTransaction(async db=>{
      const access=await member(db,workspace,user.id,true)
      if (kind==='group') {
        // Serialize creations for this member without locking other invitees' membership rows.
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['vacp:team-create:'+workspace.toLowerCase()+':'+user.id])
        const {rows:[policy]}=await db.query('SELECT max_groups_per_member AS cap FROM vacp_team_room_settings WHERE singleton FOR SHARE')
        const {rows:[owned]}=await db.query(`SELECT count(*)::int AS used FROM vacp_chat_rooms
          WHERE workspace_id=$1 AND created_by=$2 AND kind='group'`,[workspace,user.id])
        if (owned.used>=policy.cap) throw new ConflictException('当前工作空间每人最多创建 '+policy.cap+' 个群聊')
      }
      await eligibleParticipants(db,workspace,user.id,humans,agents,kind==='group' && ['owner','admin','maintainer'].includes(access.role))
      const {rows:[created]} = await db.query<{id:string}>(`
        INSERT INTO vacp_chat_rooms(id,workspace_id,kind,name,direct_key,created_by) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT(workspace_id,direct_key) DO UPDATE SET direct_key=excluded.direct_key RETURNING id
      `,[randomUUID(),workspace,kind,name,directKey,user.id])
      await db.query('INSERT INTO vacp_chat_people(room_id,user_id) SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING',[created.id,[user.id,...humans]])
      await db.query('INSERT INTO vacp_chat_agents(room_id,node_id) SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING',[created.id,agents])
      if (kind==='direct') {
        await db.query('UPDATE vacp_chat_room_preferences SET archived=false WHERE room_id=$1 AND user_id=$2 AND archived',
          [created.id,user.id])
      }
      return { id:created.id }
    })
  }

  @Get('rooms/:id/messages')
  async messages(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string) {
    checkId(workspace)
    const user = await actor(req)
    await room(pool,workspace,id,user.id)
    return this.messageRows(workspace,id,user.id)
  }

  // Page by the database ordering, including pre-sequence rows. Only the
  // anchor's ID travels over the wire, preserving sub-millisecond precision.
  @Post('rooms/:id/sync')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async syncMessages(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,
    @Body() input:{before?:unknown;after?:unknown;known?:unknown;watch?:unknown}) {
    checkId(workspace)
    const user=await actor(req)
    checkId(id)
    const {before,after,known=[],watch=[]}=input??{}
    if ((before!==undefined && after!==undefined) ||
        [before,after].some(value=>value!==undefined && (typeof value!=='string' || !uuid.test(value))) ||
        !Array.isArray(known) || known.length>200 || !Array.isArray(watch) || watch.length>60 ||
        watch.some(value=>typeof value!=='string' || !uuid.test(value))) {
      throw new BadRequestException('无效的会话同步参数')
    }
    const tags=new Map<string,string>()
    for (const item of known) {
      if (typeof item?.id!=='string' || !uuid.test(item.id) || typeof item.tag!=='string' || !/^[0-9a-f]{24}$/.test(item.tag))
        throw new BadRequestException('无效的消息版本')
      tags.set(item.id,item.tag)
    }
    const cursor=before??after
    const direction=after?'ASC':'DESC'
    const {rows:[page]}=await pool.query<{ids:string[];anchor:string|null}>(`
      SELECT anchor.id AS anchor,ARRAY(
        SELECT m.id FROM vacp_chat_messages m WHERE m.room_id=r.id
          ${cursor?`AND (COALESCE(m.sequence,-1),m.created_at,m.id) ${after?'>':'<'}
                     (COALESCE(anchor.sequence,-1),anchor.created_at,anchor.id)`:''}
        ORDER BY COALESCE(m.sequence,-1) ${direction},m.created_at ${direction},m.id ${direction} LIMIT 41
      ) AS ids
      FROM vacp_chat_rooms r
      JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=$3
      JOIN vacp_effective_members a ON a.workspace_id=r.workspace_id AND a.user_id=p.user_id
      LEFT JOIN vacp_chat_messages anchor ON anchor.room_id=r.id AND anchor.id=$4
      WHERE r.id=$1 AND r.workspace_id=$2
    `,[id,workspace,user.id,cursor??null])
    if (!page) throw new NotFoundException()
    if (cursor && !page.anchor) throw new ConflictException('消息游标已失效，请重新同步')
    const ids=page.ids.slice(0,40)
    if (!after) ids.reverse()
    // The room and current membership are also checked in messageRows. A
    // watch ID from a different room can never select its content.
    const targets=[...new Set([...ids,...watch])]
    const rows=targets.length ? await this.messageRows(workspace,id,user.id,targets) : []
    const items=rows.flatMap(row=>{
      const tag=digestBytes(JSON.stringify(row)).slice(0,24)
      return tags.get(row.id)===tag?[]:[{...row,tag}]
    })
    return {ids,items,more:page.ids.length>40}
  }

  private async messageRows(workspace:string,id:string,userId:string,targets?:string[],includeLastDraft=false) {
    const {rows} = await pool.query(`
      SELECT message.* FROM (
        SELECT m.id,COALESCE(u.nickname,u.email) AS sender,m.sender_id AS "senderId",m.body,
          m.created_at AS "createdAt",m.sequence::text AS sequence,m.reply_to_message_id AS "replyToMessageId",
          CASE WHEN m.sender_id=$3 THEN m.project_task_id END AS "boardTaskId",
          m.sender_id=$3 AND ${retryableTurn} AND NOT EXISTS (
            SELECT FROM vacp_chat_messages x WHERE x.room_id=m.room_id AND x.sender_id=m.sender_id
              AND x.client_message_id=m.id) AS "canRetry",
          COALESCE(t.team_context->>'executingModel',t.team_context->>'modelAlias') AS "modelAlias",
          t.team_context->>'handoffFrom' AS "handoffFrom",
          m.task_id AS "taskId",COALESCE(t.team_context->>'targetAgentId',m.target_node_id::text,n.id::text) AS "targetAgentId",
          COALESCE(t.team_context->>'memberName',n.name) AS "agentName",
          CASE ${rootProblemCases}
            WHEN t.status='queued' AND pending.children THEN 'waiting'
            WHEN t.status='queued' AND n.last_seen IS NOT NULL AND n.last_seen>now()-interval '20 seconds' THEN 'queued'
            WHEN t.status='queued' AND t.dispatch_until IS NOT NULL THEN 'offline' ELSE t.status END AS "agentStatus",
          ${hostWaitReason('t','n')} AS "agentWaitReason",
          COALESCE(t.result,t.runtime_error) AS "agentReply",
          CASE WHEN t.status='running' AND (t.lease_until>=now() ${includeLastDraft?'OR n.dsh_account_id IS NOT NULL':''})
            THEN t.live_text END AS "agentDraft",
          t.team_process AS "agentProcess",
          COALESCE((SELECT jsonb_agg(jsonb_build_object('id',f.id,'name',f.name,'taskId',f.task_id,'bytes',COALESCE(f.cached_bytes,octet_length(f.content)),
            'expired',f.cached_bytes IS NOT NULL AND (c.expires_at IS NULL OR c.expires_at<=now()))
            ORDER BY f.position) FROM vacp_team_files f LEFT JOIN vacp_team_file_cache c ON c.file_id=f.id WHERE f.message_id=m.id),'[]'::jsonb) AS files,
          CASE WHEN n.dsh_account_id IS NOT NULL THEN 'dsh' WHEN n.id IS NOT NULL THEN 'mock' END AS "agentRuntime",
          COALESCE((SELECT jsonb_agg(jsonb_build_object('id',child.id,'agentName',COALESCE(child.team_context->>'memberName',worker.name),
            'input',child.input,'requestedRoleName',child.team_context->>'requestedRoleName',
            'modelAlias',COALESCE(child.team_context->>'executingModel',child.team_context->>'modelAlias'),
            'waitReason',${hostWaitReason('child','worker')},
            'status',CASE ${childProblemCases}
              WHEN child.status='queued' AND (worker.last_seen IS NULL OR worker.last_seen<=now()-interval '20 seconds') THEN 'offline'
              ELSE child.status END,
            'result',COALESCE(child.result,child.runtime_error),'process',child.team_process,
            'draft',CASE WHEN child.status='running' AND (child.lease_until>=now() ${includeLastDraft?'OR worker.dsh_account_id IS NOT NULL':''})
              THEN child.live_text END) ORDER BY child.created_at)
            FROM vacp_mock_tasks child JOIN vacp_mock_nodes worker ON worker.id=child.node_id
            WHERE child.parent_task_id=t.id),'[]'::jsonb) AS "childTasks"
        FROM vacp_chat_messages m JOIN vacp_chat_rooms r ON r.id=m.room_id
        JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=$3
        JOIN vacp_effective_members access ON access.workspace_id=r.workspace_id AND access.user_id=p.user_id
        JOIN vacp_users u ON u.id=m.sender_id
        LEFT JOIN vacp_mock_tasks t ON t.id=m.task_id LEFT JOIN vacp_mock_nodes n ON n.id=t.node_id
        CROSS JOIN LATERAL (SELECT EXISTS (
          SELECT 1 FROM vacp_mock_tasks child WHERE child.parent_task_id=t.id
            AND ((child.status='queued' AND child.dispatch_until>now()) OR (child.status='running' AND child.lease_until>=now()))
        ) AS children) pending
        WHERE r.id=$1 AND r.workspace_id=$2 ${targets?'AND m.id=ANY($4::uuid[])':''}
        ORDER BY COALESCE(m.sequence,-1) DESC,m.created_at DESC,m.id DESC LIMIT 100
      ) message ORDER BY sequence::bigint NULLS FIRST,"createdAt",id
    `,targets?[id,workspace,userId,targets]:[id,workspace,userId])
    return rows
  }

  @Get('notifications/updates')
  async completions(@Req() req:Request,@Param('workspaceId') workspace:string,
    @Res() reply:{hijack():void;raw:ServerResponse}) {
    checkId(workspace)
    const user=await actor(req)
    await member(pool,workspace,user.id)
    const response=reply.raw
    if (response.destroyed) return
    reply.hijack()
    response.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'})
    let reading=false, dirty=false, closed=false
    let last=''
    async function refresh() {
      if (closed || response.writableEnded) return
      if (reading) { dirty=true;return }
      reading=true
      try {
        if (last && (await actor(req)).id!==user.id) return response.end()
        const {rows:[counts]}=await pool.query(`
          SELECT COALESCE(c.member_count,0)::text AS member,COALESCE(c.leader_count,0)::text AS leader,
            (SELECT jsonb_object_agg(dest.category,
              jsonb_build_object('kind','room','id',msg.room_id))
             FROM (VALUES ('member',c.member_message_id),('leader',c.leader_message_id)) dest(category,message_id)
             JOIN vacp_chat_messages msg ON msg.id=dest.message_id
             JOIN vacp_chat_rooms r ON r.id=msg.room_id AND r.workspace_id=m.workspace_id
             JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=m.user_id
             LEFT JOIN vacp_chat_room_preferences pref ON pref.room_id=r.id AND pref.user_id=m.user_id
             WHERE NOT COALESCE(pref.archived,false)) AS targets
          FROM vacp_effective_members m LEFT JOIN vacp_team_completion_counts c
            ON c.workspace_id=m.workspace_id AND c.user_id=m.user_id
          WHERE m.workspace_id=$1 AND m.user_id=$2
        `,[workspace,user.id])
        if (closed || response.writableEnded) return
        if (!counts) return response.end()
        const next=JSON.stringify({member:Number(counts.member),leader:Number(counts.leader),targets:counts.targets??undefined})
        if (!response.write(last===next ? ': heartbeat\n\n' : 'data: '+next+'\n\n')) response.end()
        last=next
      } catch { response.end() }
      finally {
        reading=false
        if (dirty) {dirty=false;void refresh()}
      }
    }
    const unsubscribe=watchTeamCompletions(workspace,user.id,refresh)
    // Also reconcile cross-process updates below the Android 20 s read timeout.
    const heartbeat=setInterval(refresh,10_000)
    response.once('close',()=>{closed=true;clearInterval(heartbeat);unsubscribe()})
    void refresh()
  }

  @Get('rooms/:id/updates')
  async updates(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,
    @Res() reply:{hijack():void;raw:ServerResponse}) {
    checkId(workspace)
    const user = await actor(req)
    await room(pool,workspace,id,user.id)
    const response = reply.raw
    if (response.destroyed) return
    reply.hijack()
    response.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'})
    const notify = () => { if (!response.writableEnded && !response.write('data: changed\n\n')) response.end() }
    const unsubscribe = watchTeam(id,notify)
    watchRoomAccess(req,workspace,id,user.id,response)
    response.once('close',unsubscribe)
    notify()
  }

  @Get('rooms/:id/files/:fileId')
  @Header('Cache-Control','no-store')
  @Header('X-Content-Type-Options','nosniff')
  async download(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Param('fileId') fileId:string) {
    const size=256*1024
    const page=(offset:number)=>this.roomFile(req,workspace,id,fileId,size-1,offset)
    const file=await page(0)
    if(file.bytes<=size)return downloadAttachment(file)
    const stream=Readable.from((async function*(){
      yield file.content
      for(let offset=size;offset<file.bytes;offset+=size) {
        const next=await page(offset)
        if(next.content.length!==Math.min(size,file.bytes-offset))throw new Error('附件读取不完整')
        yield next.content
      }
    })())
    return new StreamableFile(stream,{type:'application/octet-stream',length:file.bytes,
      disposition:"attachment; filename*=UTF-8''"+encodeURIComponent(file.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))})
  }

  @Get('rooms/:id/files/:fileId/preview')
  @Header('Cache-Control','no-store')
  async preview(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Param('fileId') fileId:string) {
    const {name,content,bytes}=await this.roomFile(req,workspace,id,fileId,previewMaxBytes)
    return previewAttachment({name,content,bytes})
  }

  private async roomFile(req:Request,workspace:string,id:string,fileId:string,headBytes:number,offset=0) {
    checkId(workspace)
    checkId(id)
    checkId(fileId)
    const user = await actor(req)
    const {rows:[file]} = await pool.query<{name:string;bytes:number;content:Buffer}>(`
      SELECT f.name,COALESCE(f.cached_bytes,octet_length(f.content)) AS bytes,
        substring(CASE WHEN f.cached_bytes IS NULL THEN f.content ELSE c.payload END from $5 for $6) AS content
      FROM vacp_team_files f
      LEFT JOIN vacp_team_file_cache c ON c.file_id=f.id AND c.expires_at>now() JOIN vacp_chat_messages msg ON msg.id=f.message_id
      JOIN vacp_chat_rooms r ON r.id=msg.room_id
      JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=$4
      JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id
      WHERE r.workspace_id=$1 AND r.id=$2 AND f.id=$3
    `,[workspace,id,fileId,user.id,offset+1,headBytes+1])
    if (!file) throw new NotFoundException('附件不存在或无权访问')
    if (!file.content) throw new GoneException('附件缓存已过期，请重新上传')
    return file
  }

  @Get('file-relay-settings')
  async fileRelay(@Req() req:Request,@Param('workspaceId') workspace:string) {
    checkId(workspace)
    const user = await actor(req)
    await member(pool,workspace,user.id)
    const {enabled,maxFiles,maxTotalKiB}=await readFileRelaySettings()
    return {enabled,maxFiles,maxTotalKiB}
  }

  @Post('rooms/:id/uploads')
  async upload(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    checkId(workspace);checkId(id)
    const user=await actor(req)
    await member(pool,workspace,user.id)
    await room(pool,workspace,id,user.id)
    return stagePart([workspace,user.id,'team:'+id],body)
  }

  @Post('rooms/:id/messages')
  async send(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    checkId(workspace)
    const user = await actor(req)
    const input=(body ?? {}) as Record<string,unknown>
    const hasFiles = input.files!==undefined && !(Array.isArray(input.files) && input.files.length===0)
    const retryId=optionalId(input,'retryMessageId')
    if (retryId && Object.keys(input).some(key=>key!=='retryMessageId')) throw new BadRequestException('重试不能修改消息')
    let content = retryId || (hasFiles && typeof input.content==='string' && !input.content.trim()) ? '' : field(body,'content',1,16000)
    let selected=optionalId(input,'agentId')
    const clientMessageId=retryId ?? optionalId(input,'clientMessageId')
    let replyId=optionalId(input,'replyToMessageId')
    const boardId=optionalId(input,'boardTaskId')
    const modelAlias=boardId && input.modelAlias!=null ? field(input,'modelAlias',1,80) : undefined
    const handoff=boardId && input.handoff===true
    const gitMode=(boardId || input.parallel!==undefined) && input.gitMode!==undefined ? field(input,'gitMode',1,10) : undefined
    if (gitMode && !['diff','worktree'].includes(gitMode)) throw new BadRequestException('无效的 Git 设置')
    const parallel=parallelPlan(input.parallel,selected)
    if (parallel && gitMode!=='worktree') throw new BadRequestException('并行执行必须使用独立工作树')
    if ((boardId || parallel) && (!clientMessageId || replyId || hasFiles || !selected)) throw new BadRequestException('任务派发参数无效')
    const digest=digestBytes(JSON.stringify(retryId?['retry',retryId]:boardId?[content,selected,replyId,boardId,input.revision,modelAlias,handoff,gitMode,parallel]:
      parallel?[content,selected,replyId,gitMode,parallel]:hasFiles?[content,selected,replyId,input.files]:[content,selected,replyId]))
    const saved = await inTransaction(async db=>{
      await member(db,workspace,user.id,true)
      const current = await room(db,workspace,id,user.id,true)
      if (clientMessageId) {
        const {rows:[prior]}=await db.query(`
          SELECT id,task_id AS "taskId",request_digest FROM vacp_chat_messages WHERE room_id=$1 AND sender_id=$2 AND client_message_id=$3
        `,[id,user.id,clientMessageId])
        if (prior) {
          if (prior.request_digest!==digest) throw new ConflictException('消息请求标识已用于其他内容')
          return {id:prior.id,taskId:prior.taskId}
        }
      }
      let retryNode:string|undefined
      let retryBoard
      if (retryId) {
        const {rows:[source]}=await db.query(`
          SELECT m.body,m.reply_to_message_id,m.project_task_id,t.node_id,t.team_context->>'targetAgentId' AS agent,
            ${retryableTurn} AS allowed
          FROM vacp_chat_messages m JOIN vacp_mock_tasks t ON t.id=m.task_id
          JOIN vacp_mock_nodes n ON n.id=t.node_id AND n.workspace_id=$4
          WHERE m.id=$1 AND m.room_id=$2 AND m.sender_id=$3 FOR UPDATE OF m,t
        `,[retryId,id,user.id,workspace])
        if (!source) throw new NotFoundException()
        if (!source.allowed) throw new ConflictException('仅可重试失败或超时的普通文本消息')
        selected=source.agent
        retryNode=source.node_id
        content=source.body
        replyId=source.reply_to_message_id
        if (source.project_task_id) {
          retryBoard=await getTask(db,workspace,user.id,source.project_task_id,true)
          if (retryBoard.roomId!==id || retryBoard.lastMessageId!==retryId || retryBoard.agentId!==selected ||
              !['failed','expired'].includes(retryBoard.status)) throw new ConflictException('任务已更新')
        }
      }
      const files = hasFiles ? await resolveFiles(db,[workspace,user.id,'team:'+id],input.files,await readFileRelaySettings(db),true) : []
      const requested=current.kind==='direct' ? null : selected ?? (current.replyMode==='leader' ? current.leaderId : null)
      const {rows:[targetAgent]} = await db.query(`
        SELECT roster.*,${memberRoles('roster')} AS roles,n.dsh_account_id IS NOT NULL AS is_dsh,n.dsh_team_files AS accepts_files,
          n.dsh_team_members AS capable,v.owner_id AS owner,n.dsh_team_shared,v.id IS NOT NULL AND n.last_seen IS NOT NULL AS authorized
        FROM vacp_team_roster_v2 roster JOIN vacp_mock_nodes n ON n.id=roster.node_id
        LEFT JOIN vacp_available_team_nodes v ON v.id=n.id
        WHERE roster.room_id=$1 AND ($2 OR roster.member_id=$3) FOR SHARE OF n
      `,[id,current.kind==='direct',requested])
      const target = targetAgent?.member_id ?? requested
      if (retryId && (!targetAgent || target!==selected || targetAgent.node_id!==retryNode)) throw new NotFoundException('原 Agent 不可用')
      if (target && !targetAgent) throw new NotFoundException('Agent 不在会话中')
      const execute=targetAgent && (!targetAgent.is_dsh || targetAgent.owner===user.id || (current.kind==='group' && targetAgent.dsh_team_shared))
      if ((selected || current.kind==='direct') && targetAgent && !execute) {
        throw new ForbiddenException('设备未授权当前工作空间执行 Team 任务')
      }
      if (execute && targetAgent.is_dsh && !targetAgent.authorized) throw new ForbiddenException('宿主授权已失效')
      if (execute && targetAgent.is_dsh && targetAgent.config_version && !targetAgent.capable) throw new ConflictException('宿主需要更新 Team 插件')
      if (files.length && execute && !targetAgent.accepts_files) throw new BadRequestException('该 Agent 当前不支持 Team 附件')
      if (parallel && current.kind!=='group') throw new BadRequestException('请在 Team 群聊中使用并行开发')
      if (parallel && (!execute || !targetAgent.is_dsh || targetAgent.owner!==user.id))
        throw new ForbiddenException('Git 工作区仅限设备所有者使用')
      const board=boardId ? await getTask(db,workspace,user.id,boardId,true) : null
      if (board) {
        if (board.roomId!==current.id || !execute || (!handoff && board.agentId!==target) || selected!==target)
          throw new NotFoundException('原会话或 Agent 不可用')
        checkRevision(board,input)
        if (gitMode && (!targetAgent.is_dsh || targetAgent.owner!==user.id))
          throw new ForbiddenException('Git 工作区仅限设备所有者使用')
        if (modelAlias && (!targetAgent.is_dsh || !(await db.query(
          'SELECT 1 FROM vacp_gateway_routes WHERE workspace_id=$1 AND alias=$2 AND enabled FOR SHARE',[workspace,modelAlias])).rowCount))
          throw new BadRequestException('当前 Agent 或工作空间不支持该模型')
        content=taskPrompt(board,content)
        replyId=!targetAgent.is_dsh || board.previousProjectId===(board.projectId ?? board.id) ? board.lastMessageId : null
      }
      let quoted
      if (replyId) {
        const {rows:[reference]}=await db.query(`
          SELECT cm.id AS "messageId",cm.body AS content,
            jsonb_build_object('kind','human','id',cm.sender_id,'displayName',COALESCE(u.nickname,u.email)) AS sender
          FROM vacp_chat_messages cm JOIN vacp_users u ON u.id=cm.sender_id
          WHERE cm.id=$1 AND cm.room_id=$2
        `,[replyId,id])
        if (!reference) throw new NotFoundException('引用消息不在当前会话')
        quoted=board?.previousResult ? {...reference,agentReply:board.previousResult} : reference
      }
      const mid = randomUUID()
      const {rows:[sequence]}=await db.query<{next_sequence:string}>(`
        UPDATE vacp_chat_rooms SET next_sequence=next_sequence+1,updated_at=clock_timestamp()
        WHERE id=$1 RETURNING next_sequence
      `,[id])
      let taskId: string|null = null
      if (execute) {
        const { rows:[task] } = await db.query<{id:string}>(`
          INSERT INTO vacp_mock_tasks(id,node_id,input,is_chat,team_context,dispatch_until,created_at)
          SELECT $1,id,$4,true,$5,clock_timestamp()+interval '10 minutes',clock_timestamp()
          FROM vacp_mock_nodes WHERE id=$2 AND workspace_id=$3 RETURNING id
        `,[randomUUID(),targetAgent.node_id,workspace,content,{
          workspaceId:workspace,roomId:id,messageId:mid,dshTeamwork:!gitMode && current.dshTeamwork,sequence:sequence.next_sequence,
          sender:{kind:'human',id:user.id,displayName:user.nickname??user.email},requestedByUserId:user.id,
          ...(retryId ? {retryOf:retryId} : {}),
          targetAgentId:target,canDelegate:!gitMode && current.kind==='group' && target===current.leaderId,quotedMessages:quoted ? [quoted] : [],
          memberName:targetAgent.display_name,duty:target===current.leaderId?'leader':targetAgent.duty,
          ...(targetAgent.config_version ? {memberVersion:targetAgent.config_version,roles:targetAgent.roles,
            binding:targetAgent.binding,instructions:targetAgent.instructions} : {}),
          ...(board && targetAgent.is_dsh && projectSession(board.projectId ?? board.id,workspace,id,target,
            targetAgent.binding==='task' || !!modelAlias || !!gitMode)),
          ...(board && board.agentId!==target ? {handoffFrom:board.agentId} : {}),
          ...(modelAlias ? {modelAlias,binding:'task'} : {}),
          ...(gitMode ? {binding:'task',boardTaskId:boardId ?? mid,
            ...(parallel ? {parallel:true,delegated:true,duty:'reviewer'} : {gitMode})} : {}),
        }])
        if (!task) throw new NotFoundException('Agent 不可用')
        taskId = task.id
        if (parallel) {
          await db.query("UPDATE vacp_mock_tasks SET dispatch_until=now()+interval '25 minutes' WHERE id=$1",[taskId])
          await queueParallel(db,parallel,{id:taskId,node:targetAgent.node_id,room:id,workspace,owner:user.id,
            primary:target,projectId:board?.projectId ?? board?.id ?? null,boardId,message:mid,input:content,modelAlias,sender:user.nickname??user.email,quotedMessages:quoted?[quoted]:[]})
        }
      }
      await db.query(`INSERT INTO vacp_chat_messages
        (id,room_id,sender_id,body,task_id,sender_name,sequence,client_message_id,request_digest,reply_to_message_id,target_node_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [mid,id,user.id,content,taskId,user.nickname??user.email,sequence.next_sequence,clientMessageId,digest,replyId,execute ? targetAgent.node_id : null])
      if (taskId && retryBoard) {
        await db.query('UPDATE vacp_project_tasks SET last_message_id=$2,updated_at=now(),revision=revision+1 WHERE id=$1',[retryBoard.id,mid])
        await db.query(`UPDATE vacp_chat_messages m SET project_task_id=s.project_task_id,project_requirements=s.project_requirements
          FROM vacp_chat_messages s WHERE m.id=$1 AND s.id=$2`,[mid,retryId])
      } else if (taskId && board) {
        await db.query(`UPDATE vacp_project_tasks SET last_message_id=$2,agent_id=$3,updated_at=now(),revision=revision+1 WHERE id=$1`,[board.id,mid,target])
        await db.query(`UPDATE vacp_chat_messages SET project_task_id=$2,project_requirements=$3::jsonb WHERE id=$1`,
          [mid,board.id,JSON.stringify([board.goal,board.criteria,board.context])])
      }
      if (files.length) await cacheTeamFiles(db,workspace,mid,files)
      return { id:mid,taskId }
    })
    teamChanged(id)
    return saved
  }
}
