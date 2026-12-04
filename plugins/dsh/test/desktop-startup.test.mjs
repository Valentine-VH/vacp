import assert from 'node:assert/strict'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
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
