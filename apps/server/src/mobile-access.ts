import { UnauthorizedException } from '@nestjs/common'
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { TLSSocket } from 'node:tls'
import { pool } from './database.js'
import { servingOrigin } from './system-certificates.js'
import type { PlatformRole } from './identity.js'

const mobileCalls = new WeakSet<IncomingMessage>()
const id = '[A-Za-z0-9_.~%:-]+'
const workspace = 'workspaces/[0-9a-fA-F-]{36}/'
const chat = '(?:' + workspace + ')?(?:agent|dsh)-conversations/'
const subagentRead = 'subagents/[a-zA-Z0-9_-]{1,160}(?:[.][a-zA-Z0-9_-]{1,160}){0,7}/(?:stream|history)'
const rooms = workspace + 'agent-teams/rooms'
const board = workspace + 'agent-teams/board'
const boardItems = board + '/(?:projects|tasks)'
const uuid = '[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}'
const boardCounts = new RegExp('^app/workspaces/' + uuid + '/agent-teams/board\\?summary=counts$')
const taskPath = 'workspaces/' + uuid + '/agent-teams/board/tasks/' + uuid
const taskHistory = new RegExp('^app/' + taskPath + '\\?(?:before=' + uuid + '(?:&reports=summary)?|reports=summary)$')
const insights='(?:workspaces/'+uuid+'/)?conversation-insights'
const spaceInsights='workspaces/'+uuid+'/conversation-insights'
const insightRoutes:Record<string,RegExp>={
  GET:new RegExp('^(?:'+insights+'(?:/notes(?:/'+uuid+')?)?|'+spaceInsights+'/skills/'+uuid+')$'),
  POST:new RegExp('^(?:'+insights+'/(?:analyze|notes)|'+spaceInsights+'/share)$'),
  DELETE:new RegExp('^'+insights+'/notes/'+uuid+'$'),
}
const routes: Record<string, RegExp> = {
  GET: new RegExp('^(?:auth/me|workspaces|' + board + '|' + taskPath + '(?:/reports/' + uuid + ')?|' + workspace + '(?:agent|dsh)-conversations/(?:pending|team-hosts)|' + chat + '(?:devices|devices/' + id + '/catalogue|file-relay-settings)|' +
    chat + id + '/' + id + '/(?:stream|history|' + subagentRead + '|changes|model|messages/[0-9a-fA-F-]{36}|images/[0-9]{1,16}/[0-9]{1,2}/preview|files/[0-9]{1,16}/(?:[0-9]|1[01])(?:/(?:preview|info))?)|' + workspace + '(?:projects|agent-plugin-sessions|(?:agent|dsh)-conversations/' + id + '/chat-settings|agent-teams/(?:directory|file-relay-settings|notifications/updates))|' +
    rooms + '(?:/' + id + '/(?:messages|updates|files/' + id + '(?:/preview)?))?)$'),
  POST: new RegExp('^(?:workspaces|' + boardItems + '|' + workspace + 'projects|' + chat + 'devices/' + id + '/catalogue|' + chat + id + '/sessions|' + chat + id + '/' + id + '/(?:uploads|messages|command|fork|cancel|status-refresh)|' + rooms + '(?:/' + id + '/(?:uploads|messages|sync|agent-members|participants))?)$'),
  PUT: new RegExp('^(?:' + chat + id + '/' + id + '/(?:permission|model|question|teamwork|title|archive|queue)|' + workspace + '(?:agent|dsh)-conversations/'+id+'/(?:team-execution|chat-settings)|' +
    rooms + '/' + id + '/(?:title|archive))$'),
  PATCH: new RegExp('^(?:' + boardItems + '/[0-9a-fA-F-]{36}|' + workspace + 'projects/[0-9a-fA-F-]{36}|' + rooms + '/' + id + '/(?:settings|agent-members/[0-9a-fA-F-]{36}))$'),
  DELETE: new RegExp('^(?:' + workspace + 'agent-plugin-sessions/[0-9a-fA-F-]{36}(?:/instances/[0-9a-fA-F-]{36})?|' + rooms + '/[0-9a-fA-F-]{36}(?:/participants/(?:human|agent)/[0-9a-fA-F-]{36})?)$'),
}
export const mobilePrefix = '/api/v1/mobile/'
export function mobileRoute(method: string, url: string): string | undefined {
  if (!url.startsWith(mobilePrefix) || url.length > 1600) return
  const relative = url.slice(mobilePrefix.length)
  const [path, query] = relative.split('?')
  if (relative.includes('#') || /\\|(?:^|\/)\.{1,2}(?:\/|$)|%(?:00|2e|2f|5c|25)/i.test(path)) return
  if (['auth/login','auth/refresh','auth/logout'].includes(relative) && method === 'POST') return url
  if (relative === 'auth/devices' && method === 'GET') return url
  if (method === 'GET' && (relative === 'updates/android' || /^updates\/android\/vacp-android-\d{1,6}\.\d{1,6}\.\d{1,6}(?:-b[1-9]\d{0,9})?\.apk$/.test(relative))) return url
  if (/^auth\/devices\/[0-9a-f-]{36}$/i.test(relative) && method === 'DELETE') return url
  if (!path.startsWith('app/') || (!routes[method]?.test(path.slice(4)) && !insightRoutes[method]?.test(path.slice(4)))) return
  if (query !== undefined) {
    if(method!=='GET' || relative.indexOf('?')!==relative.lastIndexOf('?')) return
    const catalogue=path.endsWith('/catalogue') && /^group=[^&?#]{1,768}$/.test(query)
    const history=path.endsWith('/history') && /^before=[0-9]{1,16}(?:&rounds=[0-9]{1,2})?(?:&after=[0-9]{1,16})?$/.test(query)
    const roomFilter=path.endsWith('/agent-teams/rooms') && ['kind=member','archived=1','kind=member&archived=1'].includes(query)
    const agentInventory=path.endsWith('/agent-plugin-sessions') && query==='inventory=members'
    const cachedStream=path.endsWith('/stream') && /^known=[a-f0-9]{24}(?:-[a-f0-9]{24}){0,31}$/.test(query)
    if(!cachedStream && !catalogue && !history && !roomFilter && !agentInventory && !taskHistory.test(relative) && !boardCounts.test(relative)) return
  }
  return '/api/v1/' + relative.slice(4)
}

function secureEntry(req: IncomingMessage) {
  if (req.socket instanceof TLSSocket && req.socket.encrypted) return true
  const expected = process.env.VACP_MOBILE_HTTPS_ORIGIN || servingOrigin()
  if (!expected || !['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) return false
  const origin = new URL(expected)
  return origin.protocol === 'https:' && req.headers['x-forwarded-proto'] === 'https' && req.headers.host === origin.host
}

// Only requests arriving through the mobile namespace can authenticate business routes with a mobile token.
export function rewriteMobileUrl(req: IncomingMessage): string {
  const url = req.url ?? '/'
  if (!url.startsWith(mobilePrefix)) return url
  const target = mobileRoute(req.method ?? '', url)
  if (!target || !secureEntry(req) || req.headers.origin || req.headers.cookie) return '/api/v1/mobile-unavailable'
  mobileCalls.add(req)
  return target
}
export type MobileRequest = { raw?: IncomingMessage; headers: { authorization?: string; cookie?: string } }
export function isMobileRequest(req: MobileRequest) { return !!req.raw && mobileCalls.has(req.raw) }
export const mobileDigest = (text: string) => createHash('sha256').update(text).digest('hex')
export function mobileSessionHash(req: MobileRequest) {
  const match = /^Bearer (vacp_ma_[\w-]{43})$/.exec(req.headers.authorization ?? '')
  if (!isMobileRequest(req) || !match) throw new UnauthorizedException()
  return mobileDigest(match[1])
}
export async function mobileActor(req: MobileRequest) {
  const { rows: [user] } = await pool.query<{id:string;email:string;nickname:string|null;platformRole:PlatformRole;sessionId:string}>(
    'SELECT u.id,u.email,u.nickname,u.platform_role AS "platformRole",s.id AS "sessionId" FROM vacp_mobile_sessions s JOIN vacp_users u ON u.id=s.user_id WHERE s.access_hash=$1 AND s.access_until>now() AND s.expires_at>now()', [mobileSessionHash(req)])
  if (!user) throw new UnauthorizedException()
  if (req.raw?.url?.split('?')[0]?.endsWith('/auth/me')) {
    await pool.query('UPDATE vacp_mobile_sessions SET connected_at=now() WHERE id=$1',[user.sessionId])
  }
  return user
}
