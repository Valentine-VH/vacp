import { BadGatewayException, BadRequestException, Body, ConflictException, Controller, Delete, Get, Header, HttpCode, NotFoundException, Param, Post, Query, Req, ServiceUnavailableException, StreamableFile } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pool } from './database.js'
import { deploymentDirectory } from './deployment-pairing.js'
import { requireWorkspaceAccess, type WorkspaceRequest } from './workspace-access.js'

const repositoryPattern = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i

function repositoryName(value: unknown) {
  if (typeof value !== 'string') return null
  const name = value.trim().replace(/^https:\/\/github\.com\//i, '').replace(/\/$/, '').replace(/\.git$/i, '')
  return repositoryPattern.test(name) && !['.','..'].includes(name.split('/')[1]) ? name : null
}

function pluginHost(value: unknown) {
  if (value === 'dsh' || value === 'opencode') return value
  throw new BadRequestException('请选择 DSH 或 OpenCode')
}

type GitHubRepo = {
  id: number; full_name: string; description: string | null; stargazers_count: number
  pushed_at: string | null; private: boolean; archived: boolean
}

function publicRepository(repo: GitHubRepo) {
  if (repo.private !== false || !Number.isSafeInteger(repo.id) || repo.id < 1 ||
    !repositoryPattern.test(repo.full_name)) return null
  return {
    id: String(repo.id), fullName: repo.full_name, description: repo.description,
    stars: repo.stargazers_count, updatedAt: repo.pushed_at, archived: repo.archived,
  }
}

async function github<T>(path: string, notFound = '找不到该 GitHub 公开仓库'): Promise<T> {
  const token = process.env.VACP_GITHUB_TOKEN?.trim()
  try {
    const response = await fetch('https://api.github.com' + path, {
      headers: {
        Accept: 'application/vnd.github+json', 'User-Agent': 'VACP-plugin-market',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
    })
    if (response.status === 404) throw new NotFoundException(notFound)
    if (response.status === 429 || (response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
      throw new ServiceUnavailableException('GitHub 请求达到频率限制，请稍后再试')
    }
    if (!response.ok) throw new BadGatewayException('GitHub 未能完成请求，请稍后再试')
    return await response.json() as T
  } catch (error) {
    if (error instanceof NotFoundException || error instanceof ServiceUnavailableException || error instanceof BadGatewayException) throw error
    throw new BadGatewayException('服务端无法连接 GitHub，请稍后再试')
  }
}

type SavedSource = NonNullable<ReturnType<typeof publicRepository>> & { host: 'dsh' | 'opencode' }
type ReleaseAsset = { id: string; filename: string; bytes: number; sha256: string | null }
type CachedRelease = Omit<ReleaseAsset, 'sha256'> & { tag: string; sha256: string; syncedAt: string }
type GitHubRelease = { tag_name: string; draft: boolean; prerelease: boolean; assets: Array<{
  id: number; name: string; size: number; state: string; digest?: string | null
}> }
const idPattern = /^[1-9]\d{0,15}$/
const sha256Pattern = /^[a-f0-9]{64}$/
const archivePattern = /^[a-z0-9][a-z0-9_.-]{0,180}\.(?:zip|tgz|tar\.gz)$/i
const maxArchiveBytes = 12 * 1024 * 1024
const syncing = new Set<string>()
const mimeType = (filename: string) => filename.toLowerCase().endsWith('.zip') ? 'application/zip' : 'application/gzip'
const releaseHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])

async function savedSource(workspace: string, id: string, host: SavedSource['host']) {
  if (!idPattern.test(id)) throw new NotFoundException('插件来源不存在')
  const { rows: [row] } = await pool.query<{source: SavedSource; addedAt: string}>(`
    SELECT source, added_at::text AS "addedAt" FROM vacp_plugin_github_sources
    WHERE workspace_id=$1 AND repo_id=$2 AND host=$3
  `, [workspace, id, host])
  if (!row) throw new NotFoundException('插件来源不存在')
  return row
}

async function fetchLatestRelease(source: SavedSource) {
  const release = await github<GitHubRelease>('/repos/' + source.fullName + '/releases/latest', '该仓库没有公开的稳定 Release')
  if (release.draft || release.prerelease || typeof release.tag_name !== 'string' ||
    !release.tag_name || release.tag_name.length > 200 || !Array.isArray(release.assets)) {
    throw new NotFoundException('该仓库没有可同步的稳定 Release')
  }
  const assets = release.assets.flatMap((asset): ReleaseAsset[] => {
    if (asset.state !== 'uploaded' || !Number.isSafeInteger(asset.id) || asset.id <= 0 ||
      !archivePattern.test(asset.name) || !Number.isSafeInteger(asset.size) || asset.size < 1 ||
      asset.size > maxArchiveBytes) return []
    const digest = asset.digest?.match(/^sha256:([a-f0-9]{64})$/i)
    return [{ id: String(asset.id), filename: asset.name, bytes: asset.size, sha256: digest?.[1].toLowerCase() ?? null }]
  })
  return { tag: release.tag_name, assets }
}

const releaseChecks=new Map<string,{until:number;result:ReturnType<typeof fetchLatestRelease>}>()
function latestRelease(source:SavedSource) {
  const key=source.fullName.toLowerCase()
  const cached=releaseChecks.get(key)
  if(cached && cached.until>Date.now())return cached.result
  const result=fetchLatestRelease(source).catch(error=>{
    if(releaseChecks.get(key)?.result===result)releaseChecks.delete(key)
    throw error
  })
  if(releaseChecks.size>=256)releaseChecks.delete(releaseChecks.keys().next().value!)
  releaseChecks.set(key,{until:Date.now()+30*60_000,result})
  return result
}

async function fetchArchive(source: SavedSource, tag: string, asset: ReleaseAsset) {
  const signal = AbortSignal.timeout(30_000)
  let url = new URL(`https://github.com/${source.fullName}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.filename)}`)
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const response = await fetch(url, { redirect: 'manual', signal })
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        await response.body?.cancel()
        if (!location) break
        url = new URL(location, url)
        if (url.protocol !== 'https:' || url.port || url.username || url.password || !releaseHosts.has(url.hostname)) break
        continue
      }
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        break
      }
      const content = Buffer.alloc(asset.bytes)
      let offset = 0
      for await (const chunk of response.body) {
        if (offset + chunk.length > content.length) throw new Error('archive exceeds expected size')
        content.set(chunk, offset)
        offset += chunk.length
      }
      const sha256 = createHash('sha256').update(content).digest('hex')
      const magic = content.subarray(0, 4).toString('hex')
      const validFormat = mimeType(asset.filename) === 'application/zip' ? magic === '504b0304' : magic.startsWith('1f8b08')
      if (!validFormat || offset !== asset.bytes || (asset.sha256 && asset.sha256 !== sha256)) {
        throw new BadGatewayException('安装包格式、大小或 SHA-256 校验失败')
      }
      return { content, sha256 }
    }
  } catch (error) {
    if (error instanceof BadGatewayException) throw error
  }
  throw new BadGatewayException('无法完整下载 GitHub Release 安装包')
}

/** 安装包落盘目录：默认 <部署目录>/plugin-release-assets/<workspace>/，可用 VACP_DEPLOY_DIR 整体改址。 */
const assetDirectory = (workspace: string) => join(deploymentDirectory(), 'plugin-release-assets', workspace)
const assetPath = (workspace: string, id: string, host: string, filename: string) =>
  join(assetDirectory(workspace), `${id}-${host}${filename.toLowerCase().endsWith('.zip') ? '.zip' : '.tgz'}`)

async function saveAsset(workspace: string, id: string, host: string, filename: string, content: Buffer) {
  const directory = assetDirectory(workspace)
  await mkdir(directory, { recursive: true, mode: 0o750 })
  const staging = join(directory, randomUUID() + '.tmp')
  await writeFile(staging, content, { mode: 0o640 })
  await rename(staging, assetPath(workspace, id, host, filename))
}

async function loadAsset(workspace: string, id: string, host: string, filename: string): Promise<Buffer<ArrayBuffer> | undefined> {
  try {
    const content = await readFile(assetPath(workspace, id, host, filename))
    return content as Buffer<ArrayBuffer>
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

export async function listPluginSources(workspaceId: string) {
  const { rows } = await pool.query<{ source: SavedSource; release: CachedRelease | null }>(
    `SELECT s.source, c.release FROM vacp_plugin_github_sources s
     LEFT JOIN vacp_plugin_github_releases c USING (workspace_id,repo_id,host)
     WHERE s.workspace_id=$1 ORDER BY s.added_at DESC,s.repo_id DESC`,
    [workspaceId],
  )
  return rows.map(({source,release}) => ({ ...source, release }))
}

export async function downloadGitHubPlugin(workspace: string, id: string, target: unknown, sha256: string) {
  const host = pluginHost(target)
  if (!idPattern.test(id) || !sha256Pattern.test(sha256)) throw new NotFoundException('安装包不存在')
  const { rows: [row] } = await pool.query<{release: CachedRelease; content: Buffer<ArrayBuffer> | null}>(`
    SELECT release,content FROM vacp_plugin_github_releases
    WHERE workspace_id=$1 AND repo_id=$2 AND host=$3 AND release->>'sha256'=$4
  `, [workspace,id,host,sha256])
  if (!row) throw new NotFoundException('安装包已更新或移除，请刷新插件仓库')
  let content: Buffer<ArrayBuffer> | undefined = await loadAsset(workspace, id, host, row.release.filename)
  if (!content && row.content) {
    // 旧版 bytea 存量：迁到文件系统后清空数据库内容列，下一次直接读文件。
    content = row.content
    await saveAsset(workspace, id, host, row.release.filename, content)
    await pool.query(`UPDATE vacp_plugin_github_releases SET content=NULL
      WHERE workspace_id=$1 AND repo_id=$2 AND host=$3`, [workspace,id,host]).catch(() => {})
  }
  if (!content) throw new NotFoundException('安装包文件缺失，请重新同步插件')
  return new StreamableFile(content, {
    type: mimeType(row.release.filename), length: content.length,
    disposition: `attachment; filename="${row.release.filename}"`,
  })
}

@Controller('api/v1/workspaces/:workspaceId/agent-plugin-github')
export class AgentPluginGitHubController {
  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@Req() req: WorkspaceRequest, @Param('workspaceId') workspaceId: string) {
    await requireWorkspaceAccess(req, workspaceId)
    return listPluginSources(workspaceId)
  }

  @Get('search')
  async search(@Req() req: WorkspaceRequest, @Param('workspaceId') workspaceId: string,
    @Query('host') target: unknown, @Query('q') value: unknown) {
    await requireWorkspaceAccess(req, workspaceId)
    const host = pluginHost(target)
    if (value !== undefined && typeof value !== 'string') throw new BadRequestException('搜索词无效')
    const input = (value ?? '').trim()
    const prefix = input.endsWith('*')
    const query = prefix ? input.slice(0, -1) : input
    if (query.length > 80 || !/^[\p{L}\p{N}_. -]*$/u.test(query)) {
      throw new BadRequestException('请输入不超过 80 个字符的仓库名称或关键词')
    }
    const topic = host === 'dsh' ? 'dsh-plugin' : 'opencode-plugin'
    if (prefix && !/^[a-z0-9_.-]+$/i.test(query)) throw new BadRequestException('前缀搜索示例 DSH-*')
    const search = query ? `${query} in:${prefix ? 'name' : 'name,description'}` : `${host} in:name topic:${topic}`
    const params = new URLSearchParams({ q: search + ' is:public archived:false', sort: 'stars', order: 'desc', per_page: '15' })
    const result = await github<{ items: GitHubRepo[]; incomplete_results: boolean }>('/search/repositories?' + params)
    return {
      items: result.items.map(publicRepository)
        .filter(repo => repo !== null && (!prefix || repo.fullName.split('/')[1].toLowerCase().startsWith(query.toLowerCase())))
        .map(repo => ({ ...repo, host })),
      incomplete: result.incomplete_results,
    }
  }

  @Post()
  async add(@Req() req: WorkspaceRequest, @Param('workspaceId') workspaceId: string,
    @Body() body?: { repository?: unknown; host?: unknown }) {
    const actor = await requireWorkspaceAccess(req, workspaceId, true)
    const host = pluginHost(body?.host)
    const name = repositoryName(body?.repository)
    if (!name) throw new BadRequestException('请输入 GitHub 仓库地址或 owner/repo')
    const repo = publicRepository(await github<GitHubRepo>('/repos/' + name))
    if (!repo) throw new NotFoundException('找不到该 GitHub 公开仓库')

    const { rows: [row] } = await pool.query<{ source: SavedSource }>(`
      INSERT INTO vacp_plugin_github_sources(workspace_id,repo_id,host,source)
      SELECT $1,$2,$3,$4 FROM vacp_members
        WHERE workspace_id=$1 AND user_id=$5 AND role IN ('owner','admin')
      ON CONFLICT (workspace_id,repo_id,host) DO UPDATE SET source=EXCLUDED.source
      RETURNING source
    `, [workspaceId, repo.id, host, { ...repo, host }, actor.id])
    if (!row) throw new NotFoundException('工作空间访问权限已变更')
    const { rows: [cached] } = await pool.query<{release: CachedRelease}>(`
      SELECT release FROM vacp_plugin_github_releases WHERE workspace_id=$1 AND repo_id=$2 AND host=$3
    `, [workspaceId,repo.id,host])
    return { ...row.source, release: cached?.release ?? null }
  }

  @Get(':id/:host/latest-release')
  @Header('Cache-Control', 'no-store')
  async preview(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace: string,
    @Param('id') id: string, @Param('host') target: unknown) {
    await requireWorkspaceAccess(req, workspace, true)
    const { source } = await savedSource(workspace, id, pluginHost(target))
    return latestRelease(source)
  }

  @Post(':id/:host/sync')
  @HttpCode(200)
  async sync(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace: string,
    @Param('id') id: string, @Param('host') target: unknown, @Body() body?: { assetId?: unknown; tag?: unknown }) {
    const actor = await requireWorkspaceAccess(req, workspace, true)
    const host = pluginHost(target)
    const { source, addedAt } = await savedSource(workspace, id, host)
    if (typeof body?.assetId !== 'string' || !idPattern.test(body.assetId) || typeof body.tag !== 'string') {
      throw new BadRequestException('请选择 Release 安装包')
    }
    const key = `${workspace}/${id}/${host}`
    if (syncing.has(key)) throw new ConflictException('该插件正在同步')
    if (syncing.size >= 4) throw new ServiceUnavailableException('服务器正在同步其他插件，请稍后重试')
    syncing.add(key)
    try {
      const latest = await latestRelease(source)
      const asset = latest.assets.find(item => item.id === body.assetId)
      if (latest.tag !== body.tag || !asset) throw new ConflictException('GitHub Release 已变更，请重新选择安装包')
      const {rows:[saved]}=await pool.query<{release:CachedRelease}>(`
        SELECT release FROM vacp_plugin_github_releases WHERE workspace_id=$1 AND repo_id=$2 AND host=$3
      `,[workspace,id,host])
      if(saved && saved.release.id===asset.id && saved.release.tag===latest.tag && saved.release.bytes===asset.bytes &&
        (asset.sha256 ? saved.release.sha256===asset.sha256 : Date.parse(saved.release.syncedAt)>Date.now()-30*60_000))return saved.release
      const { content, sha256 } = await fetchArchive(source, latest.tag, asset)
      await saveAsset(workspace, id, host, asset.filename, content)
      const release: CachedRelease = { ...asset, sha256, tag: latest.tag, syncedAt: new Date().toISOString() }
      const { rowCount } = await pool.query(`
        INSERT INTO vacp_plugin_github_releases(workspace_id,repo_id,host,release,content)
        SELECT s.workspace_id,s.repo_id,s.host,$4,NULL::bytea
        FROM vacp_plugin_github_sources s
        JOIN vacp_members m ON m.workspace_id=s.workspace_id AND m.user_id=$5
        WHERE s.workspace_id=$1 AND s.repo_id=$2 AND s.host=$3 AND s.added_at=$6::timestamptz AND s.source=$7::jsonb
          AND m.role IN ('owner','admin') FOR SHARE OF s,m
        ON CONFLICT (workspace_id,repo_id,host) DO UPDATE SET release=EXCLUDED.release,content=NULL
      `, [workspace,id,host,release,actor.id,addedAt,source])
      if (!rowCount) throw new ConflictException('插件来源或管理员权限已变更，请刷新后重试')
      return release
    } finally {
      syncing.delete(key)
    }
  }

  @Get(':id/:host/download/:sha256')
  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  async download(@Req() req: WorkspaceRequest, @Param('workspaceId') workspace: string,
    @Param('id') id: string, @Param('host') target: unknown, @Param('sha256') sha256: string) {
    await requireWorkspaceAccess(req, workspace)
    return downloadGitHubPlugin(workspace, id, target, sha256)
  }

  @Delete(':id/:host')
  @HttpCode(204)
  async remove(@Req() req: WorkspaceRequest, @Param('workspaceId') workspaceId: string,
    @Param('id') id: string, @Param('host') target: unknown) {
    await requireWorkspaceAccess(req, workspaceId, true)
    if (!idPattern.test(id)) throw new NotFoundException()
    const host = pluginHost(target)
    const { rows: [cached] } = await pool.query<{filename: string | null}>(`
      SELECT release->>'filename' AS filename FROM vacp_plugin_github_releases
      WHERE workspace_id=$1 AND repo_id=$2 AND host=$3
    `, [workspaceId, id, host])
    await pool.query('DELETE FROM vacp_plugin_github_sources WHERE workspace_id=$1 AND repo_id=$2 AND host=$3',
      [workspaceId, id, host])
    if (cached?.filename) {
      await rm(assetPath(workspaceId, id, host, cached.filename), { force: true }).catch(() => {})
    }
  }
}
