import { UnauthorizedException } from '@nestjs/common'
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { TLSSocket } from 'node:tls'
import { pool } from './database.js'
import { servingOrigin } from './system-certificates.js'

const mobileCalls = new WeakSet<IncomingMessage>()
const id = '[A-Za-z0-9_.~%:-]+'
const workspace = 'workspaces/[0-9a-fA-F-]{36}/'
const chat = '(?:' + workspace + ')?dsh-conversations/'
const rooms = workspace + 'agent-teams/rooms'
const routes: Record<string, RegExp> = {
  GET: new RegExp('^(?:auth/me|workspaces|dsh-conversations/(?:devices|devices/' + id + '/catalogue|file-relay-settings)|' +
    chat + id + '/' + id + '/(?:stream|model)|' + workspace + '(?:agent-plugin-sessions|agent-teams/(?:directory|file-relay-settings))|' +
    rooms + '(?:/' + id + '/(?:messages|updates|files/' + id + '))?)$'),
  POST: new RegExp('^(?:' + chat + id + '/sessions|' + chat + id + '/' + id + '/messages|' + rooms + '(?:/' + id + '/messages)?)$'),
  PUT: new RegExp('^' + chat + id + '/' + id + '/(?:permission|model|question)$'),
  PATCH: new RegExp('^' + rooms + '/' + id + '/settings$'),
  DELETE: new RegExp('^' + workspace + 'agent-plugin-sessions/[0-9a-fA-F-]{36}$'),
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
  if (!path.startsWith('app/') || !routes[method]?.test(path.slice(4))) return
  if (query !== undefined && !(method === 'GET' && path.endsWith('/catalogue') && /^group=[^&?#]{1,768}$/.test(query) && relative.indexOf('?')===relative.lastIndexOf('?'))) return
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
export async function mobileActor(req: MobileRequest) {
  const match = /^Bearer (vacp_ma_[\w-]{43})$/.exec(req.headers.authorization ?? '')
  if (!isMobileRequest(req) || !match) throw new UnauthorizedException()
  const { rows: [user] } = await pool.query<{id:string;email:string;platformRole:'super_admin'|'user';sessionId:string}>(
    'SELECT u.id,u.email,u.platform_role AS "platformRole",s.id AS "sessionId" FROM vacp_mobile_sessions s JOIN vacp_users u ON u.id=s.user_id WHERE s.access_hash=$1 AND s.access_until>now() AND s.expires_at>now()', [mobileDigest(match[1])])
  if (!user) throw new UnauthorizedException()
  if (req.raw?.url?.split('?')[0]?.endsWith('/auth/me')) {
    await pool.query('UPDATE vacp_mobile_sessions SET connected_at=now() WHERE id=$1',[user.sessionId])
  }
  return user
}
