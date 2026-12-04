import assert from 'node:assert/strict'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {desktopLauncher,desktopStartup} from '../desktop-startup.js'

test('Windows startup resolves the current Desktop and manages only its own shortcut', {skip:process.platform!=='win32'}, async t=>{
  const lab=await mkdtemp(join(tmpdir(),'vacp startup '))
  t.after(()=>rm(lab,{recursive:true,force:true}))
  const profile=join(lab,'home','profiles','desktop')
  const userData=join(lab,'electron-user-data')
  const desktop=join(lab,'source','electron.exe')
  const env={ELECTRON_RUN_AS_NODE:'1',DSH_DESKTOP_USER_DATA_DIR:userData}
  const target=join(lab,'后台启动.vbs')
  await writeFile(target,'')
  const launcher=await desktopLauncher(profile,env,desktop)
  assert.equal(launcher.target,target)
  assert.equal(await desktopLauncher(profile,env,join(lab,'other','electron.exe')),undefined)
  assert.equal(await desktopLauncher(profile,{},desktop),undefined)
  const installed=join(lab,'DeepSeek Harness.exe')
  await writeFile(installed,'')
  const daily=await desktopLauncher(join(homedir(),'.dsh','profiles','desktop'),{ELECTRON_RUN_AS_NODE:'1'},installed)
  assert.equal(daily.target,installed)
  assert.notEqual(daily.filename,launcher.filename)
  const folder=join(lab,'startup')
  await mkdir(folder)
  assert.equal((await desktopStartup(launcher,undefined,folder)).enabled,false)
  assert.equal((await desktopStartup(launcher,true,folder)).enabled,true)
  assert.equal((await desktopStartup(launcher,undefined,folder)).enabled,true)
  assert.equal((await desktopStartup(launcher,true,folder)).enabled,true)
  await assert.rejects(desktopStartup({...launcher,target:installed},false,folder),/Shortcut conflict/)
  assert.equal((await desktopStartup(launcher,false,folder)).enabled,false)
})

test('macOS startup accepts a packaged desktop and leaves foreign LaunchAgents alone',async t=>{
  const lab=await mkdtemp(join(tmpdir(),'vacp mac & '))
  t.after(()=>rm(lab,{recursive:true,force:true}))
  const bundle=join(lab,'DeepSeek Harness.app')
  const bin=join(bundle,'Contents','MacOS')
  const executable=join(bin,'DeepSeek Harness')
  const profile=join(homedir(),'.dsh','profiles','desktop')
  const env={ELECTRON_RUN_AS_NODE:'1'}
  await mkdir(bin,{recursive:true})
  await writeFile(executable,'')
  await writeFile(join(bundle,'Contents','Info.plist'),'')
  assert.equal(await desktopLauncher(profile,env,executable,'linux'),undefined)
  assert.equal(await desktopLauncher(profile,{},executable,'darwin'),undefined)
  assert.equal(await desktopLauncher(profile,{...env,DSH_DESKTOP_USER_DATA_DIR:lab},executable,'darwin'),undefined)
  const launcher=await desktopLauncher(profile,env,executable,'darwin')
  assert.equal(launcher.target,bundle)
  const folder=join(lab,'LaunchAgents')
  const path=join(folder,launcher.filename)
  assert.equal((await desktopStartup(launcher,undefined,folder)).enabled,false)
  assert.equal((await desktopStartup(launcher,true,folder)).enabled,true)
  assert.match(await readFile(path,'utf8'),/&amp;.*DeepSeek Harness\.app/)
  assert.equal((await desktopStartup(launcher,undefined,folder)).enabled,true)
  assert.equal((await desktopStartup(launcher,false,folder)).enabled,false)
  await writeFile(path,'foreign')
  await assert.rejects(desktopStartup(launcher,false,folder),/LaunchAgent conflict/)
  assert.equal(await readFile(path,'utf8'),'foreign')
})
