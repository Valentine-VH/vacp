import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Req, UnauthorizedException } from '@nestjs/common'
import { randomBytes, randomUUID } from 'node:crypto'
import { pool } from './database.js'
import { actor, field, uuid } from './identity.js'
import { withClientLogin } from './client-login-codes.js'
import { isMobileRequest, mobileActor, mobileDigest, type MobileRequest } from './mobile-access.js'

function tokens() {
  return { access: 'vacp_ma_' + randomBytes(32).toString('base64url'), refresh: 'vacp_mr_' + randomBytes(32).toString('base64url') }
}
function requireMobile(req: MobileRequest) {
  if (!isMobileRequest(req)) throw new UnauthorizedException()
}

@Controller('api/v1/mobile/auth')
export class MobileAuthController {
  @Post('login') @HttpCode(200) @Header('Cache-Control','no-store')
  async login(@Req() req: MobileRequest, @Body() body: unknown) {
    requireMobile(req)
    const device = field(body,'device',1,100)
    return withClientLogin('android',body,async (db,user)=>{
      const sessionId = randomUUID()
      const grant = tokens()
      await db.query(
        "INSERT INTO vacp_mobile_sessions(id,user_id,device,access_hash,refresh_hash,access_until,expires_at) VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes',now()+interval '30 days')",
        [sessionId,user.id,device,mobileDigest(grant.access),mobileDigest(grant.refresh)])
      return { ...grant, sessionId, user }
    })
  }
  @Post('refresh') @HttpCode(200) @Header('Cache-Control','no-store')
  async refresh(@Req() req: MobileRequest, @Body() body: unknown) {
    requireMobile(req)
    const old = field(body,'refresh',51,51,false)
    if (!/^vacp_mr_[\w-]{43}$/.test(old)) throw new UnauthorizedException()
    const grant = tokens()
    const { rows:[session] } = await pool.query(
      "UPDATE vacp_mobile_sessions SET access_hash=$1,refresh_hash=$2,access_until=now()+interval '15 minutes',last_seen=now() WHERE refresh_hash=$3 AND expires_at>now() RETURNING id",
      [mobileDigest(grant.access),mobileDigest(grant.refresh),mobileDigest(old)])
    if (!session) throw new UnauthorizedException()
    return { ...grant, sessionId:session.id }
  }
  @Post('logout') @HttpCode(204)
  async logout(@Req() req: MobileRequest, @Body() body: unknown) {
    requireMobile(req)
    // The refresh credential also permits logout after the short-lived access grant expires.
    const refresh = field(body,'refresh',51,51,false)
    await pool.query('DELETE FROM vacp_mobile_sessions WHERE refresh_hash=$1',[mobileDigest(refresh)])
  }
  @Get('devices') @Header('Cache-Control','no-store')
  async devices(@Req() req: MobileRequest) {
    const user = await mobileActor(req)
    const {rows} = await pool.query('SELECT id,device,last_seen AS "lastSeen",id=$2 AS current FROM vacp_mobile_sessions WHERE user_id=$1 AND expires_at>now() ORDER BY last_seen DESC',[user.id,user.sessionId])
    return rows
  }
  @Delete('devices/:id') @HttpCode(204)
  async revoke(@Req() req: MobileRequest,@Param('id') id:string) {
    const user = await mobileActor(req)
    if (uuid.test(id)) await pool.query('DELETE FROM vacp_mobile_sessions WHERE id=$1 AND user_id=$2',[id,user.id])
  }
}

@Controller('api/v1/app-connections')
export class AppConnectionsController {
  @Get() @Header('Cache-Control','no-store')
  async list(@Req() req: MobileRequest) {
    const user=await actor(req)
    const {rows}=await pool.query(
      `SELECT s.id,s.device,u.email,u.nickname,s.connected_at AS "lastSeen"
       FROM vacp_mobile_sessions s JOIN vacp_users u ON u.id=s.user_id
       WHERE s.expires_at>now() AND s.connected_at>now()-interval '65 seconds'
         AND (s.user_id=$1 OR $2::boolean) ORDER BY s.connected_at DESC`,
      [user.id,user.platformRole==='super_admin'])
    return rows
  }
}
