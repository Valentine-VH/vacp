import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { releaseDirectory } from '../apps/server/src/deployment-pairing.ts'

const {values} = parseArgs({options:{
  apk:{type:'string'}, notes:{type:'string',default:''}, 'build-tools':{type:'string'},
}})
if (!values.apk || values.notes.length>1000) throw new Error('用法：pnpm publish:android --apk <已签名 APK> [--notes <更新说明>]')
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
let tools = values['build-tools']
if (!tools && sdk) {
  const root = join(sdk,'build-tools')
  const versions = (await readdir(root,{withFileTypes:true}))
    .filter(item=>item.isDirectory() && /^\d+\.\d+\.\d+$/.test(item.name))
    .map(item=>item.name).sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))
  if (versions.length) tools=join(root,versions[0])
}
if (!tools) throw new Error('请设置 ANDROID_HOME 或传入 --build-tools')
const destination=releaseDirectory()
await mkdir(destination,{recursive:true})
const stage=await mkdtemp(join(destination,'.android-publish-'))
try {
  const pending=join(stage,'app.apk')
  await copyFile(resolve(values.apk),pending)
  const info=await stat(pending)
  if (!info.isFile() || info.size<1 || info.size>100*1024*1024) throw new Error('APK 大小不符合发布要求')
  const aapt=join(resolve(tools),process.platform==='win32'?'aapt.exe':'aapt')
  const badging=execFileSync(aapt,['dump','badging',pending],{encoding:'utf8'})
  const [,name,code,version]=/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m.exec(badging)??[]
  const versionCode=Number(code)
  if (name!=='space.vacp.mobile' || !/^(0|[1-9]\d{0,5})(\.(0|[1-9]\d{0,5})){2}$/.test(version??'') ||
    !Number.isInteger(versionCode) || versionCode<1 || versionCode>2_100_000_000 || /^application-debuggable\r?$/m.test(badging)) {
    throw new Error('APK 必须是 VACP 正式发行构建，且有有效的版本及构建号')
  }
  const java=process.env.JAVA_HOME ? join(process.env.JAVA_HOME,'bin',process.platform==='win32'?'java.exe':'java') : 'java'
  function signers(path) {
    const result=execFileSync(java,['-jar',join(resolve(tools),'lib','apksigner.jar'),'verify','--print-certs',path],{encoding:'utf8'})
    const digests=[...result.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})\r?$/gm)].map(match=>match[1]).sort()
    if (!digests.length) throw new Error('无法识别 APK 签名证书')
    return digests.join(',')
  }
  const signer=signers(pending)
  const lockPath=join(destination,'.android-publish-lock')
  await mkdir(lockPath)
  try {
    const manifestPath=join(destination,'android-update.json')
    const previous=await readFile(manifestPath,'utf8').then(JSON.parse,error=>{
      if (error.code!=='ENOENT') throw error
      return null
    })
    let compatibleApks=[]
    if (previous) {
      if (versionCode<=previous.versionCode) throw new Error('构建号必须大于当前已发布版本')
      const base=`vacp-android-${previous.version}`
      const file=previous.filename ?? base+'.apk'
      if (typeof previous.version!=='string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(previous.version) ||
        !Number.isInteger(previous.versionCode) || (file!==base+'.apk' && file!==base+'-b'+previous.versionCode+'.apk') ||
        signers(join(destination,file))!==signer) {
        throw new Error('新 APK 必须使用当前正式包的签名证书')
      }
      const comparator=new URL('../apps/mobile-android/android/app/src/main/java/space/vacp/mobile/NativeCompatibility.java',import.meta.url)
      const compatible=execFileSync(java,[fileURLToPath(comparator),join(destination,file),String(previous.versionCode),pending,String(versionCode)],{encoding:'utf8'}).trim()==='true'
      if (compatible) compatibleApks=[previous.sha256,...(previous.compatibleApks??[])].slice(0,128)
    }
    const digest=createHash('sha256')
    for await (const chunk of createReadStream(pending)) digest.update(chunk)
    const sha256=digest.digest('hex')
    const manifest=join(stage,'android-update.json')
    const filename=`vacp-android-${version}-b${versionCode}.apk`
    await writeFile(manifest,JSON.stringify({version,versionCode,filename,sha256,compatibleApks,notes:values.notes},null,2)+'\n')
    await rename(pending,join(destination,filename))
    await rename(manifest,manifestPath)
    console.log(`已发布 ${filename} · 构建 ${versionCode} · SHA-256 ${sha256}`)
  } finally { await rm(lockPath,{recursive:true,force:true}) }
} finally { await rm(stage,{recursive:true,force:true}) }
