import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, NotFoundException, Param, Post, Put, Req } from '@nestjs/common'
import { defaultQuotaMiB, defaultTTLHours } from './team-file-cache.js'
import { pool } from './database.js'
import { actor, field, uuid } from './identity.js'
import { readFileRelaySettings, updateFileRelaySettings } from './file-relay-settings.js'
import { androidUpdateSettings, saveAndroidUpdateSettings } from './android-update-settings.js'
import type { WorkspaceRequest } from './workspace-access.js'
import { activateCertificate, pairingStatus, previewCertificate } from './system-certificates.js'

async function admin(req: WorkspaceRequest) {
  const user = await actor(req)
  if (user.platformRole !== 'super_admin') throw new ForbiddenException('仅超管可访问系统管理')
  return user
}

@Controller('api/v1/system')
export class SystemController {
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
      LEFT JOIN (SELECT workspace_id,sum(GREATEST(4096,octet_length(payload))) AS used,count(*) AS files
        FROM vacp_team_file_cache WHERE expires_at>now() GROUP BY workspace_id) c ON c.workspace_id=w.id
      ORDER BY w.name,w.id`,[defaultQuotaMiB,defaultTTLHours])
    return rows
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
        max(u.email) FILTER (WHERE m.role='owner') AS "ownerEmail"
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
      SELECT u.id,u.email,u.platform_role AS "platformRole",count(m.workspace_id)::int AS "workspaceCount"
      FROM vacp_users u LEFT JOIN vacp_members m ON m.user_id=u.id
      GROUP BY u.id ORDER BY u.email
    `)
    return rows
  }

  @Put('users/:id/role')
  async assignRole(@Req() req: WorkspaceRequest, @Param('id') id: string, @Body() body: unknown) {
    const user = await admin(req)
    if (!uuid.test(id)) throw new NotFoundException()
    const role = field(body,'role',4,11)
    if (role !== 'user' && role !== 'super_admin') throw new ConflictException('未知的平台角色')
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      await db.query('SELECT pg_advisory_xact_lock(643211)')
      const { rows:[current] } = await db.query('SELECT platform_role FROM vacp_users WHERE id=$1', [user.id])
      if (current?.platform_role !== 'super_admin') throw new ForbiddenException('超管权限已撤销')
      const { rows:[target] } = await db.query('SELECT platform_role FROM vacp_users WHERE id=$1', [id])
      if (!target) throw new NotFoundException()
      if (target.platform_role === 'super_admin' && role === 'user') {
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
    const { rows } = await pool.query('SELECT platform_role AS id,count(*)::int AS count FROM vacp_users GROUP BY platform_role')
    return [
      {id:'super_admin',name:'超管',description:'访问系统管理和分配平台角色',count:rows.find(row => row.id==='super_admin')?.count ?? 0},
      {id:'user',name:'默认用户',description:'使用获得授权的工作空间',count:rows.find(row => row.id==='user')?.count ?? 0},
    ]
  }

  @Get('menus')
  async menus(@Req() req: WorkspaceRequest) {
    await admin(req)
    return [
      {id:'workspace',name:'工作空间',group:'工作台',access:'工作空间成员'},
      {id:'chat',name:'Chat',group:'工作台',access:'非只读的工作空间成员'},
      {id:'agent-teams',name:'Team',group:'工作台',access:'会话参与者'},
      {id:'agent',name:'Agent',group:'工作台',access:'工作空间成员'},
      {id:'plugin-market',name:'插件',group:'工作台',access:'工作空间成员'},
      {id:'apps',name:'App',group:'工作台',access:'工作空间成员'},
      {id:'mcp',name:'MCP',group:'工具',access:'工作空间成员'},
      {id:'skills',name:'Skill',group:'工具',access:'工作空间成员'},
      {id:'models',name:'模型',group:'工作台',access:'工作空间 Owner / Admin'},
      ...['工作空间','用户','角色','菜单','系统','证书管理','文件缓存'].map((name,index) => ({
        id:['system-workspaces','system-users','system-roles','system-menus','system-status','system-certificates','system-file-cache'][index],
        name,group:'系统',access:'超管',
      })),
    ]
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
