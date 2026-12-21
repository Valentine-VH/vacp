import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, NotFoundException, Param, Post, Put, Query, Req } from '@nestjs/common'
import { defaultQuotaMiB, defaultTTLHours } from './team-file-cache.js'
import { deleteChatRoom, teamChanged } from './team-updates.js'
import { revokeRoomAccess } from './team-stream-access.js'
import { pool, inTransaction } from './database.js'
import { actor, field, uuid } from './identity.js'
import { readFileRelaySettings, updateFileRelaySettings } from './file-relay-settings.js'
import { androidUpdateSettings, saveAndroidUpdateSettings } from './android-update-settings.js'
import { registrationDomains, saveRegistrationDomains } from './registration-domains.js'
import { consoleDirectory } from './console-directory.js'
import type { WorkspaceRequest } from './workspace-access.js'
import { activateCertificate, pairingStatus, previewCertificate } from './system-certificates.js'

async function admin(req: WorkspaceRequest) {
  const user = await actor(req)
  if (user.platformRole !== 'super_admin') throw new ForbiddenException('仅超管可访问系统管理')
  return user
}

@Controller('api/v1/system')
export class SystemController {
  @Get('teams')
  @Header('Cache-Control','private, no-store')
  async teams(@Req() req:WorkspaceRequest,@Query('page') rawPage?:string) {
    await admin(req)
    const page=Number(rawPage ?? 1)
    if (!Number.isSafeInteger(page) || page<1 || page>10000000) throw new BadRequestException('无效页码')
    const {rows:[result]}=await pool.query(`
      WITH page AS (
        SELECT r.id,r.name,w.name AS workspace,COALESCE(u.nickname,u.email,'超管') AS creator,r.updated_at AS "updatedAt",
          (SELECT count(*) FROM vacp_chat_people WHERE room_id=r.id)::int AS people,
          (SELECT count(*) FROM vacp_team_roster_v2 WHERE room_id=r.id)::int AS agents,
          (SELECT count(*) FROM vacp_mock_tasks t WHERE t.team_context IS NOT NULL AND t.team_context->>'roomId'=r.id::text
            AND ((t.status='queued' AND t.dispatch_until>now()) OR (t.status='running' AND t.lease_until>now())))::int AS "activeTasks"
        FROM vacp_chat_rooms r JOIN vacp_workspaces w ON w.id=r.workspace_id
        LEFT JOIN vacp_users u ON u.id=r.created_by WHERE r.kind='group'
        ORDER BY r.updated_at DESC,r.id LIMIT 20 OFFSET $1
      ) SELECT (SELECT count(*)::int FROM vacp_chat_rooms WHERE kind='group') AS total,
        COALESCE((SELECT json_agg(page ORDER BY "updatedAt" DESC,id) FROM page),'[]') AS items
    `,[(page-1)*20])
    return result
  }

  @Delete('teams/:id')
  async dissolveTeam(@Req() req:WorkspaceRequest,@Param('id') id:string) {
    const user=await admin(req)
    if (!uuid.test(id)) throw new NotFoundException()
    await inTransaction(async db=>{
      const {rowCount}=await db.query("SELECT 1 FROM vacp_users WHERE id=$1 AND platform_role='super_admin' FOR SHARE",[user.id])
      if (!rowCount) throw new ForbiddenException()
      const room=await db.query("SELECT id FROM vacp_chat_rooms WHERE id=$1 AND kind='group' FOR UPDATE",[id])
      if (!room.rowCount) throw new NotFoundException('Team 已解散或不存在')
      await deleteChatRoom(db,id)
    })
    revokeRoomAccess(id)
    teamChanged(id)
    return {id}
  }

  @Get('settings/registration-domains')
  @Header('Cache-Control','private, no-store')
  async registrationDomains(@Req() req:WorkspaceRequest) {
    await admin(req)
    return registrationDomains()
  }

  @Put('settings/registration-domains')
  async setRegistrationDomains(@Req() req:WorkspaceRequest,@Body() body:unknown) {
    const user = await admin(req)
    return saveRegistrationDomains(body,user.id)
  }

  @Get('settings/client-limits')
  async clientLimits(@Req() req:WorkspaceRequest) {
    await admin(req)
    const {rows:[settings]}=await pool.query('SELECT max_dsh_per_user AS "dsh",max_apps_per_user AS "apps" FROM vacp_team_room_settings WHERE singleton')
    return settings
  }

  @Put('settings/client-limits')
  async saveClientLimits(@Req() req:WorkspaceRequest,@Body() body:{dsh?:number;apps?:number}) {
    const user=await admin(req)
    if (![body?.dsh,body?.apps].every(v=>typeof v==='number' && Number.isInteger(v) && v>=0 && v<=1000))
      throw new BadRequestException('客户端上限须为 0 至 1000 的整数')
    const {rows:[settings]}=await pool.query(`UPDATE vacp_team_room_settings SET max_dsh_per_user=$1,max_apps_per_user=$2
      WHERE singleton AND EXISTS (SELECT 1 FROM vacp_users WHERE id=$3 AND platform_role='super_admin' FOR SHARE)
      RETURNING max_dsh_per_user AS dsh,max_apps_per_user AS apps`,[body.dsh,body.apps,user.id])
    if (!settings) throw new ForbiddenException()
    return settings
  }

  @Get('settings/team-rooms')
  @Header('Cache-Control','private, no-store')
  async teamRooms(@Req() req:WorkspaceRequest) {
    await admin(req)
    const {rows:[settings]}=await pool.query('SELECT max_groups_per_member AS "maxGroupsPerMember" FROM vacp_team_room_settings WHERE singleton')
    return settings
  }

  @Put('settings/team-rooms')
  async saveTeamRooms(@Req() req:WorkspaceRequest,@Body() body:{maxGroupsPerMember?:number}) {
    const user=await admin(req)
    const limit=body?.maxGroupsPerMember
    if (typeof limit!=='number' || !Number.isInteger(limit) || limit<0 || limit>1000)
      throw new BadRequestException('每人建群上限须为 0 至 1000 的整数')
    const {rows:[settings]}=await pool.query(`UPDATE vacp_team_room_settings SET max_groups_per_member=$1
      WHERE singleton AND EXISTS (SELECT 1 FROM vacp_users WHERE id=$2 AND platform_role='super_admin' FOR SHARE)
      RETURNING max_groups_per_member AS "maxGroupsPerMember"`,[limit,user.id])
    if (!settings) throw new ForbiddenException('仅超管可更改建群上限')
    return settings
  }

  @Get('settings/android-updates')
  @Header('Cache-Control','private, no-store')
  async androidUpdates(@Req() req:WorkspaceRequest) {
    await admin(req)
    return androidUpdateSettings()
  }

  @Put('settings/android-updates')
  async setAndroidUpdates(@Req() req:WorkspaceRequest,@Body() body:unknown) {
    const user = await admin(req)
    return saveAndroidUpdateSettings(body,user.id)
  }

  @Get('certificates')
  @Header('Cache-Control','private, no-store')
  async certificate(@Req() req:WorkspaceRequest) {
    await admin(req)
    return pairingStatus()
  }

  @Post('certificates/preview')
  @Header('Cache-Control','private, no-store')
  async preview(@Req() req:WorkspaceRequest,@Body() body:unknown) {
    const user=await admin(req)
    return previewCertificate(user.id,body)
  }

  @Put('certificates/active')
  @Header('Cache-Control','private, no-store')
  async activate(@Req() req:WorkspaceRequest,@Body() body:unknown) {
    const user=await admin(req)
    const db=await pool.connect()
    try {
      await db.query('BEGIN')
      await db.query('SELECT pg_advisory_xact_lock(643218)')
      const {rows:[current]}=await db.query('SELECT platform_role FROM vacp_users WHERE id=$1 FOR SHARE',[user.id])
      if (current?.platform_role!=='super_admin') throw new ForbiddenException('仅超管可更换证书')
      const status=await activateCertificate(user.id,body)
      await db.query('COMMIT')
      return status
    } catch (error) { await db.query('ROLLBACK'); throw error }
    finally { db.release() }
  }

  @Get('settings/file-cache')
  @Header('Cache-Control','private, no-store')
  async cacheUsage(@Req() req:WorkspaceRequest) {
    await admin(req)
    const {rows}=await pool.query(`
      SELECT w.id,w.name,COALESCE(p.quota_mib,$1) AS "quotaMiB",COALESCE(p.ttl_hours,$2) AS "ttlHours",
        COALESCE(c.used,0)::float8 AS "usedBytes",COALESCE(c.files,0)::int AS files
      FROM vacp_workspaces w LEFT JOIN vacp_workspace_cache_policy p ON p.workspace_id=w.id
      LEFT JOIN (SELECT workspace_id,sum(GREATEST(4096,octet_length(payload))) AS used,count(DISTINCT id) AS files
        FROM (SELECT workspace_id,payload,expires_at,file_id AS id FROM vacp_team_file_cache UNION ALL SELECT workspace_id,payload,expires_at,upload_id FROM vacp_upload_parts) cached WHERE expires_at>now() GROUP BY workspace_id) c ON c.workspace_id=w.id
      ORDER BY w.name,w.id`,[defaultQuotaMiB,defaultTTLHours])
    return rows
  }

  @Get('settings/dsh-download')
  @Header('Cache-Control','no-store')
  async downloadPolicy(@Req() req:WorkspaceRequest) {
    await admin(req)
    return (await pool.query('SELECT download_kib AS "maxKiB" FROM vacp_file_relay_settings WHERE singleton')).rows[0]
  }

  @Put('settings/dsh-download')
  async saveDownloadPolicy(@Req() req:WorkspaceRequest,@Body() body:{maxKiB?:number}) {
    await admin(req)
    const n=body?.maxKiB
    if(typeof n!=='number'||!Number.isInteger(n)||n<1||n>262144)throw new BadRequestException('下载上限应为 1–262144 KiB')
    await pool.query('UPDATE vacp_file_relay_settings SET download_kib=$1 WHERE singleton',[n])
    return {maxKiB:n}
  }

  @Put('settings/file-cache/:id')
  async setCachePolicy(@Req() req:WorkspaceRequest,@Param('id') id:string,@Body() body:{quotaMiB?:number;ttlHours?:number}) {
    await admin(req)
    if(!uuid.test(id))throw new NotFoundException()
    const {quotaMiB,ttlHours}=body??{}
    if(typeof quotaMiB!=='number'||!Number.isInteger(quotaMiB)||quotaMiB<1||quotaMiB>65536||
      typeof ttlHours!=='number'||!Number.isInteger(ttlHours)||ttlHours<1||ttlHours>8760)
      throw new BadRequestException('请输入有效的整数额度和有效期')
    const {rowCount}=await pool.query(`INSERT INTO vacp_workspace_cache_policy(workspace_id,quota_mib,ttl_hours)
      SELECT id,$2,$3 FROM vacp_workspaces WHERE id=$1
      ON CONFLICT(workspace_id) DO UPDATE SET quota_mib=excluded.quota_mib,ttl_hours=excluded.ttl_hours`,[id,quotaMiB,ttlHours])
    if(!rowCount)throw new NotFoundException('工作空间不存在')
    return {quotaMiB,ttlHours}
  }

  @Get('settings/file-relay')
  async fileRelay(@Req() req: WorkspaceRequest) {
    await admin(req)
    return readFileRelaySettings()
  }

  @Put('settings/file-relay')
  async saveFileRelay(@Req() req: WorkspaceRequest, @Body() body: unknown) {
    const user = await admin(req)
    return updateFileRelaySettings(body, user.id)
  }

  @Get('workspaces')
  async spaces(@Req() req: WorkspaceRequest) {
    await admin(req)
    const { rows } = await pool.query(`
      SELECT w.id,w.name,count(m.user_id)::int AS "memberCount",
        max(u.email) FILTER (WHERE m.role='owner') AS "ownerEmail",
        max(u.nickname) FILTER (WHERE m.role='owner') AS "ownerNickname"
      FROM vacp_workspaces w
      LEFT JOIN vacp_members m ON m.workspace_id=w.id
      LEFT JOIN vacp_users u ON u.id=m.user_id
      GROUP BY w.id,w.name ORDER BY w.name,w.id
    `)
    return rows
  }

  @Get('users')
  async users(@Req() req: WorkspaceRequest) {
    await admin(req)
    const { rows } = await pool.query(`
      SELECT u.id,u.email,u.nickname,u.platform_role AS "platformRole",count(m.workspace_id)::int AS "workspaceCount"
      FROM vacp_users u LEFT JOIN vacp_members m ON m.user_id=u.id
      GROUP BY u.id ORDER BY u.email
    `)
    return rows
  }

  @Put('users/:id/nickname')
  async setNickname(@Req() req: WorkspaceRequest, @Param('id') id:string, @Body() body:{nickname?:unknown}) {
    const user=await admin(req)
    if (!uuid.test(id)) throw new NotFoundException()
    if (typeof body?.nickname!=='string') throw new BadRequestException('请填写昵称，或留空以显示邮箱')
    const nickname=body.nickname.trim()
    if (Array.from(nickname).length>40 || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(nickname)) {
      throw new BadRequestException('昵称最多 40 个字符，须为单行文本')
    }
    const {rows:[updated]}=await pool.query(`UPDATE vacp_users SET nickname=$2 WHERE id=$1
      AND EXISTS (SELECT 1 FROM vacp_users WHERE id=$3 AND platform_role='super_admin' FOR SHARE)
      RETURNING id,nickname`,[id,nickname||null,user.id])
    if (!updated) throw new NotFoundException()
    return updated
  }

  @Put('users/:id/role')
  async assignRole(@Req() req: WorkspaceRequest, @Param('id') id: string, @Body() body: unknown) {
    const user = await admin(req)
    if (!uuid.test(id)) throw new NotFoundException()
    const role = field(body,'role',4,11)
    if (role !== 'user' && role !== 'admin' && role !== 'super_admin') throw new ConflictException('未知的平台角色')
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      await db.query('SELECT pg_advisory_xact_lock(643211)')
      const { rows:[current] } = await db.query('SELECT platform_role FROM vacp_users WHERE id=$1', [user.id])
      if (current?.platform_role !== 'super_admin') throw new ForbiddenException('超管权限已撤销')
      const { rows:[target] } = await db.query('SELECT platform_role FROM vacp_users WHERE id=$1', [id])
      if (!target) throw new NotFoundException()
      if (target.platform_role === 'super_admin' && role !== 'super_admin') {
        const { rows:[other] } = await db.query("SELECT id FROM vacp_users WHERE platform_role='super_admin' AND id<>$1 LIMIT 1", [id])
        if (!other) throw new ConflictException('必须保留至少一位超管')
      }
      await db.query('UPDATE vacp_users SET platform_role=$2 WHERE id=$1', [id,role])
      await db.query('COMMIT')
      return {id,platformRole:role}
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally { db.release() }
  }

  @Get('roles')
  async roles(@Req() req: WorkspaceRequest) {
    await admin(req)
    const {rows}=await pool.query(`SELECT 'platform' AS scope,platform_role AS role,count(*)::int AS count
      FROM vacp_users GROUP BY platform_role UNION ALL SELECT 'workspace',role,count(DISTINCT user_id)::int
      FROM vacp_members GROUP BY role`)
    return [
      ['platform','super_admin','超管','全局管理所有工作空间、系统设置、客户端额度与 Team 解散。'],
      ['platform','admin','管理员','最多创建三个工作空间，在所属空间按成员角色管理。'],
      ['platform','user','默认用户','使用受邀工作空间，具体操作由空间角色决定。'],
      ['workspace','owner','所有者','管理本空间、成员、模型、Chat、Team 和工具，可任命管理员及转移所有权。'],
      ['workspace','admin','管理员','维护本空间及其成员、模型、Chat、Team 和工具，可任命维护人员。'],
      ['workspace','maintainer','维护','配置已授权共享 Chat 的模型和设备允许调整的权限，维护参与的 Team，可添加已共享的 Agent，配置本空间 Skill、MCP 和默认工具。'],
      ['workspace','member','默认用户','使用授权 Chat、Team，可建群、编辑自己的群聊，仅可邀请自己的 DSH Agent。'],
      ['workspace','viewer','只读','查看授权的工作空间资源和已加入的 Team。'],
    ].map(([scope,role,name,description])=>({
      id:scope==='platform'?role:'workspace-'+role,scope:scope==='platform'?'平台':'工作空间',
      name,description,count:rows.find(row=>row.scope===scope && row.role===role)?.count ?? 0,
    }))
  }

  @Get('menus')
  async menus(@Req() req: WorkspaceRequest) {
    await admin(req)
    return consoleDirectory.map(({key, label, group, access}) => ({ id: key, name: label, group, access }))
  }

  @Get('status')
  async status(@Req() req: WorkspaceRequest) {
    await admin(req)
    const { rows:[counts] } = await pool.query(`SELECT
      (SELECT count(*)::int FROM vacp_users) AS users,
      (SELECT count(*)::int FROM vacp_workspaces) AS workspaces,
      (SELECT count(*)::int FROM vacp_users WHERE platform_role='super_admin') AS "superAdmins"
    `)
    return {database:'ready',...counts}
  }
}
