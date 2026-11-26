import { BadGatewayException, BadRequestException, Controller, Get, Param, Query, Req } from '@nestjs/common'
import { requireWorkspaceAccess, type WorkspaceRequest } from './workspace-access.js'

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}
function string(value: unknown) {
  return typeof value === 'string' ? value : ''
}

const sorts = ['trending','downloads','stars','updated','relevance'] as const
type Sort = typeof sorts[number]
type Source = 'skillhub'|'clawhub'
const pageSize = 30
const cacheTime = 120_000

function metric(...candidates: unknown[]) {
  return candidates.find((value):value is number=>typeof value==='number' &&
    Number.isSafeInteger(value) && value>=0)
}

function catalogUrl(source: Source, keyword: string, sort: Sort) {
  if (source==='skillhub') {
    if (sort==='trending') return new URL('/api/v1/showcase/trending','https://api.skillhub.cn')
    const url = new URL('/api/skills','https://api.skillhub.cn')
    url.searchParams.set('page','1')
    url.searchParams.set('pageSize',String(pageSize))
    if (keyword) url.searchParams.set('keyword',keyword)
    if (sort!=='relevance') {
      url.searchParams.set('sortBy',sort==='updated'?'updated_at':sort)
      url.searchParams.set('order','desc')
    }
    return url
  }
  const url = new URL(keyword?'/api/v1/search':'/api/v1/skills','https://clawhub.ai')
  url.searchParams.set('limit',String(pageSize))
  if (keyword) url.searchParams.set('q',keyword)
  else url.searchParams.set('sort',sort)
  return url
}

function catalogEntries(payload:Record<string,unknown>,source:Source,keyword:string,sort:Sort) {
  const skillHub = source==='skillhub'
  const entries = skillHub ? (sort==='trending'?payload.skills:object(payload.data).skills)
    : keyword ? payload.results : payload.items
  if (!Array.isArray(entries)) throw new BadGatewayException('上游市场返回了无法识别的目录')
  const rows = entries.slice(0,pageSize).flatMap((entry,index)=>{
    const row = object(entry)
    const native = object(row.native)
    const skill = object(native.skill)
    const stats = skillHub ? row : object(keyword ? skill.stats ?? row.stats : row.stats)
    const slug = string(row.slug || skill.slug)
    const namespace = string(object(row.namespace).handle)
    const owner = skillHub ? namespace || string(row.ownerName) : string(native.ownerHandle || row.ownerHandle)
    const name = string(skillHub ? row.name : row.displayName || skill.displayName)
    if (!slug || !owner || !name) return []
    const encode = encodeURIComponent
    const link = skillHub
      ? 'https://skillhub.cn/skills/' + (namespace ? encode(namespace)+'/' : '') + encode(slug)
      : 'https://clawhub.ai/' + encode(owner) + '/skills/' + encode(slug)
    const price = object(row.channelPricing)
    return [{
      id:owner+'/'+slug,slug,name,owner,link,
      description:string(skillHub ? row.description_zh || row.description : row.summary || skill.summary),
      version:string(skillHub ? row.version : object(row.latestVersion).version || object(native.version).version || row.version),
      price:skillHub && string(price.price) ? [string(price.price),string(price.currency)].filter(Boolean).join(' ') : '',
      downloads:metric(stats.downloads,row.downloads),
      stars:metric(stats.stars),
      installs:metric(stats.installs),
      comments:metric(stats.comments),
      updatedAt:metric(skillHub ? row.updated_at : row.updatedAt,skill.updatedAt),
      trendRank:sort==='trending' ? index+1 : undefined,
    }]
  })
  // ClawHub search is relevance-ordered. Other sorts apply to this result set.
  if (!skillHub && keyword && sort!=='relevance' && sort!=='trending') {
    const key = sort==='updated'?'updatedAt':sort
    rows.sort((a,b)=>(b[key]??-1)-(a[key]??-1))
  }
  return rows
}

type CatalogRows = ReturnType<typeof catalogEntries>
const catalogCache = new Map<string,{rows:CatalogRows;expires:number}>()
const catalogPending = new Map<string,Promise<CatalogRows>>()
const retryUntil = new Map<Source,number>()

async function readCatalog(source:Source,keyword:string,sort:Sort):Promise<CatalogRows> {
  const url = catalogUrl(source,keyword,sort)
  const key = url.href+'\n'+sort
  const failure = ()=>new BadGatewayException((source==='skillhub'?'SkillHub':'ClawHub')+' 暂时无法访问，请重试')
  const cached = catalogCache.get(key)
  if (cached && cached.expires>Date.now()) return cached.rows
  const stale = cached && cached.expires+15*60_000>Date.now() ? cached.rows : undefined
  if ((retryUntil.get(source)??0)>Date.now()) {
    if (stale) return stale
    throw failure()
  }
  const pending = catalogPending.get(key)
  if (pending) return pending
  const request = (async ()=>{
    const response = await fetch(url,{headers:{Accept:'application/json'},signal:AbortSignal.timeout(8000),redirect:'error'})
    if (response.status===429) {
      const header = response.headers.get('Retry-After')
      const delay = header && /^\d+$/.test(header) ? Number(header)*1000 : Date.parse(header??'')-Date.now()
      retryUntil.set(source,Date.now()+Math.max(1000,Number.isFinite(delay)?delay:30_000))
      if (stale) return stale
    }
    if (!response.ok) throw failure()
    const rows = catalogEntries(object(await response.json()),source,keyword,sort)
    catalogCache.delete(key)
    catalogCache.set(key,{rows,expires:Date.now()+cacheTime})
    if (catalogCache.size>100) catalogCache.delete(catalogCache.keys().next().value!)
    return rows
  })().catch(error=>{throw error instanceof BadGatewayException ? error : failure()})
    .finally(()=>catalogPending.delete(key))
  catalogPending.set(key,request)
  return request
}

@Controller('api/v1/workspaces/:workspaceId/skills/external')
export class SkillCatalogController {
  @Get(':source')
  async list(
    @Req() req: WorkspaceRequest, @Param('workspaceId') workspaceId: string,
    @Param('source') source: string, @Query('q') query?: string, @Query('sort') order?: Sort,
  ) {
    await requireWorkspaceAccess(req, workspaceId)
    if (source !== 'skillhub' && source !== 'clawhub') throw new BadRequestException('未知技能市场')
    if (query !== undefined && typeof query !== 'string') throw new BadRequestException('搜索词格式错误')
    const keyword = query?.trim() ?? ''
    if (keyword.length > 100) throw new BadRequestException('搜索词最多 100 字')
    const sort = order ?? (keyword?'relevance':'downloads')
    if (!sorts.includes(sort) || (keyword ? sort==='trending' : sort==='relevance')) {
      throw new BadRequestException('当前目录不支持该排序')
    }
    return readCatalog(source,keyword,sort)
  }
}
