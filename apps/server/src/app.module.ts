import { Controller, Get, Module, ServiceUnavailableException } from '@nestjs/common'
import { IdentityController } from './identity.js'
import { MockTaskController } from './mock-tasks.js'
import { SkillsController } from './skills.js'
import { SkillCatalogController } from './skill-catalog.js'
import { SkillImportController } from './skill-imports.js'
import { SystemController } from './system.js'
import { McpController } from './mcp.js'
import { AndroidUpdatesController, AgentPluginRepositoryController, AgentPluginsController, DshCertificateController, VahReleaseController } from './agent-plugins.js'
import { AgentPluginGitHubController } from './agent-plugin-github.js'
import { AgentPluginAccountController, AgentPluginAuthController, AgentPluginSessionsController } from './agent-plugin-sessions.js'
import { AgentPluginConfigController, AgentPluginProfilesController } from './agent-plugin-config.js'
import { AgentTeamsController } from './agent-teams.js'
import { AgentPluginModelsController, ModelGatewayAdminController, ModelGatewayController } from './model-gateway.js'
import { AgentConversationsController } from './agent-conversations.js'
import { ConversationInsightsController } from './conversation-insights.js'
import { AppConnectionsController, MobileAuthController } from './mobile-auth.js'
import { ClientLoginCodesController } from './client-login-codes.js'

// 按领域拆分的特性模块：控制器文件保持原位，模块声明集中在此，
// 便于按域检索路由与后续把共享依赖（数据库、缓存）下沉为 provider。

/** 账号、会话与客户端授权。 */
@Module({ controllers: [IdentityController, MobileAuthController, ClientLoginCodesController] })
export class IdentityModule {}

/** 工作空间系统设置与模拟节点任务。 */
@Module({ controllers: [SystemController, MockTaskController] })
export class WorkspaceModule {}

/** Skill 仓库、目录与导入。 */
@Module({ controllers: [SkillsController, SkillCatalogController, SkillImportController] })
export class SkillsModule {}

/** 模型网关与工作空间模型路由。 */
@Module({ controllers: [AgentPluginModelsController, ModelGatewayAdminController, ModelGatewayController] })
export class ModelGatewayModule {}

/** MCP 服务与访问 Key。 */
@Module({ controllers: [McpController] })
export class McpModule {}

/** 宿主插件（DSH/OpenCode/Android）账号、仓库与工作空间配置。 */
@Module({ controllers: [AppConnectionsController, AndroidUpdatesController, AgentPluginsController,
  AgentPluginRepositoryController, DshCertificateController, VahReleaseController, AgentPluginGitHubController,
  AgentPluginAccountController, AgentPluginAuthController, AgentPluginSessionsController,
  AgentPluginConfigController, AgentPluginProfilesController] })
export class AgentPluginsModule {}

/** Team 房间与 DSH 原会话续聊。 */
@Module({ controllers: [AgentTeamsController, AgentConversationsController, ConversationInsightsController] })
export class ChatModule {}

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
    shutdownHooks.beforeApplicationShutdown?.()
  }

  async onApplicationShutdown() {
    await shutdownHooks.onApplicationShutdown?.()
  }
}

let databaseReady: () => Promise<boolean> = async () => false
let shutdownHooks: { beforeApplicationShutdown?: () => void; onApplicationShutdown?: () => void | Promise<void> } = {}

/** 健康检查与各领域模块的聚合入口。 */
@Module({ imports: [IdentityModule, WorkspaceModule, SkillsModule, ModelGatewayModule, McpModule, AgentPluginsModule, ChatModule],
  controllers: [HealthController] })
export class AppModule {}

/** 由启动流程注入数据库探针，健康检查模块保持无状态。 */
export function bindHealthProbe(probe: () => Promise<boolean>) {
  databaseReady = probe
}

/** 由启动流程注入进程关闭时的清理回调（后台任务、连接与数据库连接池）。 */
export function bindShutdownHooks(hooks: { beforeApplicationShutdown?: () => void; onApplicationShutdown?: () => void | Promise<void> }) {
  shutdownHooks = hooks
}
