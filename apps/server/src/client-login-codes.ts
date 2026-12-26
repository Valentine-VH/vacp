import { BadRequestException, Body, Controller, Header, Post, Req, UnauthorizedException } from '@nestjs/common'
import { createHash, randomBytes } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool, inTransaction } from './database.js'
import { requireClientSlot } from './client-limits.js'
import { authenticateCredentials, browserSessionHash, field } from './identity.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
type User = Awaited<ReturnType<typeof authenticateCredentials>>
type Queryable = Pick<PoolClient, 'query'>
const invalidCode = () => new UnauthorizedException('授权码无效、已使用或已过期。请从当前客户端重新打开授权页。')

@Controller('api/v1/auth/client-codes')
export class ClientLoginCodesController {
  @Post()
  @Header('Cache-Control', 'no-store')
  async issue(@Req() req: {headers: {cookie?: string}}, @Body() body: unknown) {
    const session = browserSessionHash(req)
    const client = field(body, 'client', 3, 10)
    const challenge = field(body, 'challenge', 64, 64)
    const userId = field(body, 'userId', 36, 36)
    if (!['dsh', 'android', 'va-harness'].includes(client) || !/^[a-f0-9]{64}$/.test(challenge)) {
      throw new BadRequestException('授权请求无效，请从客户端重新打开。')
    }
    const code = randomBytes(10).toString('hex').toUpperCase()
    await pool.query('DELETE FROM vacp_client_login_codes WHERE expires_at <= now()')
    const {rows: [entry]} = await pool.query(`
      INSERT INTO vacp_client_login_codes(code_hash,client,challenge,browser_session,expires_at,console_allowed)
      SELECT $1,$2,$3,s.token,LEAST(s.expires_at,now()+interval '5 minutes'),$6
      FROM vacp_sessions s WHERE s.token=$4 AND s.user_id::text=$5 AND s.expires_at>now()
      ON CONFLICT(browser_session,client,challenge) DO UPDATE SET code_hash=EXCLUDED.code_hash,expires_at=EXCLUDED.expires_at,console_allowed=EXCLUDED.console_allowed
      RETURNING expires_at AS "expiresAt"
    `, [hash(code), client, challenge, session, userId, client==='dsh' && (body as {console?:boolean}).console===true])
    if (!entry) throw new UnauthorizedException('网页登录状态已变更，请刷新页面再授权。')
    return {code: code.match(/.{4}/g)!.join('-'), expiresAt: entry.expiresAt}
  }
}

// Consume the code and create the client's normal session in one transaction.
export async function withClientLogin<T>(client: string, body: unknown, issue: (db: Queryable, user: User) => Promise<T>) {
  async function admit(db: Queryable, user: User) {
    if (client === 'dsh' || client === 'android') await requireClientSlot(db,user.id,client)
    return issue(db,user)
  }
  if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'code')) {
    const user=await authenticateCredentials(body)
    return inTransaction(db=>admit(db,user))
  }
  const code = field(body, 'code', 20, 30).replace(/[\s-]/g, '').toUpperCase()
  const verifier = field(body, 'verifier', 43, 43)
  if (!/^[0-9A-F]{20}$/.test(code) || !/^[\w-]{43}$/.test(verifier)) throw invalidCode()
  return inTransaction(async db=>{
    const {rows: [user]} = await db.query<User & {console_allowed:boolean}>(`
      DELETE FROM vacp_client_login_codes c USING vacp_sessions s, vacp_users u
      WHERE c.code_hash=$1 AND c.client=$2 AND c.challenge=$3 AND c.expires_at>now()
        AND s.token=c.browser_session AND s.expires_at>now() AND u.id=s.user_id
      RETURNING u.id,u.email,u.nickname,u.platform_role AS "platformRole",c.console_allowed
    `, [hash(code), client, hash(verifier)])
    if (!user) throw invalidCode()
    const {console_allowed,...identity}=user
    if (client==='dsh' && (body as {console?:boolean}).console===true && !console_allowed)
      throw new BadRequestException('请在新版网页重新授权 DSH 控制台。')
    return admit(db,identity)
  })
}
