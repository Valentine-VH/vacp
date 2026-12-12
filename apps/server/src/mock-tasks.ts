import { Body, Controller, Get, Param, Post, Req, UnauthorizedException, ForbiddenException, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common'
import { randomBytes, randomUUID } from 'node:crypto'
import { actor, field, uuid } from './identity.js'
import { digest } from './crypto.js'
import { inTransaction, pool } from './database.js'
import { recordTeamCompletion, teamChanged } from './team-updates.js'
import type { PoolClient } from 'pg'

type Request = { headers: { cookie?: string; authorization?: string } }

async function workspace(req: Request, id: string, write = false) {
  const user = await actor(req)
  if (!uuid.test(id)) throw new NotFoundException()
  const { rows: [member] } = await pool.query<{ role: string }>(
    'SELECT role FROM vacp_effective_members WHERE workspace_id=$1 AND user_id=$2', [id,user.id],
  )
  if (!member) throw new NotFoundException()
  if (write && !['owner','admin'].includes(member.role)) throw new ForbiddenException()
}

async function nodeIdentity(req: Request, db: Pick<PoolClient,'query'> = pool) {
  const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
  if (!token) throw new UnauthorizedException()
  const { rows: [node] } = await db.query<{ id: string }>(
    'UPDATE vacp_mock_nodes SET last_seen=now() WHERE credential=$1 AND dsh_account_id IS NULL RETURNING id', [digest(token)],
  )
  if (!node) throw new UnauthorizedException()
  return node.id
}

const teamAccess = `(NOT t.is_chat OR EXISTS (
  SELECT 1 FROM vacp_chat_messages cm JOIN vacp_chat_rooms r ON r.id=cm.room_id
  JOIN vacp_effective_members m ON m.workspace_id=r.workspace_id AND m.user_id=cm.sender_id
  JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=cm.sender_id
  JOIN vacp_chat_agents a ON a.room_id=r.id AND a.node_id=t.node_id
  WHERE cm.task_id=COALESCE(t.parent_task_id,t.id) AND m.role<>'viewer'
))`
const childPending = `child.status<>'succeeded' AND
  (child.dispatch_until>now() OR (child.status='running' AND child.lease_until>=now()))`

@Controller('api/v1')
export class MockTaskController {
  @Get('workspaces/:id/mock-nodes')
  async nodes(@Req() req: Request, @Param('id') id: string) {
    await workspace(req,id)
    const { rows } = await pool.query(
      "SELECT id,name, COALESCE(last_seen > now() - interval '20 seconds', false) AS online FROM vacp_mock_nodes WHERE workspace_id=$1 AND dsh_account_id IS NULL ORDER BY name", [id],
    )
    return rows
  }

  @Post('workspaces/:id/mock-nodes')
  async createNode(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    await workspace(req,id,true)
    const name = field(body,'name',1,80)
    const nodeId = randomUUID()
    const token = randomBytes(32).toString('base64url')
    await pool.query('INSERT INTO vacp_mock_nodes(id,workspace_id,name,credential) VALUES($1,$2,$3,$4)', [nodeId,id,name,digest(token)])
    return { id:nodeId,name,token }
  }

  @Get('workspaces/:id/mock-tasks')
  async tasks(@Req() req: Request, @Param('id') id: string) {
    await workspace(req,id)
    const { rows } = await pool.query(`
      SELECT t.id,t.input,t.status,t.result,n.name AS node FROM vacp_mock_tasks t
      JOIN vacp_mock_nodes n ON n.id=t.node_id WHERE n.workspace_id=$1
      AND NOT t.is_chat
      ORDER BY t.created_at DESC,t.id DESC LIMIT 50
    `, [id])
    return rows
  }

  @Post('workspaces/:id/mock-tasks')
  async submit(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    await workspace(req,id,true)
    const nodeId = field(body,'nodeId',36,36)
    const input = field(body,'input',1,2000)
    if (!uuid.test(nodeId)) throw new BadRequestException('Invalid node')
    const { rows: [task] } = await pool.query(`
      INSERT INTO vacp_mock_tasks(id,node_id,input)
      SELECT $1,id,$4 FROM vacp_mock_nodes
      WHERE id=$2 AND workspace_id=$3 AND last_seen > now() - interval '20 seconds' AND dsh_account_id IS NULL
      RETURNING id,status
    `, [randomUUID(),nodeId,id,input])
    if (!task) throw new ConflictException('节点不在线或不可用')
    return task
  }

  @Post('mock-node/poll')
  async poll(@Req() req: Request) {
    const db=await pool.connect()
    try {
      await db.query('BEGIN')
      const nodeId=await nodeIdentity(req,db)
      const lease=randomUUID()
      const {rows:[task]}=await db.query(`
      WITH next AS (
        SELECT id FROM vacp_mock_tasks t WHERE node_id=$1
        AND (status='queued' OR (status='running' AND lease_until < now()))
        AND (dispatch_until IS NULL OR dispatch_until>now())
        AND ${teamAccess}
        AND NOT EXISTS (SELECT 1 FROM vacp_mock_tasks child WHERE child.parent_task_id=t.id AND ${childPending})
        AND (NOT t.is_chat OR NOT EXISTS (
          SELECT 1 FROM vacp_mock_tasks active WHERE active.node_id=t.node_id AND active.is_chat
            AND active.status='running' AND active.lease_until>=now()
        ))
        ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE vacp_mock_tasks t SET status='running',lease=$2,lease_until=now()+interval '15 seconds'
      WHERE id=(SELECT id FROM next)
      RETURNING id,input,lease,team_context AS "teamContext",
        COALESCE((SELECT jsonb_agg(jsonb_build_object('taskId',child.id,'agentId',child.node_id,'result',child.result,
          'status',CASE WHEN child.status='succeeded' THEN 'succeeded' ELSE 'expired' END) ORDER BY child.created_at)
          FROM vacp_mock_tasks child WHERE child.parent_task_id=t.id),'[]'::jsonb) AS "childResults"
      `,[nodeId,lease])
      await db.query('COMMIT')
      return {task:task ?? null}
    } catch(error) {
      await db.query('ROLLBACK')
      throw error
    } finally { db.release() }
  }

  @Post('mock-node/tasks/:id/delegate')
  async delegate(@Req() req:Request,@Param('id') id:string,@Body() body:unknown) {
    const lease=field(body,'lease',36,36)
    const target=field(body,'targetAgentId',36,36)
    const delegationKey=field(body,'delegationKey',36,36)
    const input=field(body,'input',1,2000)
    if (![id,lease,target,delegationKey].every(value=>uuid.test(value))) throw new BadRequestException('任务标识无效')
    const db=await pool.connect()
    try {
      await db.query('BEGIN')
      const nodeId=await nodeIdentity(req,db)
      const {rows:[parent]}=await db.query(`
        SELECT t.team_context AS context,n.name,(t.status='running' AND t.lease=$3 AND t.lease_until>=now()) AS active
        FROM vacp_mock_tasks t JOIN vacp_mock_nodes n ON n.id=t.node_id
        WHERE t.id=$1 AND t.node_id=$2 AND t.parent_task_id IS NULL
          AND t.team_context->>'canDelegate'='true' AND ${teamAccess} FOR UPDATE OF t
      `,[id,nodeId,lease])
      if (!parent) throw new ForbiddenException('当前任务没有委派权限')
      if (target.toLowerCase()===nodeId) throw new BadRequestException('不能委派给自己')
      const {rows:[previous]}=await db.query('SELECT id,node_id,input FROM vacp_mock_tasks WHERE parent_task_id=$1 AND delegation_key=$2',[id,delegationKey])
      if (previous) {
        if (previous.node_id!==target.toLowerCase() || previous.input!==input) throw new ConflictException('委派标识已用于其他内容')
        await db.query('COMMIT')
        return {id:previous.id}
      }
      if (!parent.active) throw new ConflictException('任务租约已失效')
      const count=await db.query('SELECT id FROM vacp_mock_tasks WHERE parent_task_id=$1 LIMIT 4',[id])
      if (count.rows.length===4) throw new ConflictException('本次任务的委派数量已达上限')
      const {workspaceId,roomId,messageId,requestedByUserId}=parent.context
      const {rows:[child]}=await db.query(`
        INSERT INTO vacp_mock_tasks(id,node_id,input,is_chat,team_context,dispatch_until,parent_task_id,delegation_key)
        SELECT $1,n.id,$4,true,$5::jsonb || CASE WHEN a.config_version>0 THEN jsonb_build_object(
          'memberName',COALESCE(a.display_name,n.name),'memberVersion',a.config_version,'binding','fixed','duty',a.duty,
          'instructions',a.instructions,'roles',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',role.id,'name',role.name) ORDER BY role.name)
            FROM vacp_team_roles role WHERE role.room_id=a.room_id AND role.id=ANY(a.role_ids)),'[]'::jsonb)) ELSE '{}'::jsonb END,
          clock_timestamp()+interval '10 minutes',$6,$7
        FROM vacp_chat_agents a JOIN vacp_available_team_nodes n ON n.id=a.node_id
        JOIN vacp_chat_rooms r ON r.id=a.room_id AND r.workspace_id=n.workspace_id
        WHERE a.room_id=$2 AND n.id=$3 AND (n.dsh_account_id IS NULL OR n.owner_id=$8 OR (r.kind='group' AND n.dsh_team_shared))
        RETURNING id
      `,[randomUUID(),roomId,target,input,{
        workspaceId,roomId,messageId,requestedByUserId,parentTaskId:id,delegatedByAgentId:nodeId,targetAgentId:target.toLowerCase(),
        sender:{kind:'agent',id:nodeId,displayName:parent.name},canDelegate:false,
      },id,delegationKey,requestedByUserId])
      if (!child) throw new NotFoundException('目标 Agent 不在当前房间')
      await db.query("UPDATE vacp_mock_tasks SET status='queued',lease=NULL,lease_until=NULL,dispatch_until=NULL WHERE id=$1",[id])
      await db.query('COMMIT')
      return child
    } catch(error) {
      await db.query('ROLLBACK')
      throw error
    } finally {db.release()}
  }

  @Post('mock-node/tasks/:id/complete')
  async complete(@Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    const nodeId = await nodeIdentity(req)
    const lease = field(body,'lease',36,36)
    const result = field(body,'result',1,4000)
    if (!uuid.test(id) || !uuid.test(lease)) throw new BadRequestException('Invalid task or lease')
    const completed=await inTransaction(async db=>{
      const {rows:[task]} = await db.query<{room:string|null}>(`
        UPDATE vacp_mock_tasks t SET status='succeeded',result=$4
        WHERE id=$1 AND node_id=$2 AND lease=$3 AND status='running' AND lease_until >= now() AND ${teamAccess}
        RETURNING t.team_context->>'roomId' AS room
      `, [id,nodeId,lease,result])
      if (!task) throw new ConflictException('任务租约已失效')
      if (task.room) return {room:task.room,notify:await recordTeamCompletion(db,id)}
    })
    if (completed) {
      completed.notify()
      teamChanged(completed.room)
    }
    return { status:'succeeded' }
  }
}
