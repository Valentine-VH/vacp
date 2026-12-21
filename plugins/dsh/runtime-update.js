import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

// A fresh directory gives every relative import (including package.json) a
// distinct ESM URL. A query on host.js alone would reuse the old dependencies.
export async function prepareRuntime(profile, current, build) {
  const root=join(profile,'node_modules','@vacp','dsh-vacp')
  const file=join(root,'package.json')
  const data=await readFile(file,'utf8')
  const next=JSON.parse(data)
  if (next.name!==current.name || next.version!==current.version || next.vacpBuild!==build ||
      next.vacpRuntime!==1 || !Array.isArray(next.files) ||
      ['dsh','exports','dependencies','vacpDeployment'].some(key=>JSON.stringify(next[key])!==JSON.stringify(current[key])))
    throw Error('插件入口或依赖已变更')
  const parent=join(profile,'vacp-updates')
  await mkdir(parent,{recursive:true})
  const dir=await mkdtemp(join(parent,'runtime-'))
  const clear=()=>rm(dir,{recursive:true,force:true}).catch(()=>{})
  try {
    await writeFile(join(dir,'package.json'),data)
    for (const name of next.files) {
      if (!/^[a-z0-9-]+\.js$/.test(name)) continue
      await writeFile(join(dir,name),await readFile(join(root,name)))
    }
    const dep=createRequire(file).resolve('undici/package.json')
    if (JSON.parse(await readFile(dep,'utf8')).version!==next.dependencies.undici)
      throw Error('传输依赖版本不匹配')
    await cp(dirname(dep),join(dir,'node_modules','undici'),{recursive:true})
    const mod=await import(pathToFileURL(join(dir,'host.js')).href)
    if (typeof mod.mountRuntime!=='function') throw Error('插件入口不可用')
    return {mount:mod.mountRuntime,clear}
  } catch (error) { await clear(); throw error }
}

export async function startRuntime(ctx, initial, manifest, prepare=prepareRuntime, commands={}) {
  let stopped=false, switching=false, active
  ctx.effect(()=>()=>{stopped=true;return active?.clear?.()})
  async function start(source) {
    let ready=false
    const fiber=ctx.inject([],async scope=>{
      await source.mount(scope,replace,commands)
      ready=true
    })
    try {
      await fiber
      if (!ready || stopped) throw Error('插件启动未完成')
      active={...source,fiber}
    } catch (error) { await fiber.dispose(); throw error }
  }
  async function replace(build,idle) {
    if (stopped || switching || !active || !idle()) return 'busy'
    switching=true
    const previous=active
    let next
    try {
      next=await prepare(ctx.profileContext.dir,manifest,build)
      if (stopped || !idle()) return 'busy'
      await previous.fiber.dispose()
      try { await start(next) }
      catch (error) {
        if (!stopped) await start(previous)
        throw error
      }
      next=undefined
      await previous.clear?.()
      return 'applied'
    } catch (error) {
      ctx.logger.warn('VACP 未能切换运行版本，请重启 DSH。%s',error.message)
      return 'restart'
    } finally { await next?.clear(); switching=false }
  }
  await start({mount:initial})
}
