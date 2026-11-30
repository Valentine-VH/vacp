import { createPrivateKey, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createSecureContext } from 'node:tls'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../../', import.meta.url))

export function publicOrigin() {
  const address = process.env.VACP_PUBLIC_ORIGIN?.trim()
  if (!address) return undefined
  return normalizePublicOrigin(address)
}

export function normalizePublicOrigin(address: string) {
  if (address.length > 512 || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(address)) {
    throw new Error('VACP_PUBLIC_ORIGIN must be an HTTP(S) origin with an optional port')
  }
  const url = new URL(address)
  if (!url.hostname || url.port === '0') throw new Error('Invalid VACP_PUBLIC_ORIGIN')
  return url.origin
}

export const deploymentDirectory = () => resolve(root, process.env.VACP_DEPLOY_DIR || '.vacp-deploy')
// Existing deployments may use working-directory-relative paths. A paired deployment
// resolves relative paths from the project root in both the packager and the server.
const configuredPath = (value: string) => resolve(publicOrigin() ? root : process.cwd(), value)
export const releaseDirectory = () => process.env.VACP_AGENT_PLUGIN_DIR
  ? configuredPath(process.env.VACP_AGENT_PLUGIN_DIR) : resolve(root, 'plugins/releases')

type TunnelFiles = { cert: string; key: string }

export function tunnelFiles(client: 'DSH' | 'MOBILE'): TunnelFiles | undefined {
  const cert = process.env['VACP_' + client + '_TLS_CERT']
  const key = process.env['VACP_' + client + '_TLS_KEY']
  if (cert && key) return { cert: configuredPath(cert), key: configuredPath(key) }
  if (cert || key) throw new Error('Set both VACP_' + client + '_TLS_CERT and VACP_' + client + '_TLS_KEY')
  const origin = publicOrigin()
  if (!origin) return undefined
  if (client === 'MOBILE') return origin.startsWith('http:') ? tunnelFiles('DSH') : undefined
  const directory = resolve(deploymentDirectory(), 'tls')
  return { cert: resolve(directory, 'cert.pem'), key: resolve(directory, 'key.pem') }
}

export function readIdentity(files: TunnelFiles) {
  const cert = readFileSync(files.cert)
  const key = readFileSync(files.key)
  const leaf = new X509Certificate(cert)
  if (!leaf.checkPrivateKey(createPrivateKey(key))) throw new Error('Certificate and private key do not match: ' + files.cert)
  createSecureContext({cert,key,minVersion:'TLSv1.3'})
  return { cert, key, leaf }
}

export function certificateInfo(leaf: X509Certificate) {
  return {
    fingerprint: leaf.fingerprint256.replaceAll(':', '').toLowerCase(),
    validFrom: new Date(leaf.validFrom).toISOString(),
    validTo: new Date(leaf.validTo).toISOString(),
  }
}

export type TunnelIdentity = ReturnType<typeof readIdentity>
export type Generation = { id:string; origin:string; version:string; activatedAt:string; activatedBy:string }
export const generationId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
export const generationDirectory = (id:string) => {
  if (!generationId.test(id)) throw new Error('Invalid certificate generation')
  return join(deploymentDirectory(),'generations',id)
}
export function activeGeneration(): Generation | undefined {
  let data
  try { data=readFileSync(join(deploymentDirectory(),'active.json'),'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') return; throw error }
  const value=JSON.parse(data)
  if (!generationId.test(value.id) || typeof value.origin!=='string' || normalizePublicOrigin(value.origin)!==value.origin ||
      typeof value.version!=='string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value.version)) throw new Error('Invalid active certificate')
  return value
}

export function identityFiles(directory:string): TunnelFiles {
  return {cert:join(directory,'cert.pem'),key:join(directory,'key.pem')}
}

export function sharesDshCertificate() {
  if (!process.env.VACP_MOBILE_TLS_CERT && !process.env.VACP_MOBILE_TLS_KEY) return true
  if (!process.env.VACP_MOBILE_TLS_CERT || !process.env.VACP_MOBILE_TLS_KEY) return false
  if (!!process.env.VACP_DSH_TLS_CERT!==!!process.env.VACP_DSH_TLS_KEY) return false
  const dsh=tunnelFiles('DSH'), mobile=tunnelFiles('MOBILE')
  return !!dsh && dsh.cert===mobile?.cert && dsh.key===mobile.key
}

export function certificateValidity(leaf:X509Certificate, now=Date.now()) {
  if (now<Date.parse(leaf.validFrom)) return 'not_yet_valid'
  if (now>=Date.parse(leaf.validTo)) return 'expired'
  return 'valid'
}
