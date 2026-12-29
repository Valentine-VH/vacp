import 'reflect-metadata'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter } from '@nestjs/platform-fastify'
import { migrateIdentity, pool } from './database.js'
import { AppModule, bindHealthProbe, bindShutdownHooks } from './app.module.js'
import { publicOrigin } from './deployment-pairing.js'
import { startCertificateHousekeeping } from './system-certificates.js'
import { startSkillScanDispatcher } from './skill-scan-dispatcher.js'
import { installAgentConnector } from './agent-conversations.js'
import { encryptedDshPath, installEncryptedDshTransport } from './dsh-encrypted-transport.js'
import { encryptedMobilePath, installEncryptedMobileProbe } from './mobile-encrypted-probe.js'
import { isMobileRequest, rewriteMobileUrl } from './mobile-access.js'
import { allowGatewayImageRequests } from './model-gateway.js'
import { consoleFile } from './console-files.js'

let cacheCleanup: ReturnType<typeof setInterval> | undefined
let stopSkillScan: (() => Promise<void>) | undefined
let stopAgentConnector: (() => void) | undefined
let stopEncryptedDsh: (() => void) | undefined
let stopEncryptedMobile: (() => void) | undefined
let stopCertificateHousekeeping: (() => void) | undefined

async function databaseReady() {
  try {
    await pool.query('SELECT 1')
    return true
  } catch {
    return false
  }
}
bindHealthProbe(databaseReady)
bindShutdownHooks({
  beforeApplicationShutdown() {
    clearInterval(cacheCleanup)
    stopCertificateHousekeeping?.()
    stopAgentConnector?.()
    stopEncryptedDsh?.()
    stopEncryptedMobile?.()
  },
  async onApplicationShutdown() {
    await stopSkillScan?.()
    await pool.end()
  },
})

const adapter = new FastifyAdapter({ rewriteUrl: rewriteMobileUrl })
// The pinned DSH tunnel terminates at the API, not at the public static host.
adapter.getInstance().get('/api/v1/dsh-console/:file',async (request,reply)=>{
  const file=await consoleFile((request.params as {file:string}).file)
  if (!file) return reply.code(404).send()
  return reply.header('X-Content-Type-Options','nosniff').type(file.type).send(file.stream)
})
allowGatewayImageRequests(adapter)
const app = await NestFactory.create(AppModule, adapter)
await migrateIdentity()
let sweeping=false
async function sweepFileCache() {
  if (sweeping) return
  sweeping=true
  try {
    await pool.query('DELETE FROM vacp_upload_parts WHERE expires_at<=now()')
    await pool.query('DELETE FROM vacp_team_file_cache WHERE expires_at<=now()')
    // 过期会话与移动会话此前从不清理，长期运行会无限增长；
    // 登录码经外键级联一并删除。
    await pool.query('DELETE FROM vacp_sessions WHERE expires_at<=now()')
    await pool.query('DELETE FROM vacp_mobile_sessions WHERE expires_at<=now()')
  }
  catch { console.error('Expired session and attachment cache cleanup failed') }
  finally { sweeping=false }
}
void sweepFileCache()
cacheCleanup=setInterval(sweepFileCache,15*60_000)
cacheCleanup.unref()
stopSkillScan = await startSkillScanDispatcher()
adapter.getInstance().addHook('onRequest', async (request, reply) => {
  if (isMobileRequest(request)) return
  if (!request.url.startsWith('/api/v1/') || request.url.startsWith('/api/v1/mock-node/') ||
      request.url === '/api/v1/agent-plugin-auth/redeem' ||
      request.url === '/api/v1/agent-plugin-auth/model-key' ||
      request.url === '/api/v1/agent-plugin-auth/account/login' ||
      request.url === '/api/v1/agent-plugin-auth/account/console' ||
      request.url === '/api/v1/agent-plugin-auth/account/session' ||
      request.url === '/api/v1/agent-plugin-auth/account/instance' ||
      /^\/api\/v1\/agent-plugin-auth\/account\/workspaces\/[\da-f-]+\/session$/i.test(request.url) ||
      /^\/api\/v1\/agent-plugin-auth\/account\/workspaces\/[\da-f-]+\/model-gateway\/(routes(\/batch)?|upstream-models|upstreams(\/[\da-f-]+)?)$/i.test(request.url) ||
      /^\/api\/v1\/agent-plugin-auth\/account\/workspaces\/[\da-f-]+\/instances\/[\da-f-]+\/tags$/i.test(request.url) ||
      /^\/api\/v1\/agent-plugin-auth\/mcps\/[\da-f-]+$/i.test(request.url) ||
      ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return
  const allowed = process.env.WEB_ORIGIN ?? publicOrigin() ?? 'http://127.0.0.1:5176'
  if (request.headers.origin !== allowed) await reply.code(403).send({ message: 'Origin not allowed' })
})
app.enableShutdownHooks()
const port = Number(process.env.VACP_SERVER_PORT ?? '3320')
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid VACP_SERVER_PORT')
const server = adapter.getInstance().server
stopCertificateHousekeeping = startCertificateHousekeeping()
stopEncryptedDsh = installEncryptedDshTransport(server, port)
stopEncryptedMobile = installEncryptedMobileProbe(server, databaseReady)
stopAgentConnector = installAgentConnector(server, [encryptedDshPath,encryptedMobilePath])
await app.listen(port, '127.0.0.1')
