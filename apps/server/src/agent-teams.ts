import { Body, Controller, GoneException, ForbiddenException, Get, Header, NotFoundException, Param, Patch, Post, Req, Res, StreamableFile, BadRequestException, ConflictException } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { Pool, PoolClient } from 'pg'
import { pool } from './database.js'
import { actor, field, uuid } from './identity.js'
import type { WorkspaceRequest } from './workspace-access.js'
import { promptFiles, readFileRelaySettings } from './file-relay-settings.js'
import { cacheTeamFiles } from './team-file-cache.js'
import { teamChanged, watchTeam } from './team-updates.js'

type Request = WorkspaceRequest
type Room = { id:string; kind:'group'|'direct'; name:string|null; replyMode:'mention'|'leader'; leaderId:string|null }
type Participant = { id:string; name:string; kind:'human'|'agent'; online:boolean; runtime:'mock'|'dsh'|null; canInvoke?:boolean }
const checkId = (id:string) => { if (!uuid.test(id)) throw new NotFoundException() }

function ids(body:unknown, key:string) {
  const value = body && typeof body === 'object' ? Reflect.get(body,key) : undefined
  if (!Array.isArray(value) || value.length > 30 ||
      value.some(id => typeof id !== 'string' || !uuid.test(id))) throw new BadRequestException('会话成员格式无效')
  return [...new Set<string>(value.map(id => id.toLowerCase()))]
}

async function inTransaction<T>(action:(db:PoolClient)=>Promise<T>) {
  const db = await pool.connect()
  try {
    await db.query('BEGIN')
    const result = await action(db)
    await db.query('COMMIT')
    return result
  } catch (error) {
    await db.query('ROLLBACK')
    throw error
  } finally { db.release() }
}

async function member(db:Pool|PoolClient, workspace:string, user:string, write=false) {
  const { rows:[entry] } = await db.query<{role:string}>(
    'SELECT role FROM vacp_members WHERE workspace_id=$1 AND user_id=$2' + (write ? ' FOR SHARE' : ''),
    [workspace,user],
  )
  if (!entry) throw new NotFoundException()
  if (write && entry.role === 'viewer') throw new ForbiddenException('只读成员无法创建会话或发送消息')
  return entry
}

const roomFields = `r.id,r.kind,r.name,r.leader_node_id AS "leaderId",
  CASE WHEN r.leader_node_id IS NULL THEN 'mention' ELSE r.reply_mode END AS "replyMode"`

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
    JOIN vacp_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id
    WHERE r.id=$1 AND r.workspace_id=$2 ${lock ? 'FOR UPDATE OF r' : ''}
  `, [roomId,workspace,userId])
  if (!entry) throw new NotFoundException()
  return entry
}

const rosterSql = `
  SELECT p.room_id,u.id,u.email AS name,'human' AS kind,true AS online,NULL AS runtime,false AS "canInvoke" FROM vacp_chat_people p
  JOIN vacp_chat_rooms r ON r.id=p.room_id JOIN vacp_users u ON u.id=p.user_id
  JOIN vacp_members m ON m.workspace_id=r.workspace_id AND m.user_id=u.id WHERE p.room_id=ANY($1::uuid[])
  UNION ALL
  SELECT a.room_id,n.id,n.name,'agent',COALESCE(n.last_seen > now()-interval '20 seconds',false),
    CASE WHEN n.dsh_account_id IS NULL THEN 'mock' ELSE 'dsh' END,
    n.dsh_account_id IS NULL OR account.user_id=$2
  FROM vacp_chat_agents a JOIN vacp_mock_nodes n ON n.id=a.node_id
  LEFT JOIN vacp_plugin_accounts account ON account.id=n.dsh_account_id
  WHERE a.room_id=ANY($1::uuid[])`

@Controller('api/v1/workspaces/:workspaceId/agent-teams')
export class AgentTeamsController {
  @Get('directory')
  async directory(@Req() req:Request,@Param('workspaceId') workspace:string) {
    checkId(workspace)
    const user = await actor(req)
    const access = await member(pool,workspace,user.id)
    if (access.role === 'viewer') throw new ForbiddenException()
    const {rows} = await pool.query<Participant>(`
      SELECT u.id,u.email AS name,'human' AS kind,true AS online,NULL AS runtime
      FROM vacp_members m JOIN vacp_users u ON u.id=m.user_id WHERE m.workspace_id=$1 AND u.id<>$2
      UNION ALL SELECT n.id,n.name,'agent',COALESCE(n.last_seen > now()-interval '20 seconds',false),
        CASE WHEN n.dsh_account_id IS NULL THEN 'mock' ELSE 'dsh' END
      FROM vacp_mock_nodes n LEFT JOIN vacp_plugin_accounts account ON account.id=n.dsh_account_id
      WHERE n.workspace_id=$1 AND (n.dsh_account_id IS NULL OR (
        account.user_id=$2 AND account.expires_at>now() AND n.last_seen>now()-interval '20 seconds'
        AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations
          WHERE account_id=account.id AND workspace_id=$1)
      )) ORDER BY kind,name
    `,[workspace,user.id])
    return rows
  }

  @Get('rooms')
  async list(@Req() req:Request,@Param('workspaceId') workspace:string) {
    checkId(workspace)
    const user = await actor(req)
    const {rows} = await pool.query<Room>(`
      SELECT ${roomFields} FROM vacp_chat_rooms r
      JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=$2
      JOIN vacp_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id
      WHERE r.workspace_id=$1 ORDER BY r.updated_at DESC,r.id
    `,[workspace,user.id])
    const {rows:roster} = await pool.query<Participant & {room_id:string}>(rosterSql,[rows.map(r=>r.id),user.id])
    return rows.map(r=>({...r,participants:roster.filter(row=>row.room_id===r.id)}))
  }

  @Patch('rooms/:id/settings')
  async settings(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    checkId(workspace)
    const user=await actor(req)
    const input=(body ?? {}) as Record<string,unknown>
    const mode=input.replyMode
    const leader=optionalId(input,'leaderId')
    if (mode!=='mention' && mode!=='leader') throw new BadRequestException('回复模式无效')
    if (mode==='leader' && !leader) throw new BadRequestException('请先选择 Leader')
    return inTransaction(async db=>{
      const access=await member(db,workspace,user.id,true)
      if (!['owner','admin'].includes(access.role)) throw new ForbiddenException()
      const current=await room(db,workspace,id,user.id,true)
      if (current.kind!=='group') throw new BadRequestException('只有群聊可以配置 Leader')
      if (leader) {
        const eligible=await db.query(`
          SELECT n.id FROM vacp_chat_agents a JOIN vacp_mock_nodes n ON n.id=a.node_id
          WHERE a.room_id=$1 AND n.id=$2 AND n.workspace_id=$3 FOR SHARE OF n
        `,[id,leader,workspace])
        if (!eligible.rowCount) throw new NotFoundException('Leader 不在当前房间')
      }
      await db.query('UPDATE vacp_chat_rooms SET leader_node_id=$2,reply_mode=$3 WHERE id=$1',[id,leader,mode])
      return {id,leaderId:leader,replyMode:mode}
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
    if (!count || count > 30 || (kind === 'direct' && count !== 1)) throw new BadRequestException('请选择合适的会话成员')
    const name = kind === 'group' ? field(body,'name',1,80) : null
    const directKey = kind==='direct' ? (agents[0] ? 'agent:'+user.id+':'+agents[0] : 'human:'+ [user.id,humans[0]].sort().join(':')) : null
    return inTransaction(async db=>{
      await member(db,workspace,user.id,true)
      const eligible = await db.query('SELECT user_id FROM vacp_members WHERE workspace_id=$1 AND user_id=ANY($2::uuid[]) FOR SHARE',[workspace,humans])
      const nodes = await db.query(`
        SELECT n.id FROM vacp_mock_nodes n WHERE n.workspace_id=$1 AND n.id=ANY($2::uuid[])
          AND (n.dsh_account_id IS NULL OR EXISTS (
            SELECT 1 FROM vacp_plugin_accounts account WHERE account.id=n.dsh_account_id
              AND account.user_id=$3 AND account.expires_at>now()
              AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations
                WHERE account_id=account.id AND workspace_id=$1)
          )) FOR SHARE
      `,[workspace,agents,user.id])
      if (eligible.rowCount!==humans.length || nodes.rowCount!==agents.length) throw new NotFoundException('成员或 Agent 不在当前工作空间')
      const {rows:[created]} = await db.query<{id:string}>(`
        INSERT INTO vacp_chat_rooms(id,workspace_id,kind,name,direct_key) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(workspace_id,direct_key) DO UPDATE SET direct_key=excluded.direct_key RETURNING id
      `,[randomUUID(),workspace,kind,name,directKey])
      await db.query('INSERT INTO vacp_chat_people(room_id,user_id) SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING',[created.id,[user.id,...humans]])
      await db.query('INSERT INTO vacp_chat_agents(room_id,node_id) SELECT $1,unnest($2::uuid[]) ON CONFLICT DO NOTHING',[created.id,agents])
      return { id:created.id }
    })
  }

  @Get('rooms/:id/messages')
  async messages(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string) {
    checkId(workspace)
    const user = await actor(req)
    await room(pool,workspace,id,user.id)
    const {rows} = await pool.query(`
      SELECT message.* FROM (
        SELECT m.id,COALESCE(m.sender_name,u.email) AS sender,m.sender_id AS "senderId",m.body,
          m.created_at AS "createdAt",m.sequence::text AS sequence,m.reply_to_message_id AS "replyToMessageId",
          m.task_id AS "taskId",COALESCE(m.target_node_id,n.id) AS "targetAgentId",n.name AS "agentName",
          CASE WHEN n.dsh_account_id IS NOT NULL AND t.status='running' AND t.lease_until<now() THEN 'unknown'
            WHEN t.runtime_error IS NOT NULL THEN 'failed'
            WHEN (t.status='queued' OR (t.status='running' AND t.lease_until<now()))
              AND t.dispatch_until<=now() THEN 'expired'
            WHEN t.status='queued' AND EXISTS (SELECT 1 FROM vacp_mock_tasks child
                WHERE child.parent_task_id=t.id AND child.status<>'succeeded' AND
                  (child.dispatch_until>now() OR (child.status='running' AND child.lease_until>=now()))) THEN 'waiting'
            WHEN t.status='queued' AND n.last_seen IS NOT NULL AND n.last_seen>now()-interval '20 seconds' THEN 'queued'
            WHEN t.status='queued' AND t.dispatch_until IS NOT NULL THEN 'offline' ELSE t.status END AS "agentStatus",
          COALESCE(t.result,t.runtime_error) AS "agentReply",
          CASE WHEN t.status='running' AND t.lease_until>=now() THEN t.live_text END AS "agentDraft",
          COALESCE((SELECT jsonb_agg(jsonb_build_object('id',f.id,'name',f.name,'bytes',COALESCE(f.cached_bytes,octet_length(f.content)),
            'expired',f.cached_bytes IS NOT NULL AND (c.expires_at IS NULL OR c.expires_at<=now()))
            ORDER BY f.position) FROM vacp_team_files f LEFT JOIN vacp_team_file_cache c ON c.file_id=f.id WHERE f.message_id=m.id),'[]'::jsonb) AS files,
          CASE WHEN n.dsh_account_id IS NOT NULL THEN 'dsh' WHEN n.id IS NOT NULL THEN 'mock' END AS "agentRuntime",
          COALESCE((SELECT jsonb_agg(jsonb_build_object('id',child.id,'agentName',worker.name,
            'status',CASE WHEN child.runtime_error IS NOT NULL THEN 'failed'
              WHEN worker.dsh_account_id IS NOT NULL AND child.status='running' AND child.lease_until<now() THEN 'unknown'
              WHEN child.status<>'succeeded' AND child.dispatch_until<=now()
              AND (child.lease_until IS NULL OR child.lease_until<now()) THEN 'expired' ELSE child.status END,
            'result',COALESCE(child.result,child.runtime_error),
            'draft',CASE WHEN child.status='running' AND child.lease_until>=now() THEN child.live_text END) ORDER BY child.created_at)
            FROM vacp_mock_tasks child JOIN vacp_mock_nodes worker ON worker.id=child.node_id
            WHERE child.parent_task_id=t.id),'[]'::jsonb) AS "childTasks"
        FROM vacp_chat_messages m JOIN vacp_chat_rooms r ON r.id=m.room_id
        JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=$3
        JOIN vacp_members access ON access.workspace_id=r.workspace_id AND access.user_id=p.user_id
        JOIN vacp_users u ON u.id=m.sender_id
        LEFT JOIN vacp_mock_tasks t ON t.id=m.task_id LEFT JOIN vacp_mock_nodes n ON n.id=t.node_id
        WHERE r.id=$1 AND r.workspace_id=$2 ORDER BY m.sequence DESC NULLS LAST,m.created_at DESC,m.id DESC LIMIT 100
      ) message ORDER BY sequence::bigint NULLS FIRST,"createdAt",id
    `,[id,workspace,user.id])
    return rows
  }

  @Get('rooms/:id/updates')
  async updates(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,
    @Res() reply:{hijack():void;raw:ServerResponse}) {
    checkId(workspace)
    const user = await actor(req)
    await room(pool,workspace,id,user.id)
    reply.hijack()
    const response = reply.raw
    response.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8',
      'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'})
    const notify = () => { if (!response.writableEnded && !response.write('data: changed\n\n')) response.end() }
    const unsubscribe = watchTeam(id,notify)
    const heartbeat = setInterval(() => {
      void actor(req).then(actor=>room(pool,workspace,id,actor.id)).then(()=>{
        if (!response.writableEnded && !response.write(': heartbeat\n\n')) response.end()
      }).catch(()=>response.end())
    },5000)
    response.on('close',()=>{clearInterval(heartbeat);unsubscribe()})
    notify()
  }

  @Get('rooms/:id/files/:fileId')
  @Header('Cache-Control','no-store')
  @Header('X-Content-Type-Options','nosniff')
  async download(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Param('fileId') fileId:string) {
    checkId(workspace)
    checkId(id)
    checkId(fileId)
    const user = await actor(req)
    const {rows:[file]} = await pool.query<{name:string;content:Buffer}>(`
      SELECT f.name,CASE WHEN f.cached_bytes IS NULL THEN f.content ELSE c.payload END AS content FROM vacp_team_files f
      LEFT JOIN vacp_team_file_cache c ON c.file_id=f.id AND c.expires_at>now() JOIN vacp_chat_messages msg ON msg.id=f.message_id
      JOIN vacp_chat_rooms r ON r.id=msg.room_id
      JOIN vacp_chat_people p ON p.room_id=r.id AND p.user_id=$4
      JOIN vacp_members m ON m.workspace_id=r.workspace_id AND m.user_id=p.user_id
      WHERE r.workspace_id=$1 AND r.id=$2 AND f.id=$3
    `,[workspace,id,fileId,user.id])
    if (!file) throw new NotFoundException('附件不存在或无权访问')
    if (!file.content) throw new GoneException('附件缓存已过期，请重新上传')
    return new StreamableFile(file.content,{type:'application/octet-stream',length:file.content.length,
      disposition:"attachment; filename*=UTF-8''"+encodeURIComponent(file.name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))})
  }

  @Get('file-relay-settings')
  async fileRelay(@Req() req:Request,@Param('workspaceId') workspace:string) {
    checkId(workspace)
    const user = await actor(req)
    await member(pool,workspace,user.id)
    const {enabled,maxFiles,maxTotalKiB}=await readFileRelaySettings()
    return {enabled,maxFiles,maxTotalKiB}
  }

  @Post('rooms/:id/messages')
  async send(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    checkId(workspace)
    const user = await actor(req)
    const input=(body ?? {}) as Record<string,unknown>
    const hasFiles = input.files!==undefined && !(Array.isArray(input.files) && input.files.length===0)
    const content = hasFiles && typeof input.content==='string' && !input.content.trim() ? '' : field(body,'content',1,2000)
    const selected=optionalId(input,'agentId')
    const clientMessageId=optionalId(input,'clientMessageId')
    const replyId=optionalId(input,'replyToMessageId')
    const digest=createHash('sha256').update(JSON.stringify(hasFiles?[content,selected,replyId,input.files]:[content,selected,replyId])).digest('hex')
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
      const files = hasFiles ? promptFiles(input.files,await readFileRelaySettings(db)) : []
      const {rows:agents} = await db.query<{node_id:string; is_dsh:boolean; owner:string|null; accepts_files:boolean}>(`
        SELECT roster.node_id,n.dsh_account_id IS NOT NULL AS is_dsh,a.user_id AS owner,n.dsh_team_files AS accepts_files
        FROM vacp_chat_agents roster JOIN vacp_mock_nodes n ON n.id=roster.node_id
        LEFT JOIN vacp_plugin_accounts a ON a.id=n.dsh_account_id
        WHERE roster.room_id=$1
      `,[id])
      const target = current.kind==='direct' ? agents[0]?.node_id : selected ?? (current.replyMode==='leader' ? current.leaderId : null)
      const targetAgent=agents.find(agent=>agent.node_id===target)
      if (target && !targetAgent) throw new NotFoundException('Agent 不在会话中')
      if (targetAgent?.is_dsh && targetAgent.owner!==user.id && selected) {
        throw new ForbiddenException('只有设备登录账号可以调用该 DSH')
      }
      const execute=targetAgent && (!targetAgent.is_dsh || targetAgent.owner===user.id)
      if (files.length && execute && !targetAgent.accepts_files) throw new BadRequestException('该 Agent 当前不支持 Team 附件')
      let quoted
      if (replyId) {
        const {rows:[reference]}=await db.query(`
          SELECT cm.id AS "messageId",cm.body AS content,
            jsonb_build_object('kind','human','id',cm.sender_id,'displayName',COALESCE(cm.sender_name,u.email)) AS sender
          FROM vacp_chat_messages cm JOIN vacp_users u ON u.id=cm.sender_id
          WHERE cm.id=$1 AND cm.room_id=$2
        `,[replyId,id])
        if (!reference) throw new NotFoundException('引用消息不在当前会话')
        quoted=reference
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
        `,[randomUUID(),target,workspace,content,{
          workspaceId:workspace,roomId:id,messageId:mid,sequence:sequence.next_sequence,
          sender:{kind:'human',id:user.id,displayName:user.email},requestedByUserId:user.id,
          targetAgentId:target,canDelegate:!targetAgent.is_dsh && target===current.leaderId,quotedMessages:quoted ? [quoted] : [],
        }])
        if (!task) throw new NotFoundException('Agent 不可用')
        taskId = task.id
      }
      await db.query(`INSERT INTO vacp_chat_messages
        (id,room_id,sender_id,body,task_id,sender_name,sequence,client_message_id,request_digest,reply_to_message_id,target_node_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [mid,id,user.id,content,taskId,user.email,sequence.next_sequence,clientMessageId,digest,replyId,execute ? target : null])
      if (files.length) await cacheTeamFiles(db,workspace,mid,files)
      return { id:mid,taskId }
    })
    teamChanged(id)
    return saved
  }
}
