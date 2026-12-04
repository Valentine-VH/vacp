import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, Param, Post, Req } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { fromBuffer, type Entry } from 'yauzl'
import { pool } from './database.js'
import { field } from './identity.js'
import { requireWorkspaceAccess, type WorkspaceRequest } from './workspace-access.js'
import { queueSkillInstallation } from './skill-installation.js'

const ZIP_LIMIT = 512 * 1024
const DOC_LIMIT = 64000
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const safeCoordinate = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/
export type SkillOrigin = { kind: 'skillhub' | 'clawhub' | 'zip'; label: string; url?: string; version?: string; license?: string; digest: string }
type Import = { name: string; description: string; content: string; origin: SkillOrigin; omitted: number }

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}
function text(value: unknown): string { return typeof value === 'string' ? value : '' }

function matchesSkillHubNamespace(value:unknown,namespace:string,slug:string) {
  const info = object(value)
  const publicSlug = text(info.publicSlug)
  return text(info.handle).toLowerCase()===namespace.toLowerCase() && (!publicSlug || publicSlug===slug)
}

function document(bytes: Buffer) {
  if (!bytes.length || bytes.length > DOC_LIMIT) throw new BadRequestException('SKILL.md 大小必须在 1–64000 字节之间')
  let content: string
  try { content = new TextDecoder('utf-8', { fatal:true,ignoreBOM:true }).decode(bytes) }
  catch { throw new BadRequestException('SKILL.md 必须为 UTF-8 文本') }
  if (!content.trim() || Array.from(content).some(char => char.charCodeAt(0) < 32 && !'\t\r\n'.includes(char))) {
    throw new BadRequestException('SKILL.md 为空或包含无效控制字符')
  }
  return content
}

class UpstreamHttpFailure extends Error {
  constructor(readonly status:number,readonly retryAfter:string|null) {
    super('Upstream HTTP '+status)
  }
}

async function readOnce(url:URL,limit:number,allowSkillHubStorage:boolean,signal:AbortSignal) {
  let response = await fetch(url,{redirect:'manual',signal})
  if (response.status===302 && allowSkillHubStorage) {
    const location=response.headers.get('location')
    await response.body?.cancel()
    if (!location) throw new Error('missing redirect')
    const next=new URL(location)
    if (next.protocol!=='https:' || next.username || next.password || next.port ||
      !/^skillhub-1388575217\.cos(?:\.[a-z0-9-]+)?\.myqcloud\.com$/.test(next.hostname)) throw new Error('invalid redirect')
    response=await fetch(next,{redirect:'error',signal})
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new UpstreamHttpFailure(response.status,response.headers.get('retry-after'))
  }
  const reader=response.body.getReader()
  try {
    const chunks:Uint8Array[]=[]
    let size=0
    for (;;) {
      const chunk=await reader.read()
      if (chunk.done) return Buffer.concat(chunks,size)
      size+=chunk.value.length
      if (size>limit) throw new BadRequestException('上游内容大小超限')
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel().catch(()=>undefined)
    reader.releaseLock()
  }
}

function retryDelay(error:UpstreamHttpFailure) {
  const header=error.retryAfter
  const milliseconds=header && /^\d+$/.test(header) ? Number(header)*1000 : Date.parse(header??'')-Date.now()
  return Number.isFinite(milliseconds) ? Math.max(0,milliseconds) : error.status===429 ? 1000 : 250
}

async function readResponse(url:URL,limit:number,stage:string,allowSkillHubStorage=false) {
  const source=url.hostname==='api.skillhub.cn'?'SkillHub':'ClawHub'
  const budget=AbortSignal.timeout(12_000)
  for (let attempt=0;;attempt++) {
    try {
      return await readOnce(url,limit,allowSkillHubStorage,AbortSignal.any([budget,AbortSignal.timeout(6000)]))
    } catch (error) {
      if (error instanceof BadRequestException) throw error
      let wait:number|undefined
      let detail='连接失败'
      if (error instanceof UpstreamHttpFailure) {
        if ([401,403,404].includes(error.status)) throw new BadRequestException(source+' 的'+stage+'未开放，或需要授权')
        detail=error.status===429?'请求过于频繁':'上游返回 '+error.status
        if (error.status===429 || error.status>=500) wait=retryDelay(error)
      } else if (error instanceof Error && error.name==='TimeoutError') {
        detail='请求超时'
        wait=250
      } else if (error instanceof TypeError) {
        wait=250
      }
      if (attempt===0 && !budget.aborted && wait!==undefined && wait<=2000) {
        await delay(wait,undefined,{signal:budget}).catch(()=>undefined)
        if (!budget.aborted) continue
      }
      throw new BadGatewayException(source+' 读取'+stage+'失败（'+detail+'），请稍后重试')
    }
  }
}

async function json(url:URL,stage:string) {
  try { return object(JSON.parse((await readResponse(url,256*1024,stage)).toString('utf8'))) }
  catch (error) {
    if (error instanceof SyntaxError) throw new BadGatewayException('上游技能信息格式异常')
    throw error
  }
}

async function externalHead(body: unknown) {
  const kind = field(body,'source',7,8)
  if (kind !== 'skillhub' && kind !== 'clawhub') throw new BadRequestException('未知技能来源')
  const owner = field(body,'owner',1,100)
  const slug = field(body,'slug',1,100)
  const requestedVersion = text(object(body).version)
  if (![owner,slug].every(value => safeCoordinate.test(value)) ||
      (requestedVersion && !safeCoordinate.test(requestedVersion))) throw new BadRequestException('无效的技能来源坐标')
  const skillHub = kind === 'skillhub'
  const host = skillHub ? 'https://api.skillhub.cn' : 'https://clawhub.ai'
  const endpoint = new URL('/api/v1/skills/' + encodeURIComponent(slug), host)
  endpoint.searchParams.set(skillHub ? 'namespace' : 'ownerHandle',owner)
  const info = await json(endpoint,'技能详情')
  const metadata = object(info.skill)
  const matchesPublisher = skillHub ? matchesSkillHubNamespace(info.namespace,owner,slug)
    : text(object(info.owner).handle).toLowerCase()===owner.toLowerCase()
  if (!matchesPublisher || metadata.slug !== slug) {
    throw new BadRequestException(skillHub ? 'SkillHub 返回的命名空间或技能标识与所选条目不一致'
      : 'ClawHub 返回的作者或技能标识与所选条目不一致')
  }
  const latestVersion = text(object(info.latestVersion).version)
  return {kind,owner,slug,skillHub,host,endpoint,metadata,latestVersion,requestedVersion} as const
}

export function externalCoordinates(origin:SkillOrigin|null) {
  if (!origin || origin.kind==='zip') throw new BadRequestException('此技能没有可检测的市场来源')
  const [owner,slug,...rest] = origin.label.split('/')
  if (rest.length || !owner || !slug) throw new BadRequestException('市场来源坐标无效')
  return {source:origin.kind,owner,slug}
}

export async function detectExternalVersion(origin:SkillOrigin|null) {
  const {latestVersion} = await externalHead(externalCoordinates(origin))
  if (!safeCoordinate.test(latestVersion)) throw new BadRequestException('该技能没有可验证的市场版本')
  return latestVersion
}

export async function external(body:unknown, requireLatest=false):Promise<Import> {
  const {kind,owner,slug,skillHub,host,endpoint,metadata,latestVersion,requestedVersion}=await externalHead(body)
  if (requireLatest && requestedVersion!==latestVersion) throw new ConflictException('市场版本已变化，请重新检测')
  const version = requestedVersion || latestVersion
  if (!safeCoordinate.test(version)) throw new BadRequestException('该技能没有可验证的版本')
  const versionUrl = new URL(endpoint)
  versionUrl.pathname += skillHub ? '/files' : '/versions/' + encodeURIComponent(version)
  if (skillHub) versionUrl.searchParams.set('version',version)
  const exact = await json(versionUrl,'版本清单')
  const selected = skillHub ? exact : object(exact.version)
  if (skillHub && !matchesSkillHubNamespace(exact.namespace,owner,slug)) {
    throw new BadRequestException('SkillHub 版本文件清单与所选命名空间不一致')
  }
  if (selected.version !== version || !Array.isArray(selected.files)) throw new BadRequestException('无法确认准确的上游版本')
  const entries = selected.files.map(object)
  const entry = entries.find(item => item.path === 'SKILL.md')
  if (!entry || !/^[a-f0-9]{64}$/i.test(text(entry.sha256))) throw new BadRequestException('该版本没有可验证的根目录 SKILL.md')
  const fileUrl = new URL(endpoint)
  fileUrl.pathname += '/file'
  fileUrl.searchParams.set('path','SKILL.md')
  fileUrl.searchParams.set('version',version)
  const bytes = await readResponse(fileUrl,DOC_LIMIT,'SKILL.md',skillHub)
  const digest = sha256(bytes)
  if (digest !== text(entry.sha256).toLowerCase()) throw new BadGatewayException('来源文件与版本摘要不一致')
  const link = skillHub ? 'https://skillhub.cn/skills/' + encodeURIComponent(owner) + '/' + encodeURIComponent(slug)
    : host + '/' + encodeURIComponent(owner) + '/skills/' + encodeURIComponent(slug)
  return {
    name:(text(metadata.displayName) || slug).slice(0,80),
    description:(text(metadata.summary_zh) || text(metadata.summary) || '来自 ' + owner + '/' + slug).slice(0,250),
    content:document(bytes),
    omitted:entries.length - 1,
    origin:{kind,label:owner + '/' + slug,version,url:link,license:text(selected.license).slice(0,100),digest},
  }
}

function unzipDocument(archive: Buffer): Promise<{ bytes: Buffer; omitted: number }> {
  return new Promise((resolve,reject) => {
    fromBuffer(archive,{ lazyEntries:true,strictFileNames:true,validateEntrySizes:true }, (error,zip) => {
      if (error || !zip) return reject(new BadRequestException('无法读取 ZIP 文件'))
      const seen = new Set<string>()
      const candidates: Buffer[] = []
      let count = 0
      let files = 0
      let declaredBytes = 0
      let done = false
      const fail = (message: string) => {
        if (done) return
        done = true
        zip.close()
        reject(new BadRequestException(message))
      }
      zip.on('error',() => fail('ZIP 含损坏或不安全的条目'))
      zip.on('end',() => {
        if (done) return
        if (candidates.length !== 1) return fail('ZIP 必须有且仅有一个根目录或一级子目录中的 SKILL.md')
        done = true
        resolve({bytes:candidates[0],omitted:files-1})
      })
      zip.on('entry', (entry: Entry) => {
        const directory = entry.fileName.endsWith('/')
        const path = directory ? entry.fileName.slice(0,-1) : entry.fileName
        const parts = path.split('/')
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000
        if (++count > 80 || path.length > 240 || /[\\:\x00-\x1f\x7f]/.test(path) ||
            parts.some(part => !part || part === '.' || part === '..') ||
            seen.has(path.toLowerCase()) || (entry.generalPurposeBitFlag & 1) ||
            (mode && mode !== (directory ? 0o040000 : 0o100000))) {
          return fail('ZIP 条目过多、重复、加密或包含不安全文件')
        }
        seen.add(path.toLowerCase())
        if (directory) return zip.readEntry()
        files++
        declaredBytes += entry.uncompressedSize
        if (entry.uncompressedSize > 512*1024 || declaredBytes > 4*1024*1024) return fail('ZIP 展开体积超限')
        if (parts.at(-1) !== 'SKILL.md') return zip.readEntry()
        if (parts.length > 2 || entry.uncompressedSize > DOC_LIMIT || candidates.length) return fail('ZIP 只允许一个有效的 SKILL.md')
        zip.openReadStream(entry,(streamError,stream) => {
          if (streamError || !stream) return fail('无法读取 ZIP 中的 SKILL.md')
          const chunks: Buffer[] = []
          let size = 0
          stream.on('data',(chunk:Buffer) => {
            size += chunk.length
            if (size > DOC_LIMIT) { stream.destroy(); fail('SKILL.md 展开体积超限'); return }
            chunks.push(chunk)
          })
          stream.on('error',() => fail('ZIP 文档读取失败'))
          stream.on('end',() => {
            if (done) return
            candidates.push(Buffer.concat(chunks,size))
            zip.readEntry()
          })
        })
      })
      zip.readEntry()
    })
  })
}

async function uploaded(body: unknown): Promise<Import> {
  const name = field(body,'filename',5,120)
  if (!/\.zip$/i.test(name) || /[\\/\x00-\x1f]/.test(name)) throw new BadRequestException('请选择 ZIP 文件')
  const encoded = field(body,'archive',4,Math.ceil(ZIP_LIMIT/3)*4)
  const archive = Buffer.from(encoded,'base64')
  if (archive.length > ZIP_LIMIT || archive.toString('base64') !== encoded) throw new BadRequestException('ZIP 内容无效或超过 512 KiB')
  const {bytes,omitted} = await unzipDocument(archive)
  return {name:name.slice(0,-4).trim().slice(0,80) || 'ZIP 技能',description:'从 ZIP 上传的文档技能',
    content:document(bytes),origin:{kind:'zip',label:name,digest:sha256(bytes)},omitted}
}

@Controller('api/v1/workspaces/:workspaceId/skills/imports')
export class SkillImportController {
  @Post(':source/preview')
  async preview(@Req() req: WorkspaceRequest, @Param('workspaceId') workspaceId: string,
    @Param('source') source: string, @Body() body: unknown) {
    await requireWorkspaceAccess(req,workspaceId,'tools')
    return this.read(source,body)
  }

  @Post(':source')
  async confirm(@Req() req: WorkspaceRequest, @Param('workspaceId') workspaceId: string,
    @Param('source') source: string, @Body() body: unknown) {
    const user=await requireWorkspaceAccess(req,workspaceId,'tools')
    const name = field(body,'name',1,80)
    const description = field(body,'description',1,250)
    const digest = field(body,'digest',64,64)
    const candidate = await this.read(source,body)
    if (candidate.origin.digest !== digest) throw new ConflictException('文件内容已变化，请重新预览')
    const version=candidate.origin.version??'1.0.0'
    const db=await pool.connect()
    try {
      await db.query('BEGIN')
      const access=await db.query(`
        SELECT 1 WHERE
          EXISTS (SELECT 1 FROM vacp_members WHERE workspace_id=$1 AND user_id=$2 AND role IN ('owner','admin','maintainer') FOR SHARE)
          OR EXISTS (SELECT 1 FROM vacp_users WHERE id=$2 AND platform_role='super_admin' FOR SHARE)
      `,[workspaceId,user.id])
      if (!access.rowCount) throw new ConflictException('工作空间权限已变化，请重新加载')
      const {rows:[created]}=await db.query<{id:string}>(`
        INSERT INTO vacp_skills(id,workspace_id,name,description,content,origin) VALUES($1,$2,$3,$4,$5,$6)
        ON CONFLICT DO NOTHING RETURNING id
      `,[randomUUID(),workspaceId,name,description,candidate.content,candidate.origin])
      let draft=created && {...created,name,description,content:candidate.content}
      if (!draft) {
        const {rows:[existing]}=await db.query<{id:string;name:string;description:string;content:string;digest:string}>(`
          SELECT id,name,description,content,origin->>'digest' AS digest FROM vacp_skills
          WHERE workspace_id=$1 AND origin->>'kind'=$2 AND origin->>'label'=$3
            AND COALESCE(origin->>'version',origin->>'digest')=$4 FOR UPDATE
        `,[workspaceId,candidate.origin.kind,candidate.origin.label,candidate.origin.version??digest])
        if (!existing) throw new ConflictException('已有同名技能，请换一个仓库名称')
        if (existing.digest!==digest) throw new ConflictException('同一上游版本的内容与已导入版本不一致')
        const {rows:[release]}=await db.query<{id:string;status:string}>(`
          SELECT id,review_status AS status FROM vacp_skill_releases WHERE skill_id=$1 AND version=$2
            AND (install_requested OR review_status<>'pending')
        `,[existing.id,version])
        if (release) {
          await db.query('COMMIT')
          return {id:existing.id,releaseId:release.id,version,status:release.status,alreadyImported:true}
        }
        if (sha256(Buffer.from(existing.content,'utf8'))!==digest) throw new ConflictException('仓库正文已修改，请恢复市场原文或另存为自有技能')
        draft=existing
      }
      const release=await queueSkillInstallation(db,workspaceId,draft.id,user.id,{...draft,version,digest,origin:candidate.origin})
      await db.query('COMMIT')
      return {id:draft.id,releaseId:release.id,version,status:release.status,alreadyImported:false}
    } catch(error) {
      await db.query('ROLLBACK')
      throw error
    } finally {db.release()}
  }

  private read(source:string,body:unknown) {
    if (source === 'zip') return uploaded(body)
    if (source === 'external') return external(body)
    throw new BadRequestException('未知导入方式')
  }
}
