import { Controller, Get, Header, NotFoundException, Param, Post, Query, Req, ServiceUnavailableException, StreamableFile, UnauthorizedException } from '@nestjs/common'
import { createHash, randomBytes } from 'node:crypto'
import { open, readdir, readFile, stat, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { certificateInfo, generationDirectory, releaseDirectory } from './deployment-pairing.js'
import { dshRotation, publishedGeneration, servingIdentity, servingOrigin } from './system-certificates.js'
import { accountHash, harnessAccountHash, type PluginRequest } from './agent-plugin-sessions.js'
import { pool } from './database.js'
import { uuid } from './identity.js'
import { requireWorkspaceAccess, type WorkspaceRequest } from './workspace-access.js'
import { downloadGitHubPlugin, listPluginSources } from './agent-plugin-github.js'
import { androidUpdatesEnabled } from './android-update-settings.js'
import { isMobileRequest, type MobileRequest } from './mobile-access.js'
import { desktopArchive } from './vah-desktop.js'

const workspacePlus = {id:'workspace-plus', name:'VA-Workspace+', packageName:'@vacp/dsh-va-workspace-plus', host:'dsh',
  kind:'builtin', description:'在 DSH 侧栏查看 ACP 会话状态、模型和用量，管理工作区会话。'} as const
const builtinDirectory = fileURLToPath(new URL('../dist/builtin-plugins/',import.meta.url))
const plugins = [
  { id:'dsh', name:'DeepSeek Harness', packageName:'@vacp/dsh-vacp' },
  { id:'opencode', name:'OpenCode', packageName:'@vacp/plugin-opencode' },
  { id:'va-harness', name:'Vector Agent Harness (VAH)', packageName:'@vacp/plugin-va-harness' },
  workspacePlus,
] as const
const directory = releaseDirectory()
const versionPattern = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
const androidPackageName = /^vacp-android-(\d{1,6}\.\d{1,6}\.\d{1,6})(-debug)?\.apk$/
const builtAndroidPackageName = /^vacp-android-\d{1,6}\.\d{1,6}\.\d{1,6}-b[1-9]\d{0,9}\.apk$/
const installTokenPattern = /^[A-Za-z0-9_-]{43}$/
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
const versionedFilename = (id: string, version: string) => `vacp-plugin-${id}-${version}.tgz`
const paired = (id:string) => id==='dsh' || id==='va-harness'

function vahDirectory() {
  const active=publishedGeneration()
  return active ? generationDirectory(active.id) : directory
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function packageDirectory(filename:string) {
  if (filename.startsWith('vacp-plugin-workspace-plus-')) return builtinDirectory
  if (filename.startsWith('vacp-plugin-va-harness-')) return vahDirectory()
  if (!filename.startsWith('vacp-plugin-dsh-')) return directory
  const active=publishedGeneration()
  return active && filename===versionedFilename('dsh',active.version) ? generationDirectory(active.id) : directory
}

async function packageMetadata(folder:string, filename: string, sha256: string) {
  const identity=servingIdentity('dsh')
  const origin=servingOrigin()
  if (!origin || !identity) return undefined
  try {
    const receipt = JSON.parse(await readFile(join(folder, filename+'.'+sha256+'.pairing.json'),'utf8'))
    if (receipt?.sha256 === sha256 && receipt.origin === origin &&
        receipt.fingerprint === certificateInfo(identity.leaf).fingerprint) return {presetOrigin:origin,
          build:Number.isSafeInteger(receipt.build) && receipt.build>0 ? receipt.build as number : 0}
  } catch (error) {
    // An old or manually copied package may not have valid deployment metadata.
    if (!missing(error) && !(error instanceof SyntaxError)) throw error
  }
}

async function fileDigest(file: FileHandle) {
  const hash = createHash('sha256')
  for await (const chunk of file.createReadStream({start:0,autoClose:false})) hash.update(chunk)
  return hash.digest('hex')
}

async function releaseInfo(filename: string, version: string) {
  const folder=packageDirectory(filename)
  const file = await open(join(folder,filename),'r').catch(error => {
    if (!missing(error)) throw error
    return null
  })
  if (!file) return null
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size === 0) return null
    const sha256 = await fileDigest(file)
    if (filename === versionedFilename(workspacePlus.id,version)) {
      try {
        const receipt = JSON.parse(await readFile(join(folder,filename+'.build.json'),'utf8'))
        if (receipt?.sha256===sha256 && Number.isSafeInteger(receipt.build) && receipt.build>0)
          return {version,filename,bytes:info.size,sha256,build:receipt.build as number,presetOrigin:undefined}
      } catch (error) {
        if (!missing(error) && !(error instanceof SyntaxError)) throw error
      }
    }
    const vah=filename===versionedFilename('va-harness',version)
    const metadata = vah || filename === versionedFilename('dsh',version) ? await packageMetadata(folder,filename,sha256) : undefined
    if (vah && !metadata?.build) return null
    return {version,filename,bytes:info.size,sha256,...metadata}
  } finally {
    await file.close()
  }
}

function byVersion(a: string,b: string) {
  return b.localeCompare(a,'en',{numeric:true})
}

function releaseEntries(folder:string) {
  return readdir(folder,{withFileTypes:true}).catch(error => {
    if (!missing(error)) throw error
    return []
  })
}

type AndroidUpdate = {compatibleApks?:string[];filename:string;version:string;versionCode:number;sha256:string;notes:string}

async function androidUpdate(): Promise<AndroidUpdate | null> {
  let manifest: Partial<AndroidUpdate> | null
  try { manifest = JSON.parse(await readFile(join(directory,'android-update.json'),'utf8')) }
  catch (error) {
    if (missing(error) || error instanceof SyntaxError) return null
    throw error
  }
  const {version,versionCode,sha256,notes} = manifest ?? {}
  if (typeof version !== 'string' || !versionPattern.test(version) ||
    typeof versionCode !== 'number' || !Number.isSafeInteger(versionCode) || versionCode < 1 || versionCode > 2_100_000_000 ||
    typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) return null
  const legacy = `vacp-android-${version}.apk`
  const filename = manifest?.filename ?? legacy
  if (filename!==legacy && filename!==`vacp-android-${version}-b${versionCode}.apk`) return null
  const info = await stat(join(directory,filename)).catch(error => {
    if (missing(error)) return null
    throw error
  })
  if (!info?.isFile() || info.size < 1 || info.size > 100 * 1024 * 1024) return null
  const hashes=manifest?.compatibleApks
  const compatibleApks=Array.isArray(hashes) && hashes.length<=128 && hashes.every(h=>typeof h==='string' && /^[a-f0-9]{64}$/.test(h)) ? hashes : undefined
  return {filename,version,versionCode,sha256,compatibleApks,notes:typeof notes === 'string' ? notes.slice(0,1000) : ''}
}

@Controller('api/v1/mobile/updates/android')
export class AndroidUpdatesController {
  @Get()
  @Header('Cache-Control','no-store')
  async check(@Req() req:MobileRequest) {
    if (!isMobileRequest(req)) throw new NotFoundException()
    const {enabled}=await androidUpdatesEnabled()
    return {enabled,release:enabled ? await androidUpdate() : null}
  }

  @Get(':filename')
  @Header('Cache-Control','no-store')
  @Header('X-Content-Type-Options','nosniff')
  async download(@Req() req:MobileRequest,@Param('filename') filename:string) {
    if (!isMobileRequest(req) || !(await androidUpdatesEnabled()).enabled ||
      (await androidUpdate())?.filename !== filename) throw new NotFoundException('应用更新已停用或已变更')
    return streamPackage(filename,'application/vnd.android.package-archive','Android 安装包尚未发布')
  }
}

async function catalog(onlyBuiltin=false, onlyVah=false) {
  const entries = onlyBuiltin || onlyVah ? [] : await releaseEntries(directory)
  const builtins = onlyVah ? [] : await releaseEntries(builtinDirectory)
  const selected = onlyBuiltin ? [workspacePlus] : onlyVah ? plugins.filter(p=>p.id==='va-harness') : plugins
  return Promise.all(selected.map(async plugin => {
    const prefix = 'vacp-plugin-'+plugin.id+'-'
    const filename = 'vacp-plugin-'+plugin.id+'.tgz'
    const identity=paired(plugin.id) ? servingIdentity('dsh') : undefined
    if (paired(plugin.id) && !identity) return {...plugin,filename,origin:servingOrigin(),certificate:null,available:false,releases:[]}
    const files = plugin.id===workspacePlus.id ? builtins : plugin.id==='va-harness' ? await releaseEntries(vahDirectory()) : entries
    const versions = files.filter(entry=>entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith('.tgz'))
      .map(entry=>entry.name.slice(prefix.length,-4))
      .filter(version=>versionPattern.test(version))
      .sort(byVersion)
    const active=plugin.id==='dsh' && publishedGeneration()
    if (active) {
      const index=versions.indexOf(active.version)
      if (index!==-1) versions.splice(index,1)
      versions.unshift(active.version)
    }
    const releases = (await Promise.all(versions.map(version=>releaseInfo(prefix+version+'.tgz',version))))
      .filter(release=>release!==null)
    if (plugin.id===workspacePlus.id || plugin.id==='va-harness') releases.sort((a,b)=>(b.build??0)-(a.build??0))
    const previous = releases.length || plugin.id===workspacePlus.id || plugin.id==='va-harness' ? null : await stat(join(directory,filename)).catch(error => {
      if (!missing(error)) throw error
      return null
    })
    return {...plugin,...(identity ? {origin:servingOrigin(),certificate:certificateInfo(identity.leaf)} : {}),filename:releases[0]?.filename ?? filename,
      available:releases.length>0 || Boolean(previous?.isFile() && previous.size>0),releases}
  }))
}

async function download(id: string, version?: string) {
  if (!plugins.some(plugin=>plugin.id===id) || (version!==undefined && !versionPattern.test(version))) {
    throw new NotFoundException('插件版本不存在')
  }
  requirePairing(id)
  const filename = version ? versionedFilename(id,version) : (await catalog()).find(plugin=>plugin.id===id && plugin.available)?.filename
  if (!filename) throw new NotFoundException('插件尚未发布')
  return streamPackage(filename,'application/gzip','插件尚未发布')
}

async function streamPackage(filename:string, contentType:string, unavailable:string) {
  const folder=packageDirectory(filename)
  const file = await open(join(folder,filename),'r').catch(error => {
    if (missing(error)) throw new NotFoundException(unavailable)
    throw error
  })
  try {
    const info = await file.stat()
    if (!info.isFile() || !info.size) throw new NotFoundException(unavailable)
    // Check the deployment against the same open archive that will be sent.
    // A reissue can replace the path while a previous download link is valid.
    if (filename.startsWith('vacp-plugin-va-harness-') &&
        !(await packageMetadata(folder,filename,await fileDigest(file)))?.build) {
      throw new NotFoundException('VAH 插件尚未发布或配对信息已变更')
    }
    return new StreamableFile(file.createReadStream({start:0}),{
      type:contentType,disposition:`attachment; filename="${filename}"`,length:info.size,
    })
  } catch (error) {
    await file.close()
    throw error
  }
}

function requirePairing(id:string) {
  if (paired(id) && !servingIdentity('dsh')) throw new ServiceUnavailableException('DSH 配对证书需要超管处理')
}

async function requireCatalogAccess(req: PluginRequest,workspace: string) {
  const hash=accountHash(req)
  if (!uuid.test(workspace)) throw new NotFoundException()
  const {rows:[entry]}=await pool.query(`
    SELECT EXISTS (
      SELECT 1 FROM vacp_members m WHERE m.workspace_id=$2 AND m.user_id=a.user_id AND m.role<>'viewer'
        AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations r WHERE r.account_id=a.id AND r.workspace_id=$2)
    ) AS allowed
    FROM vacp_plugin_accounts a WHERE a.token_hash=$1 AND a.expires_at>now()
  `,[hash,workspace])
  if (!entry) throw new UnauthorizedException()
  if (!entry.allowed) throw new NotFoundException('工作空间不可用')
}

@Controller('api/v1/workspaces/:workspaceId/agent-plugins')
export class AgentPluginsController {
  @Get('apps/va-harness')
  @Header('Cache-Control','private, no-store')
  async vahApp(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace:string) {
    await requireWorkspaceAccess(req,workspace)
    const [entry] = await catalog(false,true)
    const plugin = entry.releases[0] ?? null
    const archive = plugin && await desktopArchive(directory,plugin.sha256)
    return {release:archive?.release ?? null,plugin}
  }

  @Get('apps/va-harness/:filename')
  @Header('Cache-Control','private, no-store')
  @Header('X-Content-Type-Options','nosniff')
  async vahDownload(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace:string,@Param('filename') filename:string) {
    await requireWorkspaceAccess(req,workspace)
    const [entry] = await catalog(false,true)
    const plugin = entry.releases[0]
    const archive = plugin && await desktopArchive(directory,plugin.sha256,filename)
    if (!archive?.stream) throw new NotFoundException('此桌面包未发布或已更新，请刷新后再下载')
    return new StreamableFile(archive.stream,{type:'application/zip',length:archive.release.bytes,
      disposition:`attachment; filename="${archive.release.filename}"`})
  }

  @Get('apps/android')
  @Header('Cache-Control','private, no-store')
  async androidApp(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace: string) {
    await requireWorkspaceAccess(req,workspace)
    const origin=servingOrigin()
    const mobile=servingIdentity('mobile')
    const pairing=origin && (origin.startsWith('https:') || mobile)
      ? {v:2,name:process.env.VACP_PAIRING_NAME || 'VACP',origin,fingerprint:origin.startsWith('http:') && mobile ? certificateInfo(mobile.leaf).fingerprint : ''} : null
    const automatic=await androidUpdate()
    if (automatic) {
      const release=await releaseInfo(automatic.filename,automatic.version)
      if (release?.sha256===automatic.sha256) {
        return {release:{...release,variant:'release',versionCode:automatic.versionCode,notes:automatic.notes},pairing}
      }
    }
    const entries = await releaseEntries(directory)
    const candidates = entries.flatMap(entry => {
      const match = entry.isFile() && androidPackageName.exec(entry.name)
      return match && versionPattern.test(match[1])
        ? [{filename:entry.name,version:match[1],debug:Boolean(match[2])}] : []
    }).sort((a,b)=>byVersion(a.version,b.version) || Number(a.debug)-Number(b.debug))
    for (const candidate of candidates) {
      const release = await releaseInfo(candidate.filename,candidate.version)
      if (release) return {release:{...release,variant:candidate.debug ? 'debug' : 'release'},pairing}
    }
    return {release:null,pairing}
  }

  @Get('apps/android/:filename')
  @Header('Cache-Control','private, no-store')
  @Header('X-Content-Type-Options','nosniff')
  async androidDownload(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace:string, @Param('filename') filename:string) {
    await requireWorkspaceAccess(req,workspace)
    const match = androidPackageName.exec(filename)
    const published = builtAndroidPackageName.test(filename) && (await androidUpdate())?.filename===filename
    if (!published && (!match || !versionPattern.test(match[1]))) throw new NotFoundException('Android 安装包不存在')
    return streamPackage(filename,'application/vnd.android.package-archive','Android 安装包尚未发布')
  }

  @Get()
  @Header('Cache-Control','no-store')
  async list(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace: string) {
    await requireWorkspaceAccess(req,workspace)
    return catalog()
  }

  @Get(':id/download')
  @Header('Cache-Control','private, no-store')
  async latest(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace: string, @Param('id') id: string) {
    await requireWorkspaceAccess(req,workspace)
    return download(id)
  }

  @Get(':id/versions/:version/download')
  @Header('Cache-Control','private, no-store')
  async version(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace: string, @Param('id') id: string,@Param('version') version:string) {
    await requireWorkspaceAccess(req,workspace)
    return download(id,version)
  }

  @Post(':id/versions/:version/install-link')
  @Header('Cache-Control','no-store')
  async createInstallLink(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace: string,
    @Param('id') id: string, @Param('version') version: string) {
    const user = await requireWorkspaceAccess(req,workspace)
    if (!plugins.some(plugin=>plugin.id===id) || !versionPattern.test(version)) throw new NotFoundException('插件版本不存在')
    requirePairing(id)
    const filename = versionedFilename(id,version)
    if (!await releaseInfo(filename,version)) throw new NotFoundException('插件尚未发布')
    const token = randomBytes(32).toString('base64url')
    await pool.query('DELETE FROM vacp_plugin_install_links WHERE expires_at <= now()')
    const { rows: [grant] } = await pool.query<{ expiresAt: Date }>(`
      INSERT INTO vacp_plugin_install_links(token_hash,workspace_id,user_id,plugin_id,version,expires_at)
      SELECT $1,workspace_id,user_id,$4,$5,now() + interval '10 minutes'
      FROM vacp_members WHERE workspace_id=$2 AND user_id=$3 FOR KEY SHARE
      RETURNING expires_at AS "expiresAt"
    `,[tokenHash(token),workspace,user.id,id,version])
    if (!grant) throw new NotFoundException('工作空间不可用')
    return { path:`/api/v1/workspaces/${workspace}/agent-plugins/${id}/versions/${version}/install/${token}/${filename}`, origin:paired(id) ? servingOrigin() : undefined, expiresAt:grant.expiresAt }
  }

  @Get(':id/versions/:version/install/:ticket/:filename')
  @Header('Cache-Control','private, no-store')
  async downloadInstallLink(@Param('workspaceId') workspace: string, @Param('id') id: string,
    @Param('version') version: string, @Param('ticket') ticket: string, @Param('filename') filename: string) {
    if (!uuid.test(workspace) || !installTokenPattern.test(ticket) || filename !== versionedFilename(id,version)) {
      throw new NotFoundException('安装链接无效或已过期')
    }
    const found = await pool.query(`SELECT 1 FROM vacp_plugin_install_links
      WHERE token_hash=$1 AND workspace_id=$2 AND plugin_id=$3 AND version=$4 AND expires_at>now()`,
    [tokenHash(ticket),workspace,id,version])
    if (!found.rowCount) throw new NotFoundException('安装链接无效或已过期')
    return download(id,version)
  }
}

@Controller('api/v1/pairing/va-harness')
export class VahReleaseController {
  // Only a live VAH grant with access to at least one space can fetch the
  // portable application. This never issues a console session or plugin token.
  private async app(req: PluginRequest, filename?: string) {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
    const grant = await pool.query(`
      SELECT 1 FROM vacp_plugin_accounts a
      JOIN vacp_members m ON m.user_id=a.user_id AND m.role<>'viewer'
      WHERE a.token_hash=$1 AND a.plugin='va-harness' AND a.expires_at>now() AND a.closed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM vacp_plugin_workspace_revocations r
          WHERE r.account_id=a.id AND r.workspace_id=m.workspace_id)
      LIMIT 1`, [harnessAccountHash(token)])
    if (!grant.rowCount) throw new UnauthorizedException('请重新登录 VAH 或检查工作空间授权')
    const [entry] = await catalog(false, true)
    const plugin = entry.releases[0]
    return plugin && await desktopArchive(directory, plugin.sha256, filename)
  }

  @Get('desktop')
  @Header('Cache-Control','private, no-store')
  async desktop(@Req() req: PluginRequest) {
    return {release: (await this.app(req))?.release ?? null}
  }

  @Get('desktop/:filename')
  @Header('Cache-Control','private, no-store')
  @Header('X-Content-Type-Options','nosniff')
  async desktopDownload(@Req() req: PluginRequest, @Param('filename') filename: string) {
    const archive = await this.app(req, filename)
    if (!archive?.stream) throw new NotFoundException('此版本已变更，请重新检查 VAH 更新')
    return new StreamableFile(archive.stream, {type:'application/zip', length:archive.release.bytes,
      disposition:`attachment; filename="${archive.release.filename}"`})
  }

  @Get('releases/:version')
  @Header('Cache-Control','no-store')
  async release(@Param('version') version:string) {
    if (!versionPattern.test(version)) throw new NotFoundException()
    const info=await releaseInfo(versionedFilename('va-harness',version),version)
    return {release:info?.build ? {version:info.version,build:info.build,sha256:info.sha256} : null}
  }
}

@Controller('api/v1/pairing/dsh')
export class DshCertificateController {
  @Get('releases/:version')
  @Header('Cache-Control','public, max-age=60')
  async release(@Param('version') version:string) {
    if (!versionPattern.test(version)) throw new NotFoundException()
    const info=await releaseInfo(versionedFilename('dsh',version),version)
    return {release:info?.presetOrigin && info.build ? {version:info.version,build:info.build} : null}
  }

  @Get('rotation/:fingerprint')
  @Header('Cache-Control','no-store')
  async rotation(@Param('fingerprint') fingerprint:string) {
    const chain = await dshRotation(fingerprint)
    if (!chain) throw new NotFoundException()
    return {chain}
  }

  @Get('certificate.pem')
  @Header('Cache-Control','no-store')
  @Header('X-Content-Type-Options','nosniff')
  certificate() {
    const identity=servingIdentity('dsh')
    if (!identity) throw new NotFoundException('DSH 配对证书尚未就绪')
    return new StreamableFile(Buffer.from(identity.leaf.toString()), {
      type:'application/x-pem-file', disposition:'attachment; filename="vacp-dsh-certificate.pem"',
    })
  }
}

@Controller('api/v1/agent-plugin-auth/account/workspaces/:workspaceId/plugins')
export class AgentPluginRepositoryController {
  @Get('sources')
  @Header('Cache-Control','private, no-store')
  async sources(@Req() req: PluginRequest, @Param('workspaceId') workspace: string, @Query('include') include?:string) {
    await requireCatalogAccess(req,workspace)
    const sources = await listPluginSources(workspace)
    if (include!=='builtins') return sources
    const entries = await catalog(true)
    return [...entries.map(entry=>({...workspacePlus, release:entry.releases[0] ?? null})), ...sources]
  }

  @Get('sources/:id/:host/download/:sha256')
  @Header('Cache-Control','private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async githubRelease(@Req() req: PluginRequest, @Param('workspaceId') workspace: string,
    @Param('id') id: string, @Param('host') host: string, @Param('sha256') sha256: string) {
    await requireCatalogAccess(req, workspace)
    return downloadGitHubPlugin(workspace, id, host, sha256)
  }

  @Get()
  @Header('Cache-Control','no-store')
  async list(@Req() req: PluginRequest, @Param('workspaceId') workspace: string) {
    await requireCatalogAccess(req,workspace)
    return catalog()
  }

  @Get(':id/versions/:version/download')
  @Header('Cache-Control','private, no-store')
  async version(@Req() req: PluginRequest, @Param('workspaceId') workspace: string, @Param('id') id: string,@Param('version') version:string) {
    await requireCatalogAccess(req,workspace)
    return download(id,version)
  }
}
