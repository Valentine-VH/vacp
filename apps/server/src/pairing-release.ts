import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const pluginSource = fileURLToPath(new URL('../../../plugins/dsh/',import.meta.url))

export async function generateCertificate(directory:string, origin:string) {
  const hostname=new URL(origin).hostname.replace(/^\[|\]$/g,'')
  if (!isIP(hostname) && !/^[a-z0-9.-]+$/i.test(hostname)) throw new Error('Invalid certificate hostname')
  const san=(isIP(hostname)?'IP:':'DNS:')+hostname
  await execute(process.env.VACP_OPENSSL_BIN || 'openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
    '-nodes','-days','365','-subj','/CN=VACP','-addext','subjectAltName='+san,'-keyout','key.pem','-out','cert.pem'],
    {cwd:directory,windowsHide:true,timeout:30000})
  await chmod(join(directory,'key.pem'),0o600)
}

export async function writeAtomicJson(path:string,value:unknown) {
  const temporary=path+'.'+randomUUID()
  try {
    await writeFile(temporary,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600})
    await rename(temporary,path)
  } finally { await rm(temporary,{force:true}) }
}

export async function publishPlugin(directory:string,origin:string,fingerprint:string) {
  await mkdir(directory,{recursive:true})
  const temporary=await mkdtemp(join(directory,'.pack-'))
  try {
    const manifest=JSON.parse(await readFile(join(pluginSource,'package.json'),'utf8'))
    if (!Number.isSafeInteger(manifest.vacpBuild) || manifest.vacpBuild<1) throw new Error('Invalid DSH plugin build')
    manifest.vacpDeployment={origin,fingerprint}
    await writeFile(join(temporary,'package.json'),JSON.stringify(manifest,null,2)+'\n')
    for (const file of manifest.files) await copyFile(join(pluginSource,file),join(temporary,file))
    // Include the pinned transport runtime so desktop installs and certificate rotations work offline.
    const undiciPackage = createRequire(import.meta.url).resolve('undici/package.json')
    const runtime = JSON.parse(await readFile(undiciPackage,'utf8'))
    if (runtime.version !== manifest.dependencies.undici) throw new Error('DSH transport dependency version mismatch')
    await cp(dirname(undiciPackage), join(temporary,'node_modules','undici'), {
      recursive:true, filter:source=>!source.slice(dirname(undiciPackage).length).split(/[\\/]/).includes('node_modules'),
    })
    const args=['pack','--offline','--ignore-scripts','--silent']
    const options={cwd:temporary,windowsHide:true,timeout:60000,
      env:{...process.env,npm_config_cache:join(temporary,'.npm-cache')}}
    if (process.platform==='win32') await execute('cmd.exe',['/d','/c','npm.cmd',...args],options)
    else await execute('npm',args,options)
    const filename='vacp-plugin-dsh-'+manifest.version+'.tgz'
    // Keep the public download URL stable across npm package renames.
    const archive=join(temporary,manifest.name.slice(1).replace('/','-')+'-'+manifest.version+'.tgz')
    const sha256=createHash('sha256').update(await readFile(archive)).digest('hex')
    await writeAtomicJson(join(directory,filename+'.'+sha256+'.pairing.json'),{origin,fingerprint,sha256,build:manifest.vacpBuild})
    await rename(archive,join(directory,filename))
    return {filename,sha256,version:manifest.version as string,build:manifest.vacpBuild as number}
  } finally { await rm(temporary,{recursive:true,force:true}) }
}
