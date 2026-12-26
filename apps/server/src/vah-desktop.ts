import { createHash } from 'node:crypto'
import { lstat, open, readFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'

type DesktopRelease = {
  version:string
  build:number
  filename:string
  bytes:number
  sha256:string
  pluginSha256:string
}

const digest = /^[0-9a-f]{64}$/
const missing = (error:unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT'
let verified: {key:string; hash:string} | undefined

async function hashFile(file:FileHandle) {
  const hash=createHash('sha256')
  for await (const part of file.createReadStream({start:0,autoClose:false})) hash.update(part)
  return hash.digest('hex')
}

export function desktopRelease(input:unknown, pluginSha256:string): DesktopRelease | null {
  if (!input || typeof input !== 'object') return null
  const {version,build,filename,bytes,sha256,pluginSha256:paired} = input as DesktopRelease
  if (typeof version !== 'string' || !/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.test(version) ||
      !Number.isSafeInteger(build) || build < 1 || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 512*1024*1024 ||
      filename !== `vah-desktop-${version}-b${build}-win32-x64.zip` ||
      typeof sha256 !== 'string' || !digest.test(sha256) || !digest.test(pluginSha256) || paired !== pluginSha256) return null
  return {version,build,filename,bytes,sha256,pluginSha256}
}

// The current, verified plugin binds the included preset to this VACP instance.
// A new certificate or plugin supersedes desktop bundles with an obsolete preset.
export async function desktopArchive(folder:string, pluginSha256:string, requested?:string) {
  let file:FileHandle | undefined
  try {
    const manifest=join(folder,'vah-desktop.json')
    const receipt=await lstat(manifest)
    if (!receipt.isFile() || receipt.size > 4096) return null
    const release=desktopRelease(JSON.parse(await readFile(manifest,'utf8')),pluginSha256)
    if (!release || (requested !== undefined && requested !== release.filename)) return null
    const path=join(folder,release.filename)
    if (!(await lstat(path)).isFile()) return null
    file=await open(path,'r')
    const info=await file.stat({bigint:true})
    if (!info.isFile() || info.size !== BigInt(release.bytes)) return null
    const key=[path,info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':')
    // Avoid hashing a large file on each page load. Recheck the same descriptor
    // that will actually be streamed on every explicit download.
    const hash=requested === undefined && verified?.key===key ? verified.hash : await hashFile(file)
    if (hash !== release.sha256) return null
    verified={key,hash}
    if (requested === undefined) return {release}
    const stream=file.createReadStream({start:0})
    file=undefined
    return {release,stream}
  } catch (error) {
    if (missing(error) || error instanceof SyntaxError) return null
    throw error
  } finally { await file?.close() }
}
