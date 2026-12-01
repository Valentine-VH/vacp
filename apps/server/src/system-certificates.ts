import { BadRequestException, ConflictException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common'
import { randomUUID, sign } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { activeGeneration, certificateInfo, certificateValidity, deploymentDirectory, generationDirectory, generationId,
  identityFiles, normalizePublicOrigin, publicOrigin, readIdentity, sharesDshCertificate, tunnelFiles,
  type Generation, type TunnelIdentity } from './deployment-pairing.js'
import { generateCertificate, publishPlugin, writeAtomicJson } from './pairing-release.js'

const changes = new EventEmitter()
const logger = new Logger('PairingCertificate')
const previewTtl = 10*60*1000
const drafts = () => join(deploymentDirectory(),'drafts')

function loadCertificate(files:ReturnType<typeof tunnelFiles>): {identity?:TunnelIdentity; problem?:'missing'|'invalid'} {
  if (!files) return {problem:'missing'}
  try { return {identity:readIdentity(files)} }
  catch (error) { return {problem:(error as NodeJS.ErrnoException).code==='ENOENT' ? 'missing':'invalid'} }
}

function loadRuntime(generation?:Generation) {
  let dsh:ReturnType<typeof loadCertificate>
  try { dsh=loadCertificate(generation ? identityFiles(generationDirectory(generation.id)) : tunnelFiles('DSH')) }
  catch { dsh={problem:'invalid'} }
  const origin=generation?.origin ?? publicOrigin()
  let mobile:ReturnType<typeof loadCertificate>
  try {
    const separate=!!process.env.VACP_MOBILE_TLS_CERT || !!process.env.VACP_MOBILE_TLS_KEY
    mobile=sharesDshCertificate() && (origin?.startsWith('http:') || separate) ? dsh : loadCertificate(tunnelFiles('MOBILE'))
  } catch { mobile={problem:'invalid'} }
  return {dsh,mobile,origin,generation}
}

let cached:ReturnType<typeof loadRuntime> | undefined
function runtime() {
  let generation
  try { generation=activeGeneration() }
  catch {
    return {dsh:{problem:'invalid' as const,identity:undefined},mobile:{identity:undefined},origin:publicOrigin(),generation:undefined}
  }
  if (!cached || cached.generation?.id!==generation?.id) cached=loadRuntime(generation)
  return cached
}

export function pairingStatus() {
  const {dsh,generation,origin}=runtime()
  const certificate=dsh.identity ? certificateInfo(dsh.identity.leaf) : null
  const state=dsh.identity ? certificateValidity(dsh.identity.leaf) : dsh.problem ?? 'invalid'
  let configured:ReturnType<typeof loadCertificate>
  try { configured=loadCertificate(tunnelFiles('DSH')) } catch { configured={problem:'invalid'} }
  const stored=generation ? loadCertificate(identityFiles(generationDirectory(generation.id))) : configured
  const storageIssue=certificate && state==='valid'
    ? stored.problem ?? (stored.identity?.leaf.fingerprint256!==dsh.identity?.leaf.fingerprint256 ? 'changed' : null) : null
  return {state,certificate,storageIssue,origin:origin ?? null,configuredOrigin:publicOrigin() ?? null,
    revision:generation?.id ?? ('deployment-'+(certificate?.fingerprint ?? state)),
    source:generation ? 'system' : 'deployment',activatedAt:generation?.activatedAt ?? null,
    canImport:!!configured.identity && certificateValidity(configured.identity.leaf)==='valid'}
}

export function servingIdentity(client:'dsh'|'mobile') {
  const {identity}=runtime()[client]
  return identity && certificateValidity(identity.leaf)==='valid' ? identity : undefined
}

export function publishedGeneration() { return runtime().generation }
export function servingOrigin() { return runtime().origin }

type Rotation = {
  origin:string; from:string; to:string; expires:number; certificate:string; signature:string; previous?:string
}

export async function dshRotation(from:string) {
  const current = runtime()
  if (!/^[a-f0-9]{64}$/.test(from) || !current.generation || !servingIdentity('dsh')) return null
  const chain: Rotation[] = []
  let id:string|undefined = current.generation.id
  while (id && chain.length < 8) {
    const rotation:Rotation|null = await readFile(join(generationDirectory(id),'dsh-rotation.json'),'utf8')
      .then(data=>JSON.parse(data)).catch(()=>null)
    if (!rotation || rotation.origin !== current.origin || rotation.expires <= Date.now()) return null
    const {previous,...proof}:Rotation = rotation
    chain.unshift(proof)
    if (rotation.from === from) return chain
    id = previous
  }
  return null
}
export function onPairingChange(listener:()=>void) {
  changes.on('change',listener)
  return () => { changes.off('change',listener) }
}

type Draft = { id:string; owner:string; revision:string; origin:string; fingerprint:string; expiresAt:number }
function readDraft(directory:string):Promise<Draft> {
  return readFile(join(directory,'draft.json'),'utf8').then(value=>JSON.parse(value))
}

async function cleanDrafts() {
  const entries=await readdir(drafts(),{withFileTypes:true}).catch(()=>[])
  for (const entry of entries) {
    if (!entry.isDirectory() || !generationId.test(entry.name)) continue
    const path=join(drafts(),entry.name)
    const info=await stat(path).catch(()=>null)
    if (info && Date.now()-info.mtimeMs>previewTtl*2) await rm(path,{recursive:true,force:true})
  }
}
export function startCertificateHousekeeping() {
  const clean=()=>{ void cleanDrafts().catch(()=>logger.warn('Could not prune expired certificate previews')) }
  clean()
  const timer=setInterval(clean,previewTtl)
  timer.unref()
  return ()=>clearInterval(timer)
}

export async function previewCertificate(owner:string, body:unknown) {
  const input=body as {revision?:unknown;origin?:unknown;source?:unknown} | null
  const current=pairingStatus()
  if (!input || input.revision!==current.revision) throw new ConflictException('证书状态已变化，请刷新后重新预览')
  if (input.source!=='generate' && input.source!=='configured') throw new BadRequestException('请选择证书来源')
  let origin
  try {
    if (typeof input.origin!=='string') throw new Error()
    origin=normalizePublicOrigin(input.origin.trim())
    if (current.configuredOrigin && current.configuredOrigin!==origin) throw new Error()
  } catch { throw new BadRequestException('请填写有效的公开下载地址，并与部署配置保持一致') }
  const id=randomUUID()
  const path=join(drafts(),id)
  let created=false
  try {
    await mkdir(drafts(),{recursive:true,mode:0o700})
    await mkdir(path,{mode:0o700})
    created=true
    if (input.source==='generate') await generateCertificate(path,origin)
    else {
      if (!current.canImport) throw new BadRequestException('部署证书不可用，请检查证书、私钥和有效期')
      const configured=loadCertificate(tunnelFiles('DSH')).identity
      if (!configured || certificateValidity(configured.leaf)!=='valid') throw new BadRequestException('部署证书或私钥无效，请检查有效期和密钥匹配')
      await writeFile(join(path,'cert.pem'),configured.leaf.toString(),{mode:0o600})
      await writeFile(join(path,'key.pem'),configured.key,{mode:0o600})
    }
    const certificate=certificateInfo(readIdentity(identityFiles(path)).leaf)
    const draft:Draft={id,owner,origin,revision:current.revision,fingerprint:certificate.fingerprint,expiresAt:Date.now()+previewTtl}
    await writeAtomicJson(join(path,'draft.json'),draft)
    return {id,origin,certificate,expiresAt:new Date(draft.expiresAt).toISOString()}
  } catch (error) {
    if (created) await rm(path,{recursive:true,force:true})
    if (error instanceof BadRequestException) throw error
    logger.warn('Certificate preview failed: '+((error as NodeJS.ErrnoException).code ?? 'generation error'))
    throw new ServiceUnavailableException('无法准备证书，请检查 OpenSSL 和配对目录的写入权限')
  }
}

// Caller holds the database's certificate publication lock and has rechecked the administrator role.
export async function activateCertificate(owner:string,body:unknown) {
  const {id,inheritTrust}=(body as {id?:unknown;inheritTrust?:unknown} | null) ?? {}
  if (typeof id!=='string' || !generationId.test(id)) throw new BadRequestException('请选择有效的证书预览')
  const current=pairingStatus()
  const active=publishedGeneration()
  if (active?.id===id && active.activatedBy===owner) return current
  const target=generationDirectory(id)
  let path=join(drafts(),id)
  let draft:Draft
  try { draft=await readDraft(path) }
  catch {
    // A process may have stopped between staging the complete generation and switching active.json.
    path=target
    try { draft=await readDraft(path) } catch { throw new NotFoundException('证书预览不存在或已过期') }
  }
  if (draft.owner!==owner || draft.id!==id) throw new NotFoundException('证书预览不存在或已过期')
  if (draft.expiresAt<=Date.now() || draft.revision!==current.revision || (current.configuredOrigin && current.configuredOrigin!==draft.origin)) {
    throw new ConflictException('证书预览已过期或当前证书已变化，请重新预览')
  }
  try {
    const {leaf}=readIdentity(identityFiles(path))
    if (certificateValidity(leaf)!=='valid' || certificateInfo(leaf).fingerprint!==draft.fingerprint) throw new ConflictException('候选证书已失效，请重新预览')
    const release=await publishPlugin(path,draft.origin,draft.fingerprint)
    const previous=servingIdentity('dsh')
    if (inheritTrust===true && previous && current.origin===draft.origin &&
      current.certificate?.fingerprint && current.certificate.fingerprint!==draft.fingerprint) {
      const from=current.certificate.fingerprint
      const expires=Math.min(Date.parse(previous.leaf.validTo),Date.now()+30*24*60*60_000)
      const message=JSON.stringify(['vacp-dsh-pin-rotation-v1',draft.origin,from,draft.fingerprint,expires])
      await writeAtomicJson(join(path,'dsh-rotation.json'),{
        origin:draft.origin,from,to:draft.fingerprint,expires,certificate:previous.leaf.toString(),
        signature:sign('sha256',Buffer.from(message),previous.key).toString('base64'),previous:active?.id,
      } satisfies Rotation)
    } else if (inheritTrust===true && active && current.origin===draft.origin && current.certificate?.fingerprint===draft.fingerprint) {
      const existing=await readFile(join(generationDirectory(active.id),'dsh-rotation.json'),'utf8').catch(()=>null)
      if (existing) await writeAtomicJson(join(path,'dsh-rotation.json'),JSON.parse(existing))
      else await rm(join(path,'dsh-rotation.json'),{force:true})
    } else {
      await rm(join(path,'dsh-rotation.json'),{force:true})
    }
    const mobile=sharesDshCertificate() ? leaf : servingIdentity('mobile')?.leaf
    if (draft.origin.startsWith('https:') || mobile) {
      const fingerprint=draft.origin.startsWith('http:') && mobile ? certificateInfo(mobile).fingerprint : ''
      await writeAtomicJson(join(path,'android-pairing.json'),{v:2,name:process.env.VACP_PAIRING_NAME || 'VACP',origin:draft.origin,fingerprint})
    }
    if (path!==target) {
      await mkdir(join(deploymentDirectory(),'generations'),{recursive:true,mode:0o700})
      await rename(path,target)
    }
    const generation:Generation={id,origin:draft.origin,version:release.version,activatedAt:new Date().toISOString(),activatedBy:owner}
    await writeAtomicJson(join(deploymentDirectory(),'active.json'),generation)
  } catch (error) {
    if (error instanceof ConflictException) throw error
    logger.warn('Certificate publication failed: '+((error as NodeJS.ErrnoException).code ?? 'packaging error'))
    throw new ServiceUnavailableException('发布失败，请检查 API 上的插件源码、npm 和配对目录权限后重试')
  }
  changes.emit('change')
  logger.log('Activated DSH certificate '+draft.fingerprint+' by '+owner)
  return pairingStatus()
}
