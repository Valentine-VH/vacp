import { probeModel } from './gateway-probe.js'
import { All, BadGatewayException, BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, Header, HttpCode, HttpException, Logger, NotFoundException, Param, Patch, Post, Put, Query, Req, Res, ServiceUnavailableException } from '@nestjs/common'
import type { FastifyAdapter } from '@nestjs/platform-fastify'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { inTransaction, pool } from './database.js'
import type { PoolClient } from 'pg'
import { field, uuid } from './identity.js'
import { requireWorkspaceAccess, type WorkspaceRequest } from './workspace-access.js'
import { accountHash, type PluginRequest } from './agent-plugin-sessions.js'
import { configureUpstream, upstreamRequest, type UpstreamSecret } from './gateway-target.js'
import { gatewayTokens, gatewayUsage, recordGatewayUsage, trackGatewayUsage } from './gateway-usage.js'
import { digest, localEncryptionKey } from './crypto.js'
const gatewayLogger = new Logger('ModelGateway')

export function allowGatewayImageRequests(adapter: FastifyAdapter) {
  adapter.getInstance().addHook('onRoute', route => {
    if (route.method === 'POST' && route.url === '/v1/chat/completions') {
      route.bodyLimit = 8 * 1024 * 1024
    }
  })
}

async function contextLimitError(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return false
  let text = ''
  let remaining = 4096
  const decoder = new TextDecoder()
  try {
    while (remaining > 0) {
      const {done,value} = await reader.read()
      if (done) break
      const prefix = value.subarray(0, remaining)
      remaining -= prefix.byteLength
      text += decoder.decode(prefix, {stream:true})
    }
    return /context[_ ]length|maximum context|context window|too many (input )?tokens|input.*too long|requested.*tokens.*exceed/i.test(text)
  } catch { return false }
  finally { void reader.cancel().catch(() => {}) }
}

function upstreamErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'UNKNOWN'
  const cause = error.cause ?? error
  if (cause && typeof cause === 'object' && 'code' in cause &&
    typeof cause.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(cause.code)) return cause.code
  return error.name === 'TimeoutError' ? 'TIMEOUT' : 'UNKNOWN'
}
const routeColumns = `id,alias,upstream_id AS "upstreamId",
  (SELECT base_url FROM vacp_gateway_upstreams WHERE id=upstream_id) AS "baseUrl",
  upstream_model AS "upstreamModel",enabled,is_default AS "isDefault",
  context_window AS "contextWindow",max_output_tokens AS "maxOutputTokens",
  compaction_headroom_tokens AS "compactionHeadroomTokens",reasoning_efforts AS "reasoningEfforts",
  supports_image AS "supportsImage"`
const keyColumns = 'id,route_id AS "routeId",label,use_case AS "useCase",plugin_session_id IS NULL AS shared,prefix,rpm,created_at AS "createdAt",revoked_at AS "revokedAt"'
const activePluginKey = `(k.plugin_session_id IS NULL OR EXISTS (
  SELECT 1 FROM vacp_plugin_sessions s
  JOIN vacp_members m ON m.workspace_id=s.workspace_id AND m.user_id=s.user_id AND m.role<>'viewer'
  LEFT JOIN vacp_plugin_profiles p ON p.workspace_id=s.workspace_id AND p.plugin=s.plugin
  WHERE s.id=k.plugin_session_id AND s.workspace_id=k.workspace_id AND s.revoked_at IS NULL
    AND s.expires_at>now() AND (s.account_id IS NOT NULL OR (p.route_id=k.route_id AND p.rpm=k.rpm))
))`
type StoredUpstream = { id:string;workspace_id:string;base_url:string;secret_cipher:string }
type GatewayRoute = { id:string;workspace_id:string;alias:string;upstream_id:string;upstream_model:string;max_output_tokens:number }
  & Pick<StoredUpstream,'base_url'|'secret_cipher'>
type GatewayCall = GatewayRoute & { user_id:string|null; use_case:string }
type GatewayRequest = {headers:{authorization?:string}}
type GatewayReply = {raw:ServerResponse; code(status:number):GatewayReply; header(name:string,value:string):GatewayReply; send(body:unknown):unknown}

function masterKey(create: boolean) {
  return localEncryptionKey('VACP_GATEWAY_ENCRYPTION_KEY','.gateway-key',
    {env:'模型网关加密密钥配置无效',unavailable:'模型网关加密密钥不可用',create})
}

function secretField(value: unknown) {
  if (value === undefined || value === '') return
  if (typeof value !== 'string' || !/^[!-~]{1,4096}$/.test(value)) {
    throw new BadRequestException('上游 Key 须为不超过 4096 字符的单行文本')
  }
  return value
}

function modelLimits(body: unknown, defaults = false) {
  const input = body as Record<string, unknown> | null
  function tokens(key: string, label: string, min: number, fallback: number) {
    const value = defaults && input?.[key] === undefined ? fallback : input?.[key]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > 2147483647) {
      throw new BadRequestException(label + '须为不小于 ' + min + ' 的整数')
    }
    return value
  }
  const contextWindow = tokens('contextWindow','上下文窗口',2,32768)
  const maxOutputTokens = tokens('maxOutputTokens','最大输出',1,4096)
  const compactionHeadroomTokens = tokens('compactionHeadroomTokens','压缩预留',0,4096)
  if (maxOutputTokens + compactionHeadroomTokens >= contextWindow) {
    throw new BadRequestException('最大输出与压缩预留之和必须小于上下文窗口')
  }
  return [contextWindow,maxOutputTokens,compactionHeadroomTokens]
}

const thinkingLevels = ['off','minimal','low','medium','high','xhigh','max'] as const

function reasoningEfforts(body: unknown) {
  const values = (body as {reasoningEfforts?: unknown} | null)?.reasoningEfforts
  if (values === undefined) return null
  if (!Array.isArray(values) || values.length > thinkingLevels.length ||
    values.some(value => !thinkingLevels.includes(value)) || new Set(values).size !== values.length) {
    throw new BadRequestException('思考强度包含未知或重复的档位')
  }
  return thinkingLevels.filter(level => values.includes(level))
}

function imageInput(body: unknown, current = false) {
  const value = (body as { supportsImage?: unknown } | null)?.supportsImage
  if (value === undefined) return current
  if (typeof value !== 'boolean') throw new BadRequestException('无效的图片输入设置')
  return value
}

function binding(workspaceId:string,id:string,baseUrl:string) {
  return Buffer.from(JSON.stringify([workspaceId,id,baseUrl]))
}

function seal(secret:UpstreamSecret, workspaceId:string, id:string, baseUrl:string) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm',masterKey(true),nonce)
  cipher.setAAD(binding(workspaceId,id,baseUrl))
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(secret),'utf8'),cipher.final()])
  return ['v2',nonce.toString('base64url'),cipher.getAuthTag().toString('base64url'),encrypted.toString('base64url')].join('.')
}

function openSecret(route: StoredUpstream & {upstream_id?:string}): UpstreamSecret {
  const [version,nonce,tag,data] = route.secret_cipher.split('.')
  if ((version !== 'v1' && version !== 'v2') || !nonce || !tag || !data) throw Error('Invalid credential')
  const decipher = createDecipheriv('aes-256-gcm',masterKey(false),Buffer.from(nonce,'base64url'))
  decipher.setAAD(binding(route.workspace_id,route.upstream_id??route.id,route.base_url))
  decipher.setAuthTag(Buffer.from(tag,'base64url'))
  const value = Buffer.concat([decipher.update(Buffer.from(data,'base64url')),decipher.final()]).toString('utf8')
  return version === 'v1' ? { key: value } : JSON.parse(value) as UpstreamSecret
}

function modelAlias(body:unknown) {
  const alias = field(body,'alias',1,80)
  if (!/^[\w./:-]+$/.test(alias)) throw new BadRequestException('模型别名只支持字母、数字及常见分隔符')
  return alias
}

type StoredRoute = Omit<GatewayRoute,'base_url'|'secret_cipher'> & {context_window:number;compaction_headroom_tokens:number;supports_image:boolean}

async function changeRoute<T>(workspace:string,id:string,user:string,change:(db:PoolClient,route:StoredRoute)=>Promise<T>) {
  if (!uuid.test(id)) throw new NotFoundException()
  const db=await pool.connect()
  try {
    await db.query('BEGIN')
    const {rows:[current]}=await db.query<StoredRoute>(`
      SELECT r.* FROM vacp_gateway_routes r
      WHERE r.workspace_id=$1 AND r.id=$2 AND (
        EXISTS (SELECT 1 FROM vacp_members WHERE workspace_id=$1 AND user_id=$3 AND role IN ('owner','admin') FOR SHARE)
        OR EXISTS (SELECT 1 FROM vacp_users WHERE id=$3 AND platform_role='super_admin' FOR SHARE)
      )
      FOR UPDATE OF r
    `,[workspace,id,user])
    if (!current) throw new NotFoundException()
    const result=await change(db,current)
    await db.query('COMMIT')
    return result
  } catch(error) {
    await db.query('ROLLBACK')
    if ((error as {code?:string}).code==='23505') throw new ConflictException('模型别名已存在')
    throw error
  } finally { db.release() }
}

function editUpstream(current:StoredUpstream,rawUrl:string,key:string|undefined,clear:boolean) {
  const {baseUrl,secret}=configureUpstream(rawUrl,key)
  if (clear && (key || secret.basic)) throw new BadRequestException('填写新认证与清除认证请选择一种')
  const sameBase=baseUrl===current.base_url
  if (sameBase && !key && !clear && !secret.basic && !secret.search) return {baseUrl,cipher:current.secret_cipher}
  const stored=openSecret(current)
  const sameOrigin=new URL(baseUrl).origin===new URL(current.base_url).origin
  if (!sameOrigin && !clear && !key && !secret.basic && (stored.key || stored.basic)) {
    throw new BadRequestException('上游来源已变更，请填写新 Key、在 URL 中配置认证，或选择清除现有认证')
  }
  if (sameOrigin && !clear && !key && !secret.basic) {
    secret.key=stored.key
    secret.basic=stored.basic
  }
  if (sameBase && !secret.search) secret.search=stored.search
  if (sameBase && secret.search===stored.search && secret.key===stored.key && secret.basic===stored.basic) {
    return {baseUrl,cipher:current.secret_cipher}
  }
  return {baseUrl,cipher:seal(secret,current.workspace_id,current.id,baseUrl)}
}

function upstreamFields(body: unknown) {
  return configureUpstream(field(body,'baseUrl',8,1000),secretField((body as {upstreamKey?:unknown})?.upstreamKey))
}

// An old model editor must never rotate credentials used by other routes.
async function editLegacyConnection(db:PoolClient,route:StoredRoute,url:string|undefined,key:string|undefined,clear:boolean) {
  const {rows:[current]}=await db.query<StoredUpstream>(
    'SELECT * FROM vacp_gateway_upstreams WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[route.workspace_id,route.upstream_id])
  const {baseUrl,cipher}=editUpstream(current,url??current.base_url,key,clear)
  if (current.secret_cipher===cipher) return
  const other=await db.query('SELECT 1 FROM vacp_gateway_routes WHERE upstream_id=$1 AND id<>$2 LIMIT 1',[current.id,route.id])
  if (other.rowCount) throw new ConflictException('多个模型共用此连接，请在「平台 Key」中修改')
  await db.query('UPDATE vacp_gateway_upstreams SET base_url=$2,secret_cipher=$3 WHERE id=$1',[current.id,baseUrl,cipher])
}

type Manager = {userId:string;accountId?:string}

// Serialize imports and key changes per workspace, rechecking DSH revocation at write time.
async function manage<T>(workspace:string, manager:Manager, action:(db:PoolClient)=>Promise<T>) {
  return inTransaction(async db=>{
    const access=await db.query(`
      SELECT id FROM vacp_workspaces WHERE id=$1 AND vacp_can_manage_workspace($1,$2)
        AND ($3::uuid IS NULL OR EXISTS (
          SELECT 1 FROM vacp_plugin_accounts a JOIN vacp_members m ON m.user_id=a.user_id AND m.workspace_id=$1
          WHERE a.id=$3 AND a.user_id=$2 AND a.plugin='dsh' AND a.expires_at>now() AND m.role IN ('owner','admin')
            AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations r WHERE r.account_id=a.id AND r.workspace_id=$1)
        )) FOR NO KEY UPDATE
    `,[workspace,manager.userId,manager.accountId??null])
    if (!access.rowCount) throw new ForbiddenException()
    return action(db)
  })
}

async function listUpstreams(workspace:string) {
  const {rows}=await pool.query(`
    SELECT u.id,u.label,u.base_url AS "baseUrl",count(r.id)::int AS "modelCount",
      COALESCE(array_agg(r.alias ORDER BY r.alias) FILTER (WHERE r.id IS NOT NULL),'{}') AS aliases
    FROM vacp_gateway_upstreams u LEFT JOIN vacp_gateway_routes r ON r.workspace_id=u.workspace_id AND r.upstream_id=u.id
    WHERE u.workspace_id=$1 GROUP BY u.id ORDER BY u.label,u.id
  `,[workspace])
  return rows
}

async function getUpstream(workspace:string,id:string,db:PoolClient|typeof pool=pool) {
  if (!uuid.test(id)) throw new BadRequestException('请选择平台 Key')
  const {rows:[upstream]}=await db.query<StoredUpstream>(
    'SELECT id,workspace_id,base_url,secret_cipher FROM vacp_gateway_upstreams WHERE workspace_id=$1 AND id=$2',[workspace,id])
  if (!upstream) throw new NotFoundException('找不到该工作空间的平台 Key')
  return upstream
}

async function selectedUpstream(workspace:string,body:unknown,db:PoolClient|typeof pool=pool) {
  const input=body as {upstreamId?:unknown;sourceRouteId?:unknown}
  if (input?.upstreamId!==undefined) return getUpstream(workspace,field(body,'upstreamId',36,36),db)
  if (input?.sourceRouteId===undefined) return
  const source=field(body,'sourceRouteId',36,36)
  if (!uuid.test(source)) throw new BadRequestException('无效的上游模型来源')
  const {rows:[route]}=await db.query('SELECT upstream_id FROM vacp_gateway_routes WHERE workspace_id=$1 AND id=$2',[workspace,source])
  if (!route) throw new NotFoundException('找不到指定的上游模型来源')
  return getUpstream(workspace,route.upstream_id,db)
}

async function insertUpstream(db:PoolClient,workspace:string,label:string,body:unknown) {
  const id=randomUUID()
  const {baseUrl,secret}=upstreamFields(body)
  const {rowCount}=await db.query(`
    INSERT INTO vacp_gateway_upstreams(id,workspace_id,label,base_url,secret_cipher)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(workspace_id,label) DO NOTHING
  `,[id,workspace,label,baseUrl,seal(secret,workspace,id,baseUrl)])
  if (!rowCount) throw new ConflictException('平台 Key 名称已存在')
  return {id,label,baseUrl}
}

async function saveUpstream(workspace:string,manager:Manager,body:unknown,id?:string) {
  const label=field(body,'label',1,80)
  return manage(workspace,manager,async db=>{
    if (!id) return insertUpstream(db,workspace,label,body)
    const current=await getUpstream(workspace,id,db)
    const input=body as {upstreamKey?:unknown;clearUpstreamAuth?:unknown}
    const {baseUrl,cipher}=editUpstream(current,field(body,'baseUrl',8,1000),secretField(input.upstreamKey),input.clearUpstreamAuth===true)
    try {
      await db.query('UPDATE vacp_gateway_upstreams SET label=$3,base_url=$4,secret_cipher=$5 WHERE workspace_id=$1 AND id=$2',
        [workspace,id,label,baseUrl,cipher])
    } catch(error) {
      if ((error as {code?:string}).code==='23505') throw new ConflictException('平台 Key 名称已存在')
      throw error
    }
    return {id,label,baseUrl}
  })
}

async function removeUpstream(workspace:string,manager:Manager,id:string) {
  return manage(workspace,manager,async db=>{
    await getUpstream(workspace,id,db)
    try {
      await db.query('DELETE FROM vacp_gateway_upstreams WHERE workspace_id=$1 AND id=$2',[workspace,id])
    } catch(error) {
      if ((error as {code?:string}).code==='23503') throw new ConflictException('仍有模型使用此平台 Key，请先更换绑定')
      throw error
    }
    return {id}
  })
}

async function importRoutes(workspace:string,manager:Manager,body:unknown,batch:boolean) {
  const input=body as {models?:unknown;defaultAlias?:unknown} | null
  const models=batch ? input?.models : [body]
  if (!Array.isArray(models) || models.length<1 || models.length>50) throw new BadRequestException('每次可添加 1 至 50 个模型')
  const aliases=models.map(modelAlias)
  if (new Set(aliases).size!==aliases.length) throw new BadRequestException('网关模型名称不能重复')
  const defaultAlias=batch ? input?.defaultAlias : undefined
  if (defaultAlias!==undefined && (typeof defaultAlias!=='string'||!aliases.includes(defaultAlias))) {
    throw new BadRequestException('默认模型必须是本次添加的模型')
  }
  const limits=modelLimits(body,true)
  const efforts=reasoningEfforts(body)??[]
  const image=imageInput(body)
  return manage(workspace,manager,async db=>{
    // Older clients submit the connection inline. Store it once for the whole batch.
    const upstream=await selectedUpstream(workspace,body,db) ??
      await insertUpstream(db,workspace,aliases[0],body)
    const routes=[]
    for(const [index,model] of models.entries()) {
      const alias=aliases[index]
      const {rows:[route]}=await db.query(`
        INSERT INTO vacp_gateway_routes(id,workspace_id,alias,upstream_id,upstream_model,
          context_window,max_output_tokens,compaction_headroom_tokens,reasoning_efforts,supports_image)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT(workspace_id,alias) DO NOTHING RETURNING ${routeColumns}
      `,[randomUUID(),workspace,alias,upstream.id,field(model,'upstreamModel',1,200),...limits,efforts,image])
      if (!route) throw new ConflictException('无法添加模型「'+alias+'」，别名已存在')
      routes.push(route)
    }
    if (defaultAlias!==undefined) {
      await db.query('UPDATE vacp_gateway_routes SET is_default=false WHERE workspace_id=$1 AND is_default',[workspace])
      await db.query('UPDATE vacp_gateway_routes SET is_default=true WHERE workspace_id=$1 AND alias=$2',[workspace,defaultAlias])
    }
    return routes
  })
}

async function discoverModels(workspace:string,body:unknown) {
  const upstream=await selectedUpstream(workspace,body)
  const {baseUrl,secret}=upstream ? {baseUrl:upstream.base_url,secret:openSecret(upstream)} : upstreamFields(body)
  const {url,headers,dispatcher} = upstreamRequest(baseUrl,secret,'models')
  const stop = new AbortController()
  try {
    const request={headers,dispatcher,redirect:'error',
      signal:AbortSignal.any([stop.signal,AbortSignal.timeout(12000)])} as const
    const response = await fetch(url,request)
    if (!response.ok) throw new BadGatewayException('上游模型列表返回 HTTP '+response.status)
    if (!response.body) throw new BadGatewayException('上游模型列表为空')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let json = '', bytes = 0
    for (;;) {
      const {done,value} = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 1024*1024) throw new BadGatewayException('上游模型列表超过 1 MB')
      json += decoder.decode(value,{stream:true})
    }
    const data: unknown = JSON.parse(json+decoder.decode())?.data
    if (!Array.isArray(data)) throw new BadGatewayException('上游模型列表格式无效')
    const models = data.map((entry: {id?:unknown} | null) => entry?.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200 &&
        id === id.trim() && !/[\u0000-\u001f\u007f]/u.test(id))
    return { models: [...new Set(models)].sort() }
  } catch (error) {
    if (error instanceof BadGatewayException) throw error
    throw new BadGatewayException(error instanceof SyntaxError ? '上游模型列表格式无效' : '无法读取上游模型列表，请检查地址、认证和网络')
  } finally {
    stop.abort()
  }
}

@Controller('api/v1/agent-plugin-auth/account/workspaces/:workspaceId/model-gateway')
export class AgentPluginModelsController {
  private async manager(req:PluginRequest,workspaceId:string) {
    const hash = accountHash(req)
    if (!uuid.test(workspaceId)) throw new NotFoundException()
    const {rows:[account]} = await pool.query<{id:string;userId:string}>(`
      SELECT a.id,a.user_id AS "userId"
      FROM vacp_plugin_accounts a JOIN vacp_members m ON m.user_id=a.user_id AND m.workspace_id=$1
      WHERE a.token_hash=$2 AND a.plugin='dsh' AND a.expires_at>now() AND m.role IN ('owner','admin')
        AND NOT EXISTS (
          SELECT 1 FROM vacp_plugin_workspace_revocations r WHERE r.account_id=a.id AND r.workspace_id=$1
        )
    `,[workspaceId,hash])
    if (!account) throw new ForbiddenException('仅工作空间所有者或管理员可以配置网关模型')
    return {accountId:account.id,userId:account.userId}
  }

  @Get('upstreams')
  @Header('Cache-Control','no-store')
  async upstreams(@Req() req:PluginRequest,@Param('workspaceId') workspace:string) {
    await this.manager(req,workspace)
    return {upstreams:await listUpstreams(workspace)}
  }

  @Post('routes')
  @Header('Cache-Control','no-store')
  async create(@Req() req:PluginRequest,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    const [{id,alias}]=await importRoutes(workspace,await this.manager(req,workspace),body,false)
    return {id,alias}
  }

  @Post('upstreams')
  async addUpstream(@Req() req:PluginRequest,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    return saveUpstream(workspace,await this.manager(req,workspace),body)
  }

  @Patch('upstreams/:id')
  async editUpstream(@Req() req:PluginRequest,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    return saveUpstream(workspace,await this.manager(req,workspace),body,id)
  }

  @Delete('upstreams/:id')
  async deleteUpstream(@Req() req:PluginRequest,@Param('workspaceId') workspace:string,@Param('id') id:string) {
    return removeUpstream(workspace,await this.manager(req,workspace),id)
  }

  @Post('upstream-models')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async discover(@Req() req:PluginRequest,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    await this.manager(req,workspace)
    field(body,'upstreamId',36,36)
    return discoverModels(workspace,body)
  }

  @Post('routes/batch')
  async createBatch(@Req() req:PluginRequest,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    const routes=await importRoutes(workspace,await this.manager(req,workspace),body,true)
    return {count:routes.length}
  }
}

@Controller('api/v1/workspaces/:workspaceId/model-gateway')
export class ModelGatewayAdminController {
  @Post('upstreams')
  async addUpstream(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    return saveUpstream(workspace,{userId:(await requireWorkspaceAccess(req,workspace,true)).id},body)
  }

  @Patch('upstreams/:id')
  async editUpstream(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    return saveUpstream(workspace,{userId:(await requireWorkspaceAccess(req,workspace,true)).id},body,id)
  }

  @Delete('upstreams/:id')
  async deleteUpstream(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Param('id') id:string) {
    return removeUpstream(workspace,{userId:(await requireWorkspaceAccess(req,workspace,true)).id},id)
  }

  @Post('upstream-models')
  @HttpCode(200)
  @Header('Cache-Control','no-store')
  async discover(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    await requireWorkspaceAccess(req,workspace,true)
    return discoverModels(workspace,body)
  }

  @Post('routes/batch')
  async createBatch(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Body() body:unknown) {
    const routes=await importRoutes(workspace,{userId:(await requireWorkspaceAccess(req,workspace,true)).id},body,true)
    return {count:routes.length}
  }

  @Get()
  @Header('Cache-Control','no-store')
  async list(@Req() req:WorkspaceRequest,@Param('workspaceId') workspaceId:string) {
    await requireWorkspaceAccess(req,workspaceId,true)
    const [routes,keys,upstreams] = await Promise.all([
      pool.query(`SELECT ${routeColumns} FROM vacp_gateway_routes WHERE workspace_id=$1 ORDER BY alias`,[workspaceId]),
      pool.query(`SELECT ${keyColumns} FROM vacp_gateway_keys WHERE workspace_id=$1 ORDER BY created_at DESC,id`,[workspaceId]),
      listUpstreams(workspaceId),
    ])
    return {routes:routes.rows,keys:keys.rows,upstreams}
  }

  @Put('default')
  @HttpCode(204)
  async setDefault(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Body() body?:{routeId?:unknown}) {
    const user=await requireWorkspaceAccess(req,workspace,true)
    const routeId=body?.routeId
    if (routeId!==null && (typeof routeId!=='string' || !uuid.test(routeId))) throw new BadRequestException('无效的模型')
    const db=await pool.connect()
    try {
      await db.query('BEGIN')
      const access=await db.query(`
        SELECT w.id FROM vacp_workspaces w
        WHERE w.id=$1 AND (
          EXISTS (SELECT 1 FROM vacp_members WHERE workspace_id=$1 AND user_id=$2 AND role IN ('owner','admin') FOR SHARE)
          OR EXISTS (SELECT 1 FROM vacp_users WHERE id=$2 AND platform_role='super_admin' FOR SHARE)
        ) FOR NO KEY UPDATE OF w
      `,[workspace,user.id])
      if (!access.rowCount) throw new ForbiddenException()
      if (routeId!==null) {
        const candidate=await db.query('SELECT id FROM vacp_gateway_routes WHERE workspace_id=$1 AND id=$2 AND enabled FOR UPDATE',[workspace,routeId])
        if (!candidate.rowCount) throw new NotFoundException('模型不存在或已停用')
      }
      await db.query('UPDATE vacp_gateway_routes SET is_default=false WHERE workspace_id=$1 AND is_default',[workspace])
      if (routeId!==null) await db.query('UPDATE vacp_gateway_routes SET is_default=true WHERE workspace_id=$1 AND id=$2',[workspace,routeId])
      await db.query('COMMIT')
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally { db.release() }
  }

  @Get('usage')
  @Header('Cache-Control','private, no-store')
  async usage(@Req() req:WorkspaceRequest,@Param('workspaceId') workspaceId:string,
    @Query('days') days = '7',@Query('model') model?:string) {
    await requireWorkspaceAccess(req,workspaceId,true)
    if (!['1','7','30'].includes(days) || (model !== undefined &&
      (typeof model !== 'string' || !/^[\w./:-]{1,80}$/.test(model)))) {
      throw new BadRequestException('统计筛选条件无效')
    }
    return gatewayUsage(workspaceId,Number(days)*24,model ?? null)
  }

  @Post('routes')
  async create(@Req() req:WorkspaceRequest,@Param('workspaceId') workspaceId:string,@Body() body:unknown) {
    const user = await requireWorkspaceAccess(req,workspaceId,true)
    return (await importRoutes(workspaceId,{userId:user.id},body,false))[0]
  }

  @Post('routes/:id/test')
  @HttpCode(200)
  async testRoute(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Param('id') id:string) {
    await requireWorkspaceAccess(req,workspace,true)
    if (!uuid.test(id)) throw new NotFoundException()
    const {rows:[route]}=await pool.query<GatewayRoute>(`
      SELECT r.*,u.base_url,u.secret_cipher FROM vacp_gateway_routes r
      JOIN vacp_gateway_upstreams u ON u.id=r.upstream_id AND u.workspace_id=r.workspace_id
      WHERE r.workspace_id=$1 AND r.id=$2`,[workspace,id])
    if (!route) throw new NotFoundException()
    const secret=openSecret(route)
    const run=(stream:boolean)=>probeModel(route.base_url,secret,route.upstream_model,route.max_output_tokens,stream)
    const plain=await run(false)
    const streaming=await run(true)
    return {plain,streaming}
  }

  @Patch('routes/:id/limits')
  async updateLimits(@Req() req:WorkspaceRequest,@Param('workspaceId') workspaceId:string,@Param('id') id:string,@Body() body:unknown) {
    const user = await requireWorkspaceAccess(req,workspaceId,true)
    if (!uuid.test(id)) throw new NotFoundException()
    const limits = modelLimits(body)
    const efforts = reasoningEfforts(body)
    const {rows:[route]} = await pool.query(`
      UPDATE vacp_gateway_routes SET context_window=$4,max_output_tokens=$5,compaction_headroom_tokens=$6,
        reasoning_efforts=COALESCE($7::text[],reasoning_efforts)
      WHERE workspace_id=$1 AND id=$2 AND vacp_can_manage_workspace($1,$3) RETURNING ${routeColumns}
    `,[workspaceId,id,user.id,...limits,efforts])
    if (!route) throw new NotFoundException()
    return route
  }

  @Patch('routes/:id')
  @Header('Cache-Control','no-store')
  async edit(@Req() req:WorkspaceRequest,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    const user=await requireWorkspaceAccess(req,workspace,true)
    const alias=modelAlias(body)
    const model=field(body,'upstreamModel',1,200)
    const input=body as Record<string,unknown>
    const key=secretField(input.upstreamKey)
    const clear=input.clearUpstreamAuth??false
    if (typeof clear!=='boolean') throw new BadRequestException('无效的上游认证设置')
    const efforts=reasoningEfforts(body)
    return changeRoute(workspace,id,user.id,async(db,current)=>{
      const limits=modelLimits({contextWindow:current.context_window,maxOutputTokens:current.max_output_tokens,
        compactionHeadroomTokens:current.compaction_headroom_tokens,...input})
      let upstreamId=current.upstream_id
      if (input.upstreamId!==undefined) {
        upstreamId=(await getUpstream(workspace,field(body,'upstreamId',36,36),db)).id
      } else if (input.baseUrl!==undefined) {
        await editLegacyConnection(db,current,field(body,'baseUrl',8,1000),key,clear)
      }
      const {rows:[route]}=await db.query(`
        UPDATE vacp_gateway_routes SET alias=$3,upstream_id=$4,upstream_model=$5,
          context_window=$6,max_output_tokens=$7,compaction_headroom_tokens=$8,
          reasoning_efforts=COALESCE($9::text[],reasoning_efforts),supports_image=$10
        WHERE workspace_id=$1 AND id=$2 RETURNING ${routeColumns}
      `,[workspace,id,alias,upstreamId,model,...limits,efforts,imageInput(body,current.supports_image)])
      return route
    })
  }

  @Put('routes/:id')
  async update(@Req() req:WorkspaceRequest,@Param('workspaceId') workspaceId:string,@Param('id') id:string,@Body() body:unknown) {
    const user = await requireWorkspaceAccess(req,workspaceId,true)
    const input = body as {enabled?:unknown;upstreamKey?:unknown} | null
    if (typeof input?.enabled !== 'boolean') throw new BadRequestException('无效启用状态')
    return changeRoute(workspaceId,id,user.id,async(db,current)=>{
      if (input.upstreamKey!==undefined) {
        const key=secretField(input.upstreamKey)
        if (!key) throw new BadRequestException('请输入新的上游 Key')
        await editLegacyConnection(db,current,undefined,key,false)
      }
      const {rows:[route]}=await db.query(`
        UPDATE vacp_gateway_routes SET enabled=$3,is_default=is_default AND $3
        WHERE workspace_id=$1 AND id=$2 RETURNING ${routeColumns}
      `,[workspaceId,id,input.enabled])
      return route
    })
  }

  // Older consoles can still submit the former management forms. Only the
  // plugin session lifecycle may provision or invalidate its own credentials.
  @All(['keys','keys/:id/use-case','keys/:id/revoke'])
  async readOnlyKeys(@Req() req:WorkspaceRequest,@Param('workspaceId') workspaceId:string) {
    await requireWorkspaceAccess(req,workspaceId,true)
    throw new ForbiddenException('网关 Key 仅供查看')
  }
}

function gatewayCredential(req: GatewayRequest) {
  const match = /^Bearer (vacp_(gw|plugin)_[\w-]{43})$/.exec(req.headers.authorization ?? '')
  return match ? { hash: digest(match[1]), plugin: match[2] === 'plugin' } : null
}

const workspaceSession = `
  SELECT s.workspace_id,s.user_id,s.plugin
  FROM vacp_plugin_sessions s
  JOIN vacp_members m ON m.workspace_id=s.workspace_id AND m.user_id=s.user_id AND m.role<>'viewer'
  WHERE s.token_hash=$1 AND s.account_id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at>now()
`
const workspacePluginRpm = 60
// Chat and session analysis share a workspace member's allowance. The caller's
// candidate CTE must already have verified the membership and enabled route.
const admitWorkspaceMember = `
  INSERT INTO vacp_gateway_plugin_rate AS rate(workspace_id,user_id,minute_bucket,minute_count)
  SELECT workspace_id,user_id,date_trunc('minute',statement_timestamp()),1 FROM candidate
  ON CONFLICT(workspace_id,user_id) DO UPDATE
  SET minute_bucket=EXCLUDED.minute_bucket,
    minute_count=CASE WHEN rate.minute_bucket=EXCLUDED.minute_bucket THEN rate.minute_count+1 ELSE 1 END
  WHERE rate.minute_bucket<EXCLUDED.minute_bucket OR
    (rate.minute_bucket=EXCLUDED.minute_bucket AND rate.minute_count<$3)
  RETURNING workspace_id,user_id
`

const analysisRoute = `
  SELECT r.id,r.workspace_id,r.alias,r.upstream_id,r.upstream_model,r.max_output_tokens,m.user_id
  FROM vacp_gateway_routes r
  JOIN vacp_members m ON m.workspace_id=r.workspace_id AND m.user_id=$2 AND m.role<>'viewer'
  WHERE r.workspace_id=$1 AND r.enabled
  ORDER BY r.is_default DESC,r.alias LIMIT 1
`
const runningAnalyses = new Set<string>()

export async function analysisModel(workspace:string,userId:string) {
  const {rows:[route]}=await pool.query<{id:string;alias:string}>(
    `SELECT id,alias FROM (${analysisRoute}) r`, [workspace,userId])
  return route ?? null
}

export async function runAnalysisModel(workspace:string,userId:string,routeId:string,
  messages:{role:'system'|'user';content:string}[]):Promise<string> {
  if (!uuid.test(routeId)) throw new BadRequestException('提炼模型无效')
  if (!messages.length || Buffer.byteLength(JSON.stringify(messages)) > 96*1024)
    throw new BadRequestException('提炼内容为空或过长，请调整会话范围')
  const key=(workspace+'/'+userId).toLowerCase()
  if (runningAnalyses.has(key)) throw new HttpException('已有提炼任务进行中，请稍后再试',429)
  runningAnalyses.add(key)
  try {
    // Never silently switch to a different route after the user saw the preview.
    const {rows:[result]}=await pool.query<{available:boolean;route:GatewayCall|null}>(`
      WITH candidate AS (
        SELECT r.*,u.base_url,u.secret_cipher,'会话提炼' AS use_case FROM (${analysisRoute}) r
        JOIN vacp_gateway_upstreams u ON u.id=r.upstream_id AND u.workspace_id=r.workspace_id
        WHERE r.id=$4
      ), admitted AS (${admitWorkspaceMember})
      SELECT EXISTS(SELECT 1 FROM candidate) AS available,
        (SELECT to_jsonb(c) FROM candidate c JOIN admitted a USING(workspace_id,user_id)) AS route
    `,[workspace,userId,workspacePluginRpm,routeId])
    if (!result.available) throw new ForbiddenException('提炼模型或权限已变更，请刷新后重试')
    if (!result.route) throw new HttpException('工作空间成员调用过于频繁，请稍后再试',429)
    return await completeAnalysis(result.route,messages)
  } finally { runningAnalyses.delete(key) }
}

async function completeAnalysis(route:GatewayCall,messages:{role:'system'|'user';content:string}[]) {
  const started=new Date()
  const stop=new AbortController()
  const signal=AbortSignal.any([stop.signal,AbortSignal.timeout(90_000)])
  let failed=true
  let tokens:ReturnType<typeof gatewayTokens>
  try {
    const {url,headers,dispatcher}=upstreamRequest(route.base_url,openSecret(route))
    const request={method:'POST',redirect:'error',headers,dispatcher,signal,body:JSON.stringify({
      model:route.upstream_model,messages,stream:false,max_tokens:Math.min(route.max_output_tokens,4096),
    })} as const
    const response=await fetch(url,request)
    if (response.status===429) throw new HttpException('提炼模型限流或额度不足，请稍后再试',429)
    if (!response.ok) {
      if (response.status<500 && await contextLimitError(response))
        throw new BadRequestException('超出模型上下文限制，请缩小会话范围')
      throw new BadGatewayException('提炼模型请求失败，请检查模型配置')
    }
    if (!response.body || response.headers.get('content-type')?.split(';')[0]!=='application/json')
      throw new BadGatewayException('提炼模型未返回 JSON 响应')
    const chunks:Uint8Array[]=[]
    let bytes=0
    for await (const chunk of response.body) {
      bytes+=chunk.byteLength
      if (bytes>512*1024) throw new BadGatewayException('提炼模型响应过大')
      chunks.push(chunk)
    }
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'))
    tokens=gatewayTokens(body?.usage)
    const choice=body?.choices?.[0]
    const content=choice?.message?.content
    if (choice?.finish_reason==='length') throw new BadGatewayException('模型输出被截断，请缩小范围或调整模型输出上限')
    if (body?.error || typeof content!=='string' || !content.trim())
      throw new BadGatewayException('提炼模型未返回有效正文')
    failed=false
    return content
  } catch (error) {
    if (error instanceof HttpException) throw error
    throw new BadGatewayException(signal.aborted?'提炼模型响应超时':'提炼模型连接失败或响应无效')
  } finally {
    stop.abort()
    await recordGatewayUsage(route,started,failed,false,tokens)
  }
}

function sendError(res:GatewayReply,status:number,message:string,code:string) {
  return res.code(status).send({error:{message,type:status===429?'rate_limit_error':'invalid_request_error',code}})
}

@Controller('v1')
export class ModelGatewayController {
  @Get('models')
  async models(@Req() req:GatewayRequest,@Res() res:GatewayReply) {
    const auth = gatewayCredential(req)
    if (!auth) return sendError(res,401,'Invalid gateway API key','invalid_api_key')
    if (auth.plugin) {
      const {rows:[result]} = await pool.query(`
        SELECT ARRAY(SELECT alias FROM vacp_gateway_routes r
          WHERE r.workspace_id=s.workspace_id AND r.enabled ORDER BY alias) AS aliases
        FROM (${workspaceSession}) s
      `,[auth.hash])
      if (!result) return sendError(res,401,'Invalid workspace session','invalid_api_key')
      return res.header('Cache-Control','no-store').send({
        object:'list',data:result.aliases.map((id:string)=>({id,object:'model',owned_by:'vacp'})),
      })
    }
    const {rows:[route]} = await pool.query(`
      SELECT r.alias,k.revoked_at,r.enabled FROM vacp_gateway_keys k
      JOIN vacp_gateway_routes r ON r.id=k.route_id WHERE k.token_hash=$1 AND ${activePluginKey}
    `,[auth.hash])
    if (!route || route.revoked_at) return sendError(res,401,'Invalid gateway API key','invalid_api_key')
    return res.header('Cache-Control','no-store').send({
      object:'list',data:route.enabled?[{id:route.alias,object:'model',owned_by:'vacp'}]:[],
    })
  }

  @Post('chat/completions')
  @HttpCode(200)
  async chat(@Req() req:GatewayRequest,@Res() res:GatewayReply,@Body() body:unknown) {
    const auth = gatewayCredential(req)
    if (!auth) return sendError(res,401,'Invalid gateway API key','invalid_api_key')
    const input = body as {model?:unknown;messages?:unknown;stream?:unknown;max_tokens?:unknown;max_completion_tokens?:unknown} | null
    if (typeof input?.model !== 'string' || !Array.isArray(input.messages) || !input.messages.length ||
      (input.stream !== undefined && typeof input.stream !== 'boolean')) {
      return sendError(res,400,'model and messages are required','invalid_request')
    }
    const requestedOutput = input.max_completion_tokens ?? input.max_tokens
    if (requestedOutput !== undefined && requestedOutput !== null &&
      (typeof requestedOutput !== 'number' || !Number.isSafeInteger(requestedOutput) || requestedOutput < 1)) {
      return sendError(res,400,'Output token limit must be a positive integer','invalid_request')
    }

    let route:GatewayCall | undefined
    if (auth.plugin) {
      const {rows:[result]} = await pool.query<{valid:boolean;available:boolean;route:GatewayCall|null}>(`
        WITH session AS (${workspaceSession}), candidate AS (
          SELECT r.id,r.workspace_id,r.alias,r.upstream_id,u.base_url,r.upstream_model,u.secret_cipher,r.max_output_tokens,s.user_id,
            CASE s.plugin WHEN 'dsh' THEN 'DeepSeek Harness' WHEN 'va-harness' THEN 'Vector Agent Harness' ELSE 'OpenCode' END AS use_case
          FROM session s JOIN vacp_gateway_routes r ON r.workspace_id=s.workspace_id
          JOIN vacp_gateway_upstreams u ON u.id=r.upstream_id AND u.workspace_id=r.workspace_id
          WHERE r.enabled AND r.alias=$2
        ), admitted AS (${admitWorkspaceMember})
        SELECT EXISTS(SELECT 1 FROM session) AS valid,EXISTS(SELECT 1 FROM candidate) AS available,
          (SELECT to_jsonb(c) FROM candidate c JOIN admitted a USING(workspace_id,user_id)) AS route
      `,[auth.hash,input.model,workspacePluginRpm])
      if (!result.valid) return sendError(res,401,'Invalid workspace session','invalid_api_key')
      if (!result.available) return sendError(res,404,'Model not available in this workspace','model_not_found')
      route=result.route ?? undefined
      if (!route) return sendError(res.header('Retry-After',String(60-new Date().getUTCSeconds())),429,'Workspace member rate limit reached','rate_limit_exceeded')
    } else {
      const {rows:[keyRoute]} = await pool.query<GatewayCall>(`
        UPDATE vacp_gateway_keys k SET minute_bucket=date_trunc('minute',now()),
          minute_count=CASE WHEN k.minute_bucket=date_trunc('minute',now()) THEN k.minute_count+1 ELSE 1 END
        FROM vacp_gateway_routes r JOIN vacp_gateway_upstreams u ON u.id=r.upstream_id AND u.workspace_id=r.workspace_id
        WHERE r.id=k.route_id AND k.token_hash=$1 AND k.revoked_at IS NULL AND r.enabled AND r.alias=$2
          AND ${activePluginKey}
          AND (k.minute_bucket IS DISTINCT FROM date_trunc('minute',now()) OR k.minute_count<k.rpm)
        RETURNING r.id,r.workspace_id,r.alias,r.upstream_id,u.base_url,r.upstream_model,u.secret_cipher,r.max_output_tokens,
          (SELECT s.user_id FROM vacp_plugin_sessions s WHERE s.id=k.plugin_session_id) AS user_id,
          CASE (SELECT s.plugin FROM vacp_plugin_sessions s WHERE s.id=k.plugin_session_id)
            WHEN 'dsh' THEN 'DeepSeek Harness' WHEN 'opencode' THEN 'OpenCode'
            ELSE COALESCE(k.use_case,k.label) END AS use_case
      `,[auth.hash,input.model])
      if (!keyRoute) {
        const {rows:[diagnosis]} = await pool.query(`
          SELECT k.revoked_at,r.enabled,r.alias FROM vacp_gateway_keys k
          JOIN vacp_gateway_routes r ON r.id=k.route_id WHERE k.token_hash=$1 AND ${activePluginKey}
        `,[auth.hash])
        if (!diagnosis || diagnosis.revoked_at) return sendError(res,401,'Invalid gateway API key','invalid_api_key')
        if (!diagnosis.enabled || diagnosis.alias !== input.model) return sendError(res,404,'Model not available for this key','model_not_found')
        return sendError(res.header('Retry-After',String(60-new Date().getUTCSeconds())),429,'Workspace API key rate limit reached','rate_limit_exceeded')
      }
      route=keyRoute
    }

    const closed = new AbortController()
    const relay = trackGatewayUsage(res.raw,route,closed)
    if (closed.signal.aborted) return
    let stage = 'configuration'
    try {
      const {url, headers, dispatcher} = upstreamRequest(route.base_url, openSecret(route))
      const {max_tokens, max_completion_tokens, ...upstreamInput} = input
      const cap = Math.min(typeof requestedOutput === 'number' ? requestedOutput : route.max_output_tokens, route.max_output_tokens)
      const outputField = max_completion_tokens != null ? 'max_completion_tokens' : 'max_tokens'
      const request = {
        method:'POST',redirect:'error',
        headers,dispatcher,
        body:JSON.stringify({...upstreamInput,model:route.upstream_model,[outputField]:cap}),
        signal:AbortSignal.any([closed.signal,AbortSignal.timeout(120000)]),
      } as const
      stage = 'request'
      const upstream = await fetch(url,request)
      stage = 'response'
      if (!upstream.ok || !upstream.body) {
        const rejected = upstream.status>=400 && upstream.status<500 && upstream.status!==429
        const contextExceeded = rejected && await contextLimitError(upstream)
        if (!rejected) void upstream.body?.cancel().catch(() => {})
        gatewayLogger.warn(`route=${route.id} upstream_status=${upstream.status} context_limit=${contextExceeded}`)
        if (upstream.status===429)
          return sendError(res,429,'Upstream provider rate limit reached','upstream_rate_limit')
        if (rejected) {
          return sendError(res,upstream.status,
            contextExceeded ? 'Upstream maximum context length exceeded' : `Upstream rejected the request with HTTP ${upstream.status}`,
            contextExceeded ? 'context_length_exceeded' : 'upstream_rejected')
        }
        return sendError(res,502,'Upstream model request failed','upstream_error')
      }
      const contentType = upstream.headers.get('content-type')?.split(';')[0]
      const expected = input.stream ? 'text/event-stream' : 'application/json'
      if (contentType !== expected) {
        await upstream.body.cancel()
        gatewayLogger.warn(`route=${route.id} upstream_response_format=unexpected`)
        return sendError(res,502,'Unexpected upstream response format','upstream_format')
      }
      return res.header('Content-Type',expected).header('Cache-Control','no-store')
        .header('X-Accel-Buffering','no').send(Readable.from(relay(upstream.body,input.stream === true)))
    } catch (error) {
      if (closed.signal.aborted) return
      gatewayLogger.warn(`route=${route.id} stage=${stage} error=${upstreamErrorCode(error)}`)
      return sendError(res,502,'Unable to reach the configured model','upstream_error')
    }
  }
}
