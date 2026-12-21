import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Req, Res, BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common'
import { randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
type FastifyRequest = { headers: { cookie?: string } }
type FastifyReply = { request?: {headers: {origin?: string}}, header(name: string, value: string): unknown }
import { pool } from './database.js'
import { digest as hash } from './crypto.js'
import { isMobileRequest, mobileActor } from './mobile-access.js'
import { assertLoginAllowed, recordLoginFailure, recordLoginSuccess } from './login-throttle.js'
import { checkRegistrationDomain } from './registration-domains.js'

const derive = promisify(scrypt)
const ttl = 60 * 60 * 24
const roles = ['owner', 'admin', 'maintainer', 'member', 'viewer'] as const
type Role = typeof roles[number]
const permissions: Record<Role, readonly string[]> = {
  owner: ['tools:manage', 'team:manage', 'workspace:read', 'workspace:rename', 'members:read', 'members:manage', 'admins:manage', 'ownership:transfer', 'ownership:history'],
  admin: ['tools:manage', 'team:manage', 'workspace:read', 'workspace:rename', 'members:read', 'members:manage', 'ownership:history'],
  maintainer: ['workspace:read', 'members:read', 'tools:manage', 'team:manage'],
  member: ['workspace:read', 'members:read'],
  viewer: ['workspace:read'],
}
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export function field(body: unknown, key: string, min: number, max: number, trim = true) {
  const value = body && typeof body === 'object' ? Reflect.get(body, key) : undefined
  const text = typeof value === 'string' ? (trim ? value.trim() : value) : ''
  if (text.length < min || text.length > max) throw new BadRequestException('Invalid ' + key)
  return text
}

function email(body: unknown) {
  const value = field(body, 'email', 3, 254).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new BadRequestException('Invalid email')
  return value
}

function cookie(req: FastifyRequest) {
  return /(?:^|;\s*)vacp_session=([\w-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
}

export function browserSessionHash(req: FastifyRequest) {
  const token = cookie(req)
  if (!token) throw new UnauthorizedException()
  return hash(token)
}

export type PlatformRole = 'super_admin' | 'admin' | 'user'

// actor() 是所有 API 与 SSE 心跳的鉴权入口，短 TTL 缓存避免每个在线客户端
// 每 5 秒重复一次会话联表查询。logout 时主动失效；会话过期/撤销最迟 TTL 后生效。
const actorTTL = 8_000
const actorCache = new Map<string, { expires: number, value: { id: string, email: string, nickname: string | null, platformRole: PlatformRole } }>()

export async function actor(req: FastifyRequest, allowCache=false): Promise<{id: string, email: string, nickname: string|null, platformRole: PlatformRole}> {
  if (isMobileRequest(req)) {
    const {id,email,nickname,platformRole} = await mobileActor(req)
    return {id,email,nickname,platformRole}
  }
  const token = cookie(req)
  if (!token) throw new UnauthorizedException()
  const key = hash(token)
  if (allowCache) {
    const cached = actorCache.get(key)
    if (cached && cached.expires > Date.now()) return cached.value
  }
  const { rows } = await pool.query('SELECT u.id,u.email,u.nickname,u.platform_role AS "platformRole" FROM vacp_sessions s JOIN vacp_users u ON u.id=s.user_id WHERE s.token=$1 AND s.expires_at > now()', [key])
  if (!rows[0]) throw new UnauthorizedException()
  const value = { id: rows[0].id, email: rows[0].email, nickname: rows[0].nickname, platformRole: rows[0].platformRole }
  if (allowCache) actorCache.set(key, { expires: Date.now() + actorTTL, value })
  return value
}

function sessionCookie(res: FastifyReply, value: string, age: number) {
  const origin = process.env.WEB_ORIGIN
  const configuredHttp = origin?.startsWith('http://') && res.request?.headers.origin === origin
  const secure = process.env.NODE_ENV === 'production' && !configuredHttp ? '; Secure' : ''
  res.header('Set-Cookie', `vacp_session=${value}; Path=/api/v1; HttpOnly; SameSite=Strict; Max-Age=${age}${secure}`)
}

export async function authenticateCredentials(body: unknown): Promise<{id:string;email:string;nickname:string|null;platformRole:PlatformRole}> {
  const address = email(body)
  const password = field(body, 'password', 1, 128, false)
  assertLoginAllowed(address)
  const { rows: [user] } = await pool.query('SELECT id,email,nickname,salt,secret,platform_role AS "platformRole" FROM vacp_users WHERE email=$1', [address])
  const secret = await derive(password, user?.salt ?? 'vacp-invalid-user', 64) as Buffer
  if (!user || !timingSafeEqual(secret, user.secret)) {
    recordLoginFailure(address)
    throw new UnauthorizedException('Invalid credentials')
  }
  recordLoginSuccess(address)
  return { id: user.id, email: user.email, nickname:user.nickname, platformRole: user.platformRole }
}

@Controller('api/v1')
export class IdentityController {
  @Post('auth/register')
  async register(@Body() body: unknown) {
    const address = email(body)
    const password = field(body, 'password', 1, 128, false)
    if (Array.from(password).length < 8) throw new BadRequestException('新账户密码至少 8 个字符')
    const bootstrapToken = body && typeof body === 'object' ? Reflect.get(body, 'bootstrapToken') : undefined
    const bootstrapDigest = process.env.VACP_BOOTSTRAP_TOKEN_SHA256
    const protectBootstrap = process.env.NODE_ENV === 'production' || bootstrapDigest !== undefined
    const salt = randomBytes(16).toString('hex')
    const secret = await derive(password, salt, 64) as Buffer
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      await db.query('SELECT pg_advisory_xact_lock(643211)')
      const { rows: [state] } = await db.query<{ initialized: boolean }>(protectBootstrap
        ? "SELECT EXISTS (SELECT 1 FROM vacp_users WHERE platform_role='super_admin') AS initialized"
        : 'SELECT EXISTS (SELECT 1 FROM vacp_users) AS initialized')
      if (bootstrapToken !== undefined && state.initialized) {
        throw new ConflictException('超管已初始化，请通过普通注册入口创建账户')
      }
      if (protectBootstrap && !state.initialized) {
        if (!bootstrapDigest || !/^[a-f0-9]{64}$/.test(bootstrapDigest) ||
            typeof bootstrapToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(bootstrapToken) ||
            !timingSafeEqual(Buffer.from(hash(bootstrapToken), 'hex'), Buffer.from(bootstrapDigest, 'hex'))) {
          throw new ConflictException('首次注册需要有效的一次性超管注册链接')
        }
      }
      if (state.initialized) await checkRegistrationDomain(db, address)
      const role: PlatformRole = state.initialized ? 'user' : 'super_admin'
      const { rows: [created] } = await db.query(`
        INSERT INTO vacp_users(id,email,salt,secret,platform_role)
        VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(email) DO NOTHING RETURNING id,email,nickname,platform_role AS "platformRole"
      `, [randomUUID(), address, salt, secret, role])
      if (!created) throw new ConflictException('Email already registered')
      await db.query('COMMIT')
      return created
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally {
      db.release()
    }
  }

  @Post('auth/login')
  @HttpCode(200)
  async login(@Body() body: unknown, @Res({passthrough:true}) res: FastifyReply) {
    const user = await authenticateCredentials(body)
    const token = randomBytes(32).toString('base64url')
    await pool.query('INSERT INTO vacp_sessions VALUES($1,$2,$3)', [hash(token), user.id, new Date(Date.now()+ttl*1000)])
    sessionCookie(res, token, ttl)
    return user
  }

  @Post('auth/logout')
  @HttpCode(204)
  async logout(@Req() req: FastifyRequest, @Res({passthrough:true}) res: FastifyReply) {
    const token = cookie(req)
    if (token) await pool.query('DELETE FROM vacp_sessions WHERE token=$1', [hash(token)])
    if (token) actorCache.delete(hash(token))
    sessionCookie(res, '', 0)
  }

  @Get('auth/me')
  me(@Req() req: FastifyRequest) { return actor(req) }

  @Get('workspaces')
  async list(@Req() req: FastifyRequest) {
    const user = await actor(req)
    const { rows } = await pool.query<{id:string,name:string,role:Role}>(`
      SELECT w.id,w.name,CASE WHEN $2 AND m.role IS DISTINCT FROM 'owner' THEN 'admin' ELSE m.role END AS role
      FROM vacp_workspaces w LEFT JOIN vacp_members m ON m.workspace_id=w.id AND m.user_id=$1
      WHERE $2 OR m.user_id IS NOT NULL ORDER BY w.name,w.id
    `, [user.id,user.platformRole === 'super_admin'])
    return rows.map(row => ({ ...row, permissions: permissions[user.platformRole === 'super_admin' ? 'owner' : row.role] }))
  }

  @Post('workspaces')
  async create(@Req() req: FastifyRequest, @Body() body: unknown) {
    const user = await actor(req)
    const id = randomUUID()
    const name = field(body, 'name', 1, 80)
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      const { rows: [current] } = await db.query<{platform_role: PlatformRole}>(
        'SELECT platform_role FROM vacp_users WHERE id=$1 FOR UPDATE', [user.id])
      if (!current || current.platform_role === 'user') throw new ForbiddenException('只有超管和管理员可以创建工作空间')
      if (current.platform_role === 'admin') {
        const { rows: [usage] } = await db.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM vacp_workspaces WHERE created_by=$1', [user.id])
        if (usage.count >= 3) throw new ConflictException('每位管理员最多创建 3 个工作空间')
      }
      await db.query(`WITH created AS (INSERT INTO vacp_workspaces(id,name,created_by) VALUES($1,$2,$3) RETURNING id)
        INSERT INTO vacp_members SELECT id,$3,'owner' FROM created`, [id,name,user.id])
      await db.query('COMMIT')
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally {
      db.release()
    }
    return { id,name,role:'owner',permissions:permissions.owner }
  }

  @Patch('workspaces/:id')
  async rename(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const user = await actor(req)
    if (!uuid.test(id)) throw new NotFoundException()
    const name = field(body, 'name', 1, 80)
    const { rows: [result] } = await pool.query(`WITH scope AS (
      SELECT CASE WHEN $4 THEN 'admin' ELSE m.role END AS role
      FROM vacp_workspaces w LEFT JOIN vacp_members m ON m.workspace_id=w.id AND m.user_id=$2
      WHERE w.id=$1
    ), updated AS (
      UPDATE vacp_workspaces SET name=$3 WHERE id=$1
      AND EXISTS (SELECT 1 FROM scope WHERE role IN ('owner','admin')) RETURNING id
    )
    SELECT (SELECT role FROM scope) AS role, EXISTS (SELECT 1 FROM updated) AS updated`, [id,user.id,name,user.platformRole === 'super_admin'])
    if (!result.role) throw new NotFoundException()
    if (!result.updated) throw new ForbiddenException()
    return { id, name }
  }

  @Get('workspaces/:id/projects')
  async projects(@Req() req: FastifyRequest, @Param('id') id: string) {
    await this.projectWorkspace(req, id)
    const { rows } = await pool.query('SELECT id,name FROM vacp_projects WHERE workspace_id=$1 AND personal_owner IS NULL ORDER BY name,id', [id])
    return rows
  }

  @Post('workspaces/:id/projects')
  async createProject(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    await this.projectWorkspace(req, id)
    const { rows: [project] } = await pool.query(`
      INSERT INTO vacp_projects(id,workspace_id,name) VALUES($1,$2,$3)
      ON CONFLICT(workspace_id,name) WHERE personal_owner IS NULL DO NOTHING RETURNING id,name
    `, [randomUUID(),id,field(body,'name',1,80)])
    if (!project) throw new ConflictException('同一工作空间已存在该项目名称')
    return project
  }

  @Patch('workspaces/:id/projects/:project')
  async renameProject(@Req() req: FastifyRequest, @Param('id') id: string, @Param('project') project: string, @Body() body: unknown) {
    await this.projectWorkspace(req, id)
    if (!uuid.test(project)) throw new NotFoundException()
    try {
      const { rows: [updated] } = await pool.query('UPDATE vacp_projects SET name=$3 WHERE workspace_id=$1 AND id=$2 AND personal_owner IS NULL RETURNING id,name',
        [id,project,field(body,'name',1,80)])
      if (!updated) throw new NotFoundException()
      return updated
    } catch (error) {
      if ((error as {code?:string}).code === '23505') throw new ConflictException('同一工作空间已存在该项目名称')
      throw error
    }
  }

  private async projectWorkspace(req: FastifyRequest, id: string) {
    if ((await actor(req)).platformRole !== 'super_admin') throw new ForbiddenException('仅超管可管理项目')
    if (!uuid.test(id)) throw new NotFoundException()
    if (!(await pool.query('SELECT id FROM vacp_workspaces WHERE id=$1', [id])).rowCount) throw new NotFoundException()
  }

  @Get('workspaces/:id/members')
  async members(@Req() req: FastifyRequest, @Param('id') id: string) {
    const user = await actor(req)
    if (!uuid.test(id)) throw new NotFoundException()
    const { rows: [result] } = await pool.query(`
      SELECT CASE WHEN $3 THEN 'admin' ELSE actor.role END AS role, COALESCE((
        SELECT json_agg(json_build_object('email',u.email,'nickname',u.nickname,'role',m.role) ORDER BY u.email)
        FROM vacp_members m JOIN vacp_users u ON u.id=m.user_id WHERE m.workspace_id=w.id
      ),'[]'::json) AS members
      FROM vacp_workspaces w LEFT JOIN vacp_members actor ON actor.workspace_id=w.id AND actor.user_id=$1
      WHERE w.id=$2
    `, [user.id,id,user.platformRole === 'super_admin'])
    if (!result?.role) throw new NotFoundException()
    if (!permissions[result.role as Role].includes('members:read')) throw new ForbiddenException()
    return result.members
  }

  @Put('workspaces/:id/members')
  assign(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const role = field(body,'role',1,10)
    if (role !== 'admin' && role !== 'maintainer' && role !== 'member' && role !== 'viewer') throw new BadRequestException('Invalid role')
    return this.change(req,id,email(body),role)
  }

  @Delete('workspaces/:id/members')
  @HttpCode(204)
  async remove(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    await this.change(req,id,email(body),null)
  }

  @Get('workspaces/:id/ownership-transfers')
  async ownershipHistory(@Req() req: FastifyRequest, @Param('id') id: string) {
    const user = await actor(req)
    if (!uuid.test(id)) throw new NotFoundException()
    const { rows: [result] } = await pool.query(`
      SELECT CASE WHEN $3 THEN 'admin' ELSE m.role END AS role, COALESCE((
        SELECT json_agg(history ORDER BY history."transferredAt" DESC, history.id DESC)
        FROM (
          SELECT t.id, t.transferred_at AS "transferredAt",
            previous.email AS "fromEmail", successor.email AS "toEmail"
          FROM vacp_ownership_transfers t
          LEFT JOIN vacp_users previous ON previous.id=t.from_user_id
          LEFT JOIN vacp_users successor ON successor.id=t.to_user_id
          WHERE t.workspace_id=w.id AND ($3 OR m.role IN ('owner','admin'))
          ORDER BY t.transferred_at DESC, t.id DESC
          LIMIT 50
        ) history
      ), '[]'::json) AS history
      FROM vacp_workspaces w LEFT JOIN vacp_members m ON m.workspace_id=w.id AND m.user_id=$2
      WHERE w.id=$1
    `, [id, user.id, user.platformRole === 'super_admin'])
    if (!result?.role) throw new NotFoundException()
    if (!permissions[result.role as Role].includes('ownership:history')) throw new ForbiddenException()
    return result.history
  }

  @Post('workspaces/:id/ownership-transfer')
  @HttpCode(204)
  async transfer(@Req() req: FastifyRequest, @Param('id') id: string, @Body() body: unknown) {
    const address = email(body)
    await this.withLockedWorkspace(req, id, async (db, role, isSuper) => {
      if (!isSuper && !permissions[role].includes('ownership:transfer')) throw new ForbiddenException()
      const { rows: [owner] } = await db.query<{user_id: string}>(
        "SELECT user_id FROM vacp_members WHERE workspace_id=$1 AND role='owner'", [id])
      const { rows: [target] } = await db.query<{ id: string }>(`
        SELECT u.id FROM vacp_members m JOIN vacp_users u ON u.id=m.user_id
        WHERE m.workspace_id=$1 AND u.email=$2
      `, [id, address])
      if (!target) throw new NotFoundException('Target must be a workspace member')
      if (!owner) throw new ConflictException('工作空间没有现任所有者')
      if (target.id === owner.user_id) throw new BadRequestException('Already the workspace owner')

      await db.query("UPDATE vacp_members SET role='admin' WHERE workspace_id=$1 AND user_id=$2", [id, owner.user_id])
      await db.query("UPDATE vacp_members SET role='owner' WHERE workspace_id=$1 AND user_id=$2", [id, target.id])
      await db.query(`
        INSERT INTO vacp_ownership_transfers(id,workspace_id,from_user_id,to_user_id) VALUES($1,$2,$3,$4)
      `, [randomUUID(), id, owner.user_id, target.id])
    })
  }

  private change(req: FastifyRequest, id: string, address: string, next: Role | null) {
    return this.withLockedWorkspace(req, id, async (db, role, isSuper) => {
      if (!permissions[role].includes('members:manage')) throw new ForbiddenException()
      const {rows:[target]} = await db.query('SELECT u.id, m.role FROM vacp_users u LEFT JOIN vacp_members m ON m.user_id=u.id AND m.workspace_id=$1 WHERE u.email=$2', [id,address])
      if (!target) throw new NotFoundException('User not found')
      if (target.role === 'owner' || ((next === 'admin' || target.role === 'admin') && role !== 'owner' && !isSuper)) throw new ForbiddenException()
      if (next) await db.query('INSERT INTO vacp_members VALUES($1,$2,$3) ON CONFLICT(workspace_id,user_id) DO UPDATE SET role=excluded.role', [id,target.id,next])
      else await db.query('DELETE FROM vacp_members WHERE workspace_id=$1 AND user_id=$2', [id,target.id])
      return { email: address, role: next }
    })
  }

  private async withLockedWorkspace<T>(
    req: FastifyRequest, id: string,
    action: (db: import('pg').PoolClient, role: Role, isSuper: boolean) => Promise<T>,
  ): Promise<T> {
    const user = await actor(req)
    if (!uuid.test(id)) throw new NotFoundException()
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      const {rowCount} = await db.query('SELECT id FROM vacp_workspaces WHERE id=$1 FOR UPDATE', [id])
      if (!rowCount) throw new NotFoundException()
      const {rows:[member]} = await db.query<{role:Role}>('SELECT role FROM vacp_members WHERE user_id=$1 AND workspace_id=$2', [user.id,id])
      const {rows:[current]} = await db.query<{platform_role: PlatformRole}>('SELECT platform_role FROM vacp_users WHERE id=$1 FOR SHARE', [user.id])
      const isSuper = current?.platform_role === 'super_admin'
      if (!member && !isSuper) throw new NotFoundException()
      const role = isSuper && member?.role !== 'owner' ? 'admin' : member.role
      const result = await action(db, role, isSuper)
      await db.query('COMMIT')
      return result
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally {
      db.release()
    }
  }
}
