import 'reflect-metadata'
import { Controller, Get, Module, ServiceUnavailableException } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { FastifyAdapter } from '@nestjs/platform-fastify'
import { migrateIdentity, pool } from './database.js'
import { IdentityController } from './identity.js'
import { MockTaskController } from './mock-tasks.js'
import { SkillsController } from './skills.js'
import { SkillCatalogController } from './skill-catalog.js'
import { SkillImportController } from './skill-imports.js'
import { SystemController } from './system.js'
import { McpController } from './mcp.js'
import { AndroidUpdatesController, AgentPluginRepositoryController, AgentPluginsController, DshCertificateController } from './agent-plugins.js'
import { publicOrigin } from './deployment-pairing.js'
import { startCertificateHousekeeping } from './system-certificates.js'
import { AgentPluginGitHubController } from './agent-plugin-github.js'
import { AgentPluginAccountController, AgentPluginAuthController, AgentPluginSessionsController } from './agent-plugin-sessions.js'
import { AgentPluginConfigController, AgentPluginProfilesController } from './agent-plugin-config.js'
import { AgentTeamsController } from './agent-teams.js'
import { AgentPluginModelsController, ModelGatewayAdminController, ModelGatewayController } from './model-gateway.js'
import { startSkillScanDispatcher } from './skill-scan-dispatcher.js'
import { DshConversationsController, installDshConnector } from './dsh-conversations.js'
import { encryptedDshPath, installEncryptedDshTransport } from './dsh-encrypted-transport.js'
import { encryptedMobilePath, installEncryptedMobileProbe } from './mobile-encrypted-probe.js'
import { isMobileRequest, rewriteMobileUrl } from './mobile-access.js'
import { AppConnectionsController, MobileAuthController } from './mobile-auth.js'
import { ClientLoginCodesController } from './client-login-codes.js'

let cacheCleanup: ReturnType<typeof setInterval> | undefined
let stopSkillScan: (() => Promise<void>) | undefined
let stopDshConnector: (() => void) | undefined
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

@Controller()
class HealthController {
  @Get('health/live')
  live() {
    return { status: 'ok' }
  }

  @Get('health/ready')
  async ready() {
    if (!await databaseReady()) throw new ServiceUnavailableException('Database unavailable')
    return { status: 'ok' }
  }

  async beforeApplicationShutdown() {
    clearInterval(cacheCleanup)
    stopCertificateHousekeeping?.()
    stopDshConnector?.()
    stopEncryptedDsh?.()
    stopEncryptedMobile?.()
  }

  async onApplicationShutdown() {
    await stopSkillScan?.()
    await pool.end()
  }
}

@Module({ controllers: [AppConnectionsController, AndroidUpdatesController, HealthController, IdentityController, MobileAuthController, ClientLoginCodesController, MockTaskController, SkillsController, SkillCatalogController, SkillImportController, SystemController, McpController, AgentPluginsController, AgentPluginRepositoryController, DshCertificateController, AgentPluginGitHubController, AgentTeamsController, AgentPluginModelsController, ModelGatewayAdminController, ModelGatewayController, AgentPluginAccountController, AgentPluginAuthController, AgentPluginSessionsController, AgentPluginConfigController, AgentPluginProfilesController, DshConversationsController] })
class AppModule {}

const adapter = new FastifyAdapter({ rewriteUrl: rewriteMobileUrl })
const app = await NestFactory.create(AppModule, adapter)
await migrateIdentity()
let sweeping=false
async function sweepFileCache() {
  if (sweeping) return
  sweeping=true
  try { await pool.query('DELETE FROM vacp_team_file_cache WHERE expires_at<=now()') }
  catch { console.error('Team attachment cache cleanup failed') }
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
      request.url === '/api/v1/agent-plugin-auth/account/session' ||
      request.url === '/api/v1/agent-plugin-auth/account/instance' ||
      /^\/api\/v1\/agent-plugin-auth\/account\/workspaces\/[\da-f-]+\/session$/i.test(request.url) ||
      /^\/api\/v1\/agent-plugin-auth\/account\/workspaces\/[\da-f-]+\/model-gateway\/routes$/i.test(request.url) ||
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
stopDshConnector = installDshConnector(server, [encryptedDshPath,encryptedMobilePath])
await app.listen(port, '127.0.0.1')
