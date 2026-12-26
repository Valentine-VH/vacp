import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { activeGeneration, certificateInfo, certificateValidity, deploymentDirectory, generationDirectory, identityFiles,
  publicOrigin, readIdentity, releaseDirectory, sharesDshCertificate, tunnelFiles } from '../apps/server/src/deployment-pairing.ts'
import { publishPlugin, writeAtomicJson } from '../apps/server/src/pairing-release.ts'

function fingerprint(files) {
  const {leaf}=readIdentity(files)
  if (certificateValidity(leaf)!=='valid') throw new Error('Certificate outside validity period. Open 系统 → 证书管理')
  return certificateInfo(leaf).fingerprint
}

async function deploy() {
  const active=activeGeneration()
  const origin=active?.origin ?? publicOrigin()
  if (!origin) {
    console.log('等待配置公开下载地址。请设置 VACP_PUBLIC_ORIGIN，或启动 API 后由超管在「系统 → 证书管理」确认地址并创建证书。')
    return
  }
  const name=(process.env.VACP_PAIRING_NAME || 'VACP').trim()
  if (!name || name.length>48) throw new Error('VACP_PAIRING_NAME must contain 1–48 characters')
  const state=active ? generationDirectory(active.id) : deploymentDirectory()
  const folder=active ? state : releaseDirectory()
  let pin
  try { pin=fingerprint(active ? identityFiles(state) : tunnelFiles('DSH')) }
  catch {
    console.log('等待有效的 DSH 配对证书。请启动 API，由超管登录「系统 → 证书管理」创建或更换证书。')
    return
  }
  const mobilePin=origin.startsWith('https:') ? '' : sharesDshCertificate() ? pin : fingerprint(tunnelFiles('MOBILE'))
  await mkdir(state,{recursive:true,mode:0o700})
  const release=await publishPlugin(folder,origin,pin)
  console.log('VAH '+release.vah.version+' · 构建 '+release.vah.build+' · '+join(folder,release.vah.filename)+'\nVAH package SHA-256: '+release.vah.sha256)
  const pairingPath=join(state,'android-pairing.json')
  await writeAtomicJson(pairingPath,{v:2,name,origin,fingerprint:mobilePin})
  console.log(origin+'\nDSH '+release.version+' · 构建 '+release.build+'\nDSH SHA-256: '+pin+'\n'+join(folder,release.filename)+'\nPackage SHA-256: '+release.sha256+'\nAndroid pairing: '+pairingPath)
}

try { await deploy() } catch (error) {
  console.error('VACP pairing deployment failed:',error.message)
  process.exitCode=1
}
