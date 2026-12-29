import {plannerRelease} from './official-skills.js'
import { Body, Controller, Delete, ForbiddenException, Get, Header, HttpCode, NotFoundException, Param, Post, Put, Query, Req, UnauthorizedException, BadRequestException } from '@nestjs/common'
import { randomBytes, randomUUID } from 'node:crypto'
import {agentChatEditable,agentOnline,closeConnections} from './agent-presence.js'
import {chatPlugin,chatProvider} from './chat-providers.js'
import { browserSessionHash, field, uuid } from './identity.js'
import { isMobileRequest } from './mobile-access.js'
import { digest } from './crypto.js'
import { publicOrigin } from './deployment-pairing.js'
import { lockClientSlots, requireClientSlot } from './client-limits.js'
import { withClientLogin } from './client-login-codes.js'
import { pool, inTransaction } from './database.js'
import { requireWorkspaceAccess, type WorkspaceRequest } from './workspace-access.js'

const token = (prefix:string) => prefix + randomBytes(32).toString('base64url')
const codePattern = /^vacp_pair_[\w-]{43}$/

type AgentTag={id:string;name:string;color:string}
const listTags=async(workspace:string)=>(await pool.query<AgentTag>(
  'SELECT id,name,color FROM vacp_agent_tags WHERE workspace_id=$1 ORDER BY lower(name),id',[workspace])).rows

function readTag(body:unknown) {
  const name=field(body,'name',1,32)
  const color=field(body,'color',7,7).toLowerCase()
  if (/[\u0000-\u001f\u007f]/u.test(name) || !/^#[0-9a-f]{6}$/.test(color)) {
    throw new BadRequestException('请填写单行标签名称和有效的颜色')
  }
  return {name,color}
}

@Controller('api/v1/workspaces/:workspaceId/agent-plugin-sessions')
export class AgentPluginSessionsController {
  @Get('tags')
  @Header('Cache-Control','no-store')
  async tags(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string) {
    await requireWorkspaceAccess(req,workspace)
    return listTags(workspace)
  }

  @Post('tags')
  async createTag(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    await requireWorkspaceAccess(req,workspace,true)
    const {name,color}=readTag(body)
    const {rows:[tag]}=await pool.query<AgentTag>(`INSERT INTO vacp_agent_tags(workspace_id,id,name,color)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id,name,color`,[workspace,randomUUID(),name,color])
    if (!tag) throw new BadRequestException('此工作空间已有同名标签')
    return tag
  }

  @Put('tags/:tag')
  async updateTag(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Param('tag') id:string,@Body() body:unknown) {
    await requireWorkspaceAccess(req,workspace,true)
    if(!uuid.test(id)) throw new NotFoundException()
    const {name,color}=readTag(body)
    try {
      const {rows:[tag]}=await pool.query<AgentTag>(`UPDATE vacp_agent_tags SET name=$3,color=$4
        WHERE workspace_id=$1 AND id=$2 RETURNING id,name,color`,[workspace,id,name,color])
      if (!tag) throw new NotFoundException()
      return tag
    } catch(error) {
      if ((error as {code?:string}).code==='23505') throw new BadRequestException('此工作空间已有同名标签')
      throw error
    }
  }

  @Delete('tags/:tag')
  @HttpCode(204)
  async deleteTag(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Param('tag') id:string) {
    await requireWorkspaceAccess(req,workspace,true)
    if(!uuid.test(id)) throw new NotFoundException()
    const result=await pool.query('DELETE FROM vacp_agent_tags WHERE workspace_id=$1 AND id=$2',[workspace,id])
    if (!result.rowCount) throw new NotFoundException()
  }
  @Get()
  @Header('Cache-Control','no-store')
  async list(@Req() req:WorkspaceRequest & {headers:{'x-vacp-console-instance'?:string}},@Param('workspaceId') workspace:string,@Query('inventory') inventory?:string) {
    const user = await requireWorkspaceAccess(req,workspace)
    // The profile hint is only for display. The console login comes from the authenticated session.
    const session=inventory==='members' && !isMobileRequest(req) ? browserSessionHash(req) : null
    const instance=req.headers['x-vacp-console-instance']
    const profile=typeof instance==='string' && uuid.test(instance) ? instance.toLowerCase() : undefined
    const {rows} = await pool.query(`
      WITH viewer AS (
        SELECT CASE WHEN $3 OR vacp_can_manage_workspace($1,$2) THEN 'admin' ELSE (
          SELECT role FROM vacp_members WHERE workspace_id=$1 AND user_id=$2
        ) END AS role,
        (SELECT console_account FROM vacp_sessions WHERE token=$5 AND user_id=$2 AND expires_at>now()) AS console_account
      ), devices AS (
        SELECT a.id,a.user_id,u.email,u.nickname,a.plugin,a.device,a.plugin_version,a.created_at,
          GREATEST(a.last_seen,latest.last_seen) AS last_seen,a.expires_at,true AS account,latest.last_seen IS NOT NULL AS used,
          CASE WHEN blocked.account_id IS NOT NULL OR latest.revoked_at IS NOT NULL THEN 'revoked'
            WHEN a.expires_at<=now() THEN 'expired' ELSE 'active' END AS status
        FROM vacp_plugin_accounts a
        LEFT JOIN vacp_members m ON m.user_id=a.user_id AND m.workspace_id=$1
        JOIN vacp_users u ON u.id=a.user_id
        LEFT JOIN vacp_plugin_workspace_revocations blocked ON blocked.workspace_id=$1 AND blocked.account_id=a.id
        LEFT JOIN LATERAL (
          SELECT s.last_seen,s.revoked_at FROM vacp_plugin_sessions s
          WHERE s.account_id=a.id AND s.workspace_id=$1
          ORDER BY s.created_at DESC,s.id DESC LIMIT 1
        ) latest ON true
        WHERE a.closed_at IS NULL AND (m.role<>'viewer' OR ($3 AND $4 AND a.plugin='dsh'))
        UNION ALL
        SELECT s.id,s.user_id,u.email,u.nickname,s.plugin,s.device,s.plugin_version,s.created_at,s.last_seen,s.expires_at,false,true,
          CASE WHEN s.revoked_at IS NOT NULL OR m.user_id IS NULL THEN 'revoked'
            WHEN s.expires_at<=now() THEN 'expired' ELSE 'active' END
        FROM vacp_plugin_sessions s
        JOIN vacp_users u ON u.id=s.user_id
        LEFT JOIN vacp_members m ON m.workspace_id=s.workspace_id AND m.user_id=s.user_id
        WHERE s.workspace_id=$1 AND s.account_id IS NULL AND s.hidden_at IS NULL
      )
      SELECT id,user_id AS "userId",email,nickname,plugin,device,plugin_version AS "pluginVersion",
        COALESCE(d.account AND d.plugin='dsh' AND d.user_id=$2 AND d.id=viewer.console_account,false) AS "currentLogin",
        created_at AS "createdAt",d.last_seen AS "lastSeen",expires_at AS "expiresAt",status,
        (user_id=$2 OR $3 OR (viewer.role='admin' AND (used OR EXISTS(
          SELECT 1 FROM vacp_agent_workspace_devices w
          WHERE w.workspace_id=$1 AND w.account_id=d.id AND w.instance_id=d.id AND w.closed_at IS NULL)))) AS "canManage",
        CASE WHEN NOT account THEN 'workspace' WHEN user_id=$2 OR $3 THEN 'all' ELSE 'workspace' END AS "closeScope",
        viewer.role IN ('admin','owner','maintainer') AS "canConfigureChat",
        COALESCE(instance_data.items,'[]'::jsonb) AS instances
      FROM devices d CROSS JOIN viewer LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('id',i.id,'hostName',i.host_name,'serviceAlias',i.service_alias,'pluginVersion',i.plugin_version,'lastSeen',i.last_seen,
          'joinedAt',COALESCE(i.created_at,d.created_at),
          'canManage',d.user_id=$2 OR $3 OR (viewer.role='admin' AND (w.account_id IS NOT NULL OR (d.plugin<>'dsh' AND d.used))),
          'inventoryOnly',d.plugin='dsh' AND d.user_id<>$2 AND w.account_id IS NULL,
          'tags',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',t.id,'name',t.name,'color',t.color) ORDER BY lower(t.name),t.id)
            FROM vacp_agent_instance_tags it JOIN vacp_agent_tags t ON t.workspace_id=it.workspace_id AND t.id=it.tag_id
            WHERE it.workspace_id=$1 AND it.user_id=d.user_id AND it.instance_id=i.id),'[]'::jsonb))
          ORDER BY i.id) AS items
        FROM vacp_plugin_account_instances i
        LEFT JOIN vacp_agent_workspace_devices w ON w.workspace_id=$1 AND w.account_id=d.id AND w.instance_id=i.id
        WHERE i.account_id=d.id AND i.closed_at IS NULL AND (w.closed_at IS NULL OR ($3 AND $4 AND d.plugin='dsh'))
          AND (d.user_id=$2 OR w.account_id IS NOT NULL OR (d.plugin<>'dsh' AND d.used)
            OR ($4 AND viewer.role='admin' AND d.plugin='dsh'))
      ) instance_data ON true
      WHERE (instance_data.items IS NOT NULL OR (NOT EXISTS(
          SELECT 1 FROM vacp_plugin_account_instances i WHERE i.account_id=d.id)
          AND (d.user_id=$2 OR d.used OR ($4 AND viewer.role='admin' AND d.plugin='dsh') OR EXISTS(SELECT 1 FROM vacp_agent_workspace_devices w
            WHERE w.workspace_id=$1 AND w.account_id=d.id AND w.instance_id=d.id))))
        AND (($3 AND $4 AND account AND plugin='dsh') OR NOT EXISTS(
          SELECT 1 FROM vacp_agent_workspace_devices w WHERE w.workspace_id=$1
          AND w.account_id=d.id AND w.instance_id=d.id AND w.closed_at IS NOT NULL))
      ORDER BY lower(email),d.created_at DESC,d.id
    `,[workspace,user.id,user.platformRole==='super_admin',inventory==='members',session])
    for(const row of rows) {
      const canConfigureChat=row.canConfigureChat
      delete row.canConfigureChat
      const plugin=chatPlugin(row.plugin)
      if (!plugin) continue
      if(chatProvider(plugin).ownerOnly) {
        // Personal connectors expose their presence only to the owner.
        if (row.userId===user.id) for (const i of row.instances) {
          i.online=row.status==='active' && (agentOnline(workspace,row.id,i.id) || agentOnline('default',row.id,i.id))
        }
        continue
      }
      row.online=row.status==='active' && agentOnline(workspace,row.id)
      row.canEditChat=canConfigureChat && row.online && agentChatEditable(workspace,row.id)
      for(const i of row.instances) {
        if(row.currentLogin && i.id===profile) i.currentInstance=true
        i.online=row.status==='active' && agentOnline(workspace,row.id,i.id)
        i.canEditChat=canConfigureChat && i.online && agentChatEditable(workspace,row.id,i.id)
      }
    }
    return rows
  }

  @Delete(':id/instances/:instance')
  @HttpCode(204)
  async closeDevice(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Param('id') id:string,@Param('instance') instance:string) {
    const user=await requireWorkspaceAccess(req,workspace)
    if(!uuid.test(id) || !uuid.test(instance)) throw new NotFoundException()
    id=id.toLowerCase()
    instance=instance.toLowerCase()
    workspace=workspace.toLowerCase()
    const result=await inTransaction(async db=>{
      const {rows:[account]}=await db.query(`SELECT a.user_id, vacp_can_manage_workspace($2,$3) AS manager
        FROM vacp_plugin_accounts a
        WHERE a.id=$1 AND (($4 AND a.plugin='dsh') OR EXISTS(
          SELECT 1 FROM vacp_members m WHERE m.user_id=a.user_id AND m.workspace_id=$2 AND m.role<>'viewer'
        )) FOR UPDATE OF a`,[id,workspace,user.id,user.platformRole==='super_admin'])
      if(!account) {
        if(instance!==id) throw new NotFoundException()
        const updated=await db.query(`UPDATE vacp_plugin_sessions SET hidden_at=now(),revoked_at=COALESCE(revoked_at,now())
          WHERE id=$1 AND account_id IS NULL AND workspace_id=$2 AND (user_id=$3 OR vacp_can_manage_workspace($2,$3))`,[id,workspace,user.id])
        if(!updated.rowCount) throw new NotFoundException()
        return {workspace,instance}
      }
      const global=account.user_id===user.id || user.platformRole==='super_admin'
      if(!global && !account.manager) throw new ForbiddenException('仅设备所有者或管理员可以关闭 Agent')
      if(instance===id) {
        if((await db.query('SELECT 1 FROM vacp_plugin_account_instances WHERE account_id=$1 LIMIT 1',[id])).rowCount)
          throw new NotFoundException('请选择具体设备实例')
      } else if(!(await db.query('SELECT 1 FROM vacp_plugin_account_instances WHERE account_id=$1 AND id=$2',[id,instance])).rowCount)
        throw new NotFoundException()
      let allInstances=instance===id
      if(!global) {
        const joined=await db.query(`SELECT 1 FROM vacp_agent_workspace_devices WHERE workspace_id=$1 AND account_id=$2 AND instance_id=$3
          UNION ALL SELECT 1 FROM vacp_plugin_sessions WHERE workspace_id=$1 AND account_id=$2 AND ($2=$3 OR plugin<>'dsh')`,[workspace,id,instance])
        if(!joined.rowCount) throw new NotFoundException()
        await db.query(`INSERT INTO vacp_agent_workspace_devices(workspace_id,account_id,instance_id,closed_at)
          VALUES($1,$2,$3,now()) ON CONFLICT(workspace_id,account_id,instance_id) DO UPDATE SET closed_at=now()`,[workspace,id,instance])
        if(instance===id) {
          await db.query('INSERT INTO vacp_plugin_workspace_revocations(account_id,workspace_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[id,workspace])
          await db.query('UPDATE vacp_plugin_sessions SET revoked_at=now() WHERE account_id=$1 AND workspace_id=$2 AND revoked_at IS NULL',[id,workspace])
        }
      } else {
        await db.query('UPDATE vacp_plugin_account_instances SET closed_at=COALESCE(closed_at,now()) WHERE account_id=$1 AND id=$2',[id,instance])
        const last=await db.query(`UPDATE vacp_plugin_accounts SET closed_at=now(),expires_at=LEAST(expires_at,now())
          WHERE id=$1 AND NOT EXISTS(SELECT 1 FROM vacp_plugin_account_instances WHERE account_id=$1 AND closed_at IS NULL)`,[id])
        if(last.rowCount) {
          allInstances=true
          await db.query('UPDATE vacp_plugin_sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL',[id])
        }
      }
      const scope=global?undefined:workspace
      const {rows:nodes}=await db.query(`UPDATE vacp_mock_nodes SET last_seen=NULL,dsh_team_shared=false
        WHERE dsh_account_id=$1 AND dsh_instance_id=$2 AND ($3::uuid IS NULL OR workspace_id=$3) RETURNING id`,[id,instance,scope??null])
      await db.query(`UPDATE vacp_mock_tasks SET status='succeeded',runtime_error='Agent 记录已关闭',live_text=NULL
        WHERE node_id=ANY($1::uuid[]) AND status='queued'`,[nodes.map(n=>n.id)])
      return {workspace:scope,instance:allInstances?undefined:instance}
    })
    closeConnections(id,result.workspace,result.instance)
  }

  @Post('pairings')
  @Header('Cache-Control','no-store')
  async pair(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    const user = await requireWorkspaceAccess(req,workspace)
    const plugin = field(body,'plugin',3,8)
    if (plugin!=='dsh' && plugin!=='opencode') throw new BadRequestException('未知插件')
    const code = token('vacp_pair_')
    const {rows:[entry]} = await pool.query(`
      INSERT INTO vacp_plugin_pairings(code_hash,workspace_id,user_id,plugin,expires_at)
      SELECT $1,$2,$3,$4,now()+interval '5 minutes'
      FROM vacp_members WHERE workspace_id=$2 AND user_id=$3 AND role<>'viewer' FOR SHARE
      RETURNING expires_at AS "expiresAt"
    `,[digest(code),workspace,user.id,plugin])
    if (!entry) throw new ForbiddenException('只读角色无法连接插件')
    return { code,expiresAt:entry.expiresAt }
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Param('id') id:string) {
    const user = await requireWorkspaceAccess(req,workspace)
    if (!uuid.test(id)) throw new NotFoundException()
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      const {rows:[account]} = await db.query(`
        SELECT a.id FROM vacp_plugin_accounts a
        JOIN vacp_members owner ON owner.user_id=a.user_id AND owner.workspace_id=$2 AND owner.role<>'viewer'
        WHERE (a.id=$1 OR EXISTS (
          SELECT 1 FROM vacp_plugin_sessions s WHERE s.id=$1 AND s.workspace_id=$2 AND s.account_id=a.id
        )) AND (a.user_id=$3 OR vacp_can_manage_workspace($2,$3))
        FOR UPDATE OF a
      `,[id,workspace,user.id])
      if (account) await db.query(`
        INSERT INTO vacp_plugin_workspace_revocations(account_id,workspace_id) VALUES($1,$2) ON CONFLICT DO NOTHING
      `,[account.id,workspace])
      const updated = await db.query(`
        UPDATE vacp_plugin_sessions s SET revoked_at=COALESCE(s.revoked_at,now())
        WHERE s.workspace_id=$2 AND (vacp_can_manage_workspace($2,$3) OR (
          s.user_id=$3 AND EXISTS (SELECT 1 FROM vacp_members WHERE workspace_id=$2 AND user_id=$3)
        ))
          AND (s.account_id=$4 OR (s.id=$1 AND s.account_id IS NULL))
      `,[id,workspace,user.id,account?.id ?? null])
      if (!account && !updated.rowCount) throw new NotFoundException()
      await db.query('COMMIT')
      if(account) closeConnections(account.id,workspace)
    } catch(error) {
      await db.query('ROLLBACK')
      throw error
    } finally { db.release() }
  }
}

export type PluginRequest = { headers:{ authorization?:string; 'x-vacp-session-purpose'?:string } }
export type PluginSession = { id:string; workspaceId:string; userId:string; plugin:'dsh'|'opencode'; expiresAt:Date; accountId:string|null;
  purpose:'default'|'resources' }

export async function requirePluginSession(req: PluginRequest): Promise<PluginSession> {
  const value = /^Bearer (vacp_plugin_[\w-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
  if (!value) throw new UnauthorizedException()
  const {rows:[session]} = await pool.query<PluginSession>(`
    UPDATE vacp_plugin_sessions s SET last_seen=now() FROM vacp_members m
    WHERE s.token_hash=$1 AND s.expires_at>now() AND s.revoked_at IS NULL AND s.plugin<>'va-harness'
      AND m.workspace_id=s.workspace_id AND m.user_id=s.user_id AND m.role<>'viewer'
    RETURNING s.id,s.workspace_id AS "workspaceId",s.user_id AS "userId",s.plugin,s.expires_at AS "expiresAt",s.account_id AS "accountId",s.purpose
  `,[digest(value)])
  if (!session) throw new UnauthorizedException()
  return session
}

export function accountHash(req: PluginRequest) {
  const value=/^Bearer (vacp_account_[\w-]{43})$/.exec(req.headers.authorization ?? '')?.[1]
  if (!value) throw new UnauthorizedException()
  return digest(value)
}

// VAH uses its own grant for models, logout and the owner-only chat connector.
// The general accountHash() above never accepts this prefix.
export function harnessAccountHash(token: string) {
  if (!/^vacp_va_account_[\w-]{43}$/.test(token)) throw new UnauthorizedException()
  return digest(token)
}
function modelAccountHash(req: PluginRequest) {
  const value=/^Bearer (vacp_va_account_[\w-]{43})$/.exec(req.headers.authorization ?? '')
  return value ? digest(value[1]) : accountHash(req)
}

export function readInstance(body: unknown) {
  const id = field(body,'instanceId',36,36)
  const hostName = field(body,'hostName',1,160)
  const pluginVersion = field(body,'version',1,40)
  if (!uuid.test(id) || /[\u0000-\u001f\u007f]/u.test(hostName + pluginVersion)) {
    throw new BadRequestException('客户端实例信息无效')
  }
  const alias = body && typeof body === 'object' && 'serviceAlias' in body ? body.serviceAlias : undefined
  if (alias !== undefined && (typeof alias !== 'string' || alias.trim().length > 48 || /[\u0000-\u001f\u007f]/u.test(alias))) {
    throw new BadRequestException('服务商别名须为 48 个字符以内的单行文字')
  }
  return {id:id.toLowerCase(),hostName,pluginVersion,serviceAlias:alias?.trim()}
}

export async function rememberInstance(accountId: string, instance: ReturnType<typeof readInstance>) {
  const args=[accountId,instance.id,instance.hostName,instance.pluginVersion,instance.serviceAlias ?? null]
  const update=`UPDATE vacp_plugin_account_instances i SET host_name=$3,plugin_version=$4,last_seen=now(),
    service_alias=CASE WHEN $5::text IS NULL THEN i.service_alias ELSE NULLIF($5,'') END
    FROM vacp_plugin_accounts a WHERE a.id=$1 AND a.expires_at>now() AND i.account_id=a.id AND i.id=$2 AND i.closed_at IS NULL`
  if ((await pool.query(update,args)).rowCount) return
  await inTransaction(async db=>{
    const {rows:[account]}=await db.query('SELECT user_id,plugin FROM vacp_plugin_accounts WHERE id=$1 AND expires_at>now() FOR SHARE',[accountId])
    if (!account) throw new UnauthorizedException()
    await lockClientSlots(db,account.user_id,account.plugin)
    if ((await db.query(update,args)).rowCount) return
    if ((await db.query('SELECT 1 FROM vacp_plugin_account_instances WHERE account_id=$1 AND id=$2 AND closed_at IS NOT NULL',[accountId,instance.id])).rowCount)
      throw new UnauthorizedException('此 Agent 实例已关闭，请重新登录')
    // The login reserves the first instance. A cloned installation uses an additional slot.
    if (account.plugin==='dsh' && (await db.query('SELECT 1 FROM vacp_plugin_account_instances WHERE account_id=$1 AND closed_at IS NULL LIMIT 1',[accountId])).rowCount)
      await requireClientSlot(db,account.user_id,'dsh')
    await db.query("INSERT INTO vacp_plugin_account_instances(account_id,id,host_name,plugin_version,service_alias) VALUES($1,$2,$3,$4,NULLIF($5,''))",args)
  })
}

@Controller('api/v1/agent-plugin-auth/account')
export class AgentPluginAccountController {
  private async instanceTags(req:PluginRequest,workspace:string,instance:string,body?:{tagIds?:unknown}) {
    if (!uuid.test(workspace) || !uuid.test(instance)) throw new NotFoundException()
    const hash=accountHash(req)
    const input=body?.tagIds
    if (body && (!Array.isArray(input) || input.length>12 || input.some(id=>typeof id!=='string'||!uuid.test(id)))) {
      throw new BadRequestException('请选择有效的标签，每个实例最多 12 个')
    }
    const selected=Array.isArray(input) ? [...new Set(input.map(id=>id.toLowerCase()))] : undefined
    return inTransaction(async db=>{
      const {rows:[account]}=await db.query<{userId:string}>(`SELECT a.user_id AS "userId" FROM vacp_plugin_accounts a
        JOIN vacp_plugin_account_instances i ON i.account_id=a.id AND i.id=$3 AND i.closed_at IS NULL
        JOIN vacp_members m ON m.user_id=a.user_id AND m.workspace_id=$2 AND m.role<>'viewer'
        WHERE a.token_hash=$1 AND a.plugin='dsh' AND a.closed_at IS NULL AND a.expires_at>now()
          AND NOT EXISTS(SELECT 1 FROM vacp_plugin_workspace_revocations v WHERE v.account_id=a.id AND v.workspace_id=$2)
          AND NOT EXISTS(SELECT 1 FROM vacp_agent_workspace_devices w WHERE w.workspace_id=$2 AND w.account_id=a.id
            AND w.instance_id=i.id AND w.closed_at IS NOT NULL)
        ${selected?'FOR UPDATE OF i':''}`,[hash,workspace,instance])
      if (!account) throw new ForbiddenException('此实例无法设置当前工作空间的标签')
      const scope=[workspace.toLowerCase(),account.userId,instance.toLowerCase()]
      if (selected) await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['vacp-agent-tags:'+scope.join('/')])
      const {rows:tags}=await db.query<AgentTag & {selected:boolean}>(`SELECT t.id,t.name,t.color,
        EXISTS(SELECT 1 FROM vacp_agent_instance_tags it WHERE it.workspace_id=t.workspace_id AND it.tag_id=t.id
          AND it.user_id=$2 AND it.instance_id=$3) AS selected
        FROM vacp_agent_tags t WHERE t.workspace_id=$1 ORDER BY lower(t.name),t.id ${selected?'FOR KEY SHARE OF t':''}`,
      scope)
      if (selected) {
        if (selected.some(id=>!tags.some(tag=>tag.id===id))) throw new BadRequestException('标签已变更，请刷新后重试')
        await db.query('DELETE FROM vacp_agent_instance_tags WHERE workspace_id=$1 AND user_id=$2 AND instance_id=$3',scope)
        await db.query(`INSERT INTO vacp_agent_instance_tags(workspace_id,user_id,instance_id,tag_id)
          SELECT $1,$2,$3,tag FROM unnest($4::uuid[]) AS chosen(tag)`,[...scope,selected])
      }
      return {tags:tags.map(({selected:_,...tag})=>tag),tagIds:selected??tags.filter(tag=>tag.selected).map(tag=>tag.id)}
    })
  }

  @Get('workspaces/:id/instances/:instance/tags')
  @Header('Cache-Control','no-store')
  getTags(@Req() req:PluginRequest,@Param('id') workspace:string,@Param('instance') instance:string) {
    return this.instanceTags(req,workspace,instance)
  }

  @Put('workspaces/:id/instances/:instance/tags')
  setTags(@Req() req:PluginRequest,@Param('id') workspace:string,@Param('instance') instance:string,@Body() body:{tagIds?:unknown}) {
    return this.instanceTags(req,workspace,instance,body??{})
  }

  @Put('instance')
  @HttpCode(204)
  async reportInstance(@Req() req:PluginRequest,@Body() body:unknown) {
    const instance = readInstance(body)
    const {rows:[account]} = await pool.query<{id:string}>(`
      UPDATE vacp_plugin_accounts SET last_seen=now() WHERE token_hash=$1 AND expires_at>now() RETURNING id
    `,[accountHash(req)])
    if (!account) throw new UnauthorizedException()
    await rememberInstance(account.id,instance)
  }

  @Post('login')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async login(@Body() body:unknown) {
    const plugin=field(body,'plugin',3,10)
    if (plugin!=='dsh' && plugin!=='opencode' && plugin!=='va-harness') throw new BadRequestException('未知插件')
    const device=field(body,'device',1,80)
    const version=field(body,'version',1,40)
    return withClientLogin(plugin,body,async (db,user)=>{
      const accountToken=token(plugin==='va-harness'?'vacp_va_account_':'vacp_account_')
      const consoleGrant=plugin==='dsh' && (body as {console?:boolean}).console===true ? token('') : undefined
      const {rows:[account]}=await db.query(`
        INSERT INTO vacp_plugin_accounts(id,user_id,plugin,device,plugin_version,token_hash,console_hash)
        VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING expires_at AS "expiresAt"
      `,[randomUUID(),user.id,plugin,device,version,digest(accountToken),consoleGrant?digest(consoleGrant):null])
      return {user:{id:user.id,email:user.email},accountToken,expiresAt:account.expiresAt,...(consoleGrant && {consoleGrant})}
    })
  }

  @Post('console')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async consoleSession(@Req() req:PluginRequest,@Body() body:unknown) {
    const grant=field(body,'grant',43,43)
    const session=token('')
    return inTransaction(async db=>{
      const {rows:[active]}=await db.query(`
        SELECT id,user_id,expires_at FROM vacp_plugin_accounts
        WHERE token_hash=$1 AND console_hash=$2 AND plugin='dsh' AND expires_at>now() FOR UPDATE
      `,[accountHash(req),digest(grant)])
      if (!active) throw new UnauthorizedException()
      await db.query('DELETE FROM vacp_sessions WHERE console_account=$1',[active.id])
      const {rows:[entry]}=await db.query(`
        INSERT INTO vacp_sessions(token,user_id,expires_at,console_account)
        VALUES($1,$2,LEAST($3::timestamptz,now()+interval '8 hours'),$4)
        RETURNING expires_at AS "expiresAt"
      `,[digest(session),active.user_id,active.expires_at,active.id])
      return {session,expiresAt:entry.expiresAt,origin:process.env.WEB_ORIGIN??publicOrigin()??'http://127.0.0.1:5176'}
    })
  }

  @Get('workspaces')
  @Header('Cache-Control','no-store')
  @Header('X-VACP-Agent-Connector','1')
  async workspaces(@Req() req:PluginRequest) {
    const {rows:[account]}=await pool.query(`
      UPDATE vacp_plugin_accounts SET last_seen=now() WHERE token_hash=$1 AND expires_at>now()
      RETURNING id,user_id,plugin
    `,[modelAccountHash(req)])
    if (!account) throw new UnauthorizedException()
    const {rows}=await pool.query(`
      SELECT w.id,w.name,m.role,
        (SELECT r.alias FROM vacp_gateway_routes r WHERE r.workspace_id=w.id AND r.enabled AND r.is_default LIMIT 1) AS "defaultModel",
        COALESCE((SELECT jsonb_agg(to_jsonb(room) ORDER BY room.name,room.id,room."instanceId") FROM (
          SELECT r.id,r.name,n.dsh_instance_id AS "instanceId",
            CASE WHEN count(*)=1 AND bool_and(a.binding='fixed') THEN min(a.member_id::text) END AS "soleFixedMember"
          FROM vacp_mock_nodes n JOIN vacp_team_roster_v2 a ON a.node_id=n.id
          JOIN vacp_chat_rooms r ON r.id=a.room_id AND r.workspace_id=n.workspace_id
          WHERE n.workspace_id=w.id AND n.dsh_account_id=$2 AND r.kind='group'
          GROUP BY r.id,r.name,n.dsh_instance_id
        ) room),'[]'::jsonb) AS "teamRooms",
        ARRAY(SELECT r.alias FROM vacp_gateway_routes r WHERE r.workspace_id=w.id AND r.enabled ORDER BY r.alias) AS models,
        COALESCE((SELECT jsonb_object_agg(r.alias,jsonb_build_object(
          'contextWindow',r.context_window,'maxOutputTokens',r.max_output_tokens,
          'compactionHeadroomTokens',r.compaction_headroom_tokens,'reasoningEfforts',r.reasoning_efforts,
          'supportsImage',r.supports_image))
          FROM vacp_gateway_routes r WHERE r.workspace_id=w.id AND r.enabled), '{}'::jsonb) AS "modelLimits"
      FROM vacp_members m JOIN vacp_workspaces w ON w.id=m.workspace_id
      WHERE m.user_id=$1 AND m.role<>'viewer' AND NOT EXISTS (
        SELECT 1 FROM vacp_plugin_workspace_revocations WHERE account_id=$2 AND workspace_id=w.id
      ) ORDER BY w.name,w.id
    `,[account.user_id,account.id])
    if (account.plugin==='va-harness') {
      return rows.map(({id,name,models,modelLimits,defaultModel})=>({id,name,models,modelLimits,defaultModel}))
    }
    return rows.map(({defaultModel:_,...space})=>space)
  }

  @Get('workspaces/:id/resources')
  @Header('Cache-Control','no-store')
  async resources(@Req() req:PluginRequest,@Param('id') workspace:string) {
    const hash=accountHash(req)
    if (!uuid.test(workspace)) throw new NotFoundException()
    const {rows:[result]}=await pool.query(`
      WITH account AS (
        UPDATE vacp_plugin_accounts SET last_seen=now() WHERE token_hash=$1 AND expires_at>now()
        RETURNING id,user_id
      ), eligible AS (
        SELECT m.workspace_id FROM account a JOIN vacp_members m ON m.user_id=a.user_id
        WHERE m.workspace_id=$2 AND m.role<>'viewer' AND NOT EXISTS (
          SELECT 1 FROM vacp_plugin_workspace_revocations WHERE account_id=a.id AND workspace_id=m.workspace_id
        )
      ), skills AS (
        SELECT r.id,r.name,r.version,r.description,r.origin->>'kind' AS source,
          (i.release_id IS NOT NULL) AS installed,r.published_at
        FROM eligible e CROSS JOIN vacp_skill_releases r
        LEFT JOIN vacp_skill_installs i ON i.workspace_id=e.workspace_id AND i.release_id=r.id
        WHERE r.review_status='approved'
      ), drafts AS (
        SELECT s.id,s.name,s.description,s.origin->>'kind' AS source,
          CASE WHEN latest.status='approved' THEN NULL ELSE latest.version END AS version,
          CASE WHEN latest.status='approved' THEN 'draft' ELSE COALESCE(latest.status,'draft') END AS status,
          CASE WHEN latest.status<>'approved' THEN latest.scan_status END AS "scanStatus"
        FROM eligible e JOIN vacp_skills s ON s.workspace_id=e.workspace_id
        LEFT JOIN LATERAL (
          SELECT r.version,r.review_status AS status,r.digest,j.status AS scan_status FROM vacp_skill_releases r
          LEFT JOIN vacp_skill_scan_jobs j ON j.release_id=r.id
          WHERE r.skill_id=s.id ORDER BY r.published_at DESC,r.id DESC LIMIT 1
        ) latest ON true
        WHERE latest.status IS DISTINCT FROM 'approved' OR latest.digest IS DISTINCT FROM
          encode(sha256(convert_to(s.content,'UTF8')),'hex')
      ), mcps AS (
        SELECT m.id,m.name,m.auth FROM eligible e
        JOIN vacp_mcp_servers m ON m.workspace_id=e.workspace_id AND m.enabled
      )
      SELECT EXISTS(SELECT 1 FROM account) AS valid, EXISTS(SELECT 1 FROM eligible) AS allowed,
        COALESCE((SELECT jsonb_agg(to_jsonb(s)-'published_at' ORDER BY s.name,s.published_at DESC,s.id) FROM skills s),'[]') AS skills,
        COALESCE((SELECT jsonb_agg(d ORDER BY d.name,d.id) FROM drafts d),'[]') AS "skillDrafts",
        COALESCE((SELECT jsonb_agg(to_jsonb(m) ORDER BY m.name,m.id) FROM mcps m),'[]') AS mcps
    `,[hash,workspace])
    if (!result.valid) throw new UnauthorizedException()
    if (!result.allowed) throw new NotFoundException('工作空间不可用')
    return {official:[plannerRelease],skills:result.skills,skillDrafts:result.skillDrafts,mcps:result.mcps}
  }

  @Post('workspaces/:id/session')
  @Header('Cache-Control','no-store')
  async connect(@Req() req:PluginRequest,@Param('id') workspace:string) {
    const hash=modelAccountHash(req)
    const wantsResources=req.headers['x-vacp-session-purpose']==='resources'
    if (!uuid.test(workspace)) throw new NotFoundException()
    const accessToken=token('vacp_plugin_')
    const db=await pool.connect()
    try {
      await db.query('BEGIN')
      const {rows:[account]}=await db.query(`
        SELECT * FROM vacp_plugin_accounts WHERE token_hash=$1 AND expires_at>now() FOR UPDATE
      `,[hash])
      if (!account) throw new UnauthorizedException()
      const purpose=wantsResources && account.plugin==='dsh' ? 'resources' : 'default'
      const member=await db.query(`
        SELECT 1 FROM vacp_members WHERE workspace_id=$1 AND user_id=$2 AND role<>'viewer' FOR SHARE
      `,[workspace,account.user_id])
      if (!member.rowCount) throw new NotFoundException('工作空间不可用')
      const blocked=await db.query(`
        SELECT 1 FROM vacp_plugin_workspace_revocations WHERE account_id=$1 AND workspace_id=$2
      `,[account.id,workspace])
      if (blocked.rowCount) throw new ForbiddenException('该设备的工作空间访问已撤销，请重新登录')
      const {rows:[previous]}=await db.query(`
        SELECT id,revoked_at FROM vacp_plugin_sessions WHERE account_id=$1 AND workspace_id=$2 AND purpose=$3
        ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE
      `,[account.id,workspace,purpose])
      if (previous?.revoked_at) throw new ForbiddenException('该设备的工作空间访问已撤销，请重新登录')
      if (previous) await db.query('UPDATE vacp_plugin_sessions SET revoked_at=now() WHERE id=$1',[previous.id])
      const {rows:[session]}=await db.query(`
        INSERT INTO vacp_plugin_sessions(id,workspace_id,user_id,plugin,device,plugin_version,token_hash,account_id,expires_at,purpose)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        RETURNING id,workspace_id AS "workspaceId",plugin,expires_at AS "expiresAt"
      `,[randomUUID(),workspace,account.user_id,account.plugin,account.device,account.plugin_version,
        digest(accessToken),account.id,account.expires_at,purpose])
      await db.query('UPDATE vacp_plugin_accounts SET last_seen=now() WHERE id=$1',[account.id])
      await db.query('COMMIT')
      return {...session,accessToken}
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally { db.release() }
  }

  @Delete('session')
  @HttpCode(204)
  async logout(@Req() req:PluginRequest) {
    const { rows } = await pool.query('DELETE FROM vacp_plugin_accounts WHERE token_hash=$1 RETURNING id',[modelAccountHash(req)])
    for (const row of rows) closeConnections(row.id)
  }
}

@Controller('api/v1/agent-plugin-auth')
export class AgentPluginAuthController {
  @Post('redeem')
  @Header('Cache-Control','no-store')
  async redeem(@Body() body:unknown) {
    const code = field(body,'code',53,53)
    if (!codePattern.test(code)) throw new UnauthorizedException('连接码无效或已过期')
    const device = field(body,'device',1,80)
    const version = field(body,'version',1,40)
    const accessToken = token('vacp_plugin_')
    return inTransaction(async db=>{
      const {rows:[pair]}=await db.query('SELECT user_id,plugin FROM vacp_plugin_pairings WHERE code_hash=$1 AND expires_at>now() FOR UPDATE',[digest(code)])
      if (!pair) throw new UnauthorizedException('连接码无效或已过期')
      if (pair.plugin==='dsh') await requireClientSlot(db,pair.user_id,'dsh')
      const {rows:[session]} = await db.query(`
        WITH eligible AS (
          SELECT p.code_hash FROM vacp_plugin_pairings p JOIN vacp_members m
            ON m.workspace_id=p.workspace_id AND m.user_id=p.user_id
          WHERE p.code_hash=$1 AND p.expires_at>now() AND m.role<>'viewer' FOR SHARE OF m
        ), redeemed AS (
          DELETE FROM vacp_plugin_pairings p USING eligible
          WHERE p.code_hash=eligible.code_hash AND p.expires_at>now()
          RETURNING p.workspace_id,p.user_id,p.plugin
        )
        INSERT INTO vacp_plugin_sessions(id,workspace_id,user_id,plugin,device,plugin_version,token_hash)
        SELECT $2,workspace_id,user_id,plugin,$3,$4,$5 FROM redeemed
        RETURNING id,workspace_id AS "workspaceId",user_id AS "userId",plugin,expires_at AS "expiresAt"
      `,[digest(code),randomUUID(),device,version,digest(accessToken)])
      if (!session) throw new UnauthorizedException('连接码无效或已过期')
      return { ...session,accessToken }
    })
  }

  @Get('session')
  @Header('Cache-Control','no-store')
  async session(@Req() req:PluginRequest) {
    return requirePluginSession(req)
  }
}
