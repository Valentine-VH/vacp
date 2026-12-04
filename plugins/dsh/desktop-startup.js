import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execute=promisify(execFile)
const equalPath=(a,b)=>resolve(a).toLowerCase()===resolve(b).toLowerCase()

export async function desktopLauncher(profile,env=process.env,executable=process.execPath) {
  if (process.platform!=='win32' || env.ELECTRON_RUN_AS_NODE!=='1') return
  const desktop=env.DSH_DESKTOP_NODE_EXECUTABLE || executable
  const home=dirname(dirname(profile))
  if (!equalPath(profile,join(home,'profiles','desktop'))) return
  let target,label
  if (equalPath(home,join(homedir(),'.dsh')) && !env.DSH_DESKTOP_USER_DATA_DIR &&
      basename(desktop).toLowerCase()==='deepseek harness.exe') {
    target=desktop
    label='DSH Desktop'
  } else {
    const lab=dirname(home)
    if (!env.DSH_DESKTOP_USER_DATA_DIR || !equalPath(home,join(lab,'home')) ||
        !equalPath(env.DSH_DESKTOP_USER_DATA_DIR,join(lab,'electron-user-data')) ||
        !resolve(desktop).toLowerCase().startsWith(resolve(lab,'source').toLowerCase()+'\\')) return
    target=join(lab,'后台启动.vbs')
    label='DSH 本地构建'
  }
  if (!(await stat(target).catch(()=>null))?.isFile()) return
  const id=createHash('sha256').update(resolve(profile).toLowerCase()).digest('hex').slice(0,16)
  return {target,label,filename:'VACP DSH '+id+'.lnk'}
}

// The owner route accepts only a boolean. File name, executable and working directory
// are derived locally from this Desktop profile and never supplied by the Web client.
const shortcutScript=String.raw`
$ErrorActionPreference='Stop'
$folder=if ($env:VACP_STARTUP_FOLDER) { $env:VACP_STARTUP_FOLDER } else { [Environment]::GetFolderPath('Startup') }
if (!$folder) { throw 'Startup folder unavailable' }
$path=Join-Path $folder $env:VACP_STARTUP_NAME
$shell=New-Object -ComObject WScript.Shell
$present=Test-Path -LiteralPath $path -PathType Leaf
if ($present) {
  $link=$shell.CreateShortcut($path)
  if ($link.Description -ne 'VACP DSH Desktop startup' -or $link.TargetPath -ne $env:VACP_STARTUP_TARGET -or $link.Arguments) { throw 'Shortcut conflict' }
}
if ($env:VACP_STARTUP_ACTION -eq 'on' -and !$present) {
  [void][IO.Directory]::CreateDirectory($folder)
  $link=$shell.CreateShortcut($path)
  $link.TargetPath=$env:VACP_STARTUP_TARGET
  $link.WorkingDirectory=[IO.Path]::GetDirectoryName($env:VACP_STARTUP_TARGET)
  $link.Description='VACP DSH Desktop startup'
  $link.Save()
} elseif ($env:VACP_STARTUP_ACTION -eq 'off' -and $present) {
  Remove-Item -LiteralPath $path
}
if (Test-Path -LiteralPath $path -PathType Leaf) { 'on' } else { 'off' }
`

export async function desktopStartup(launcher,enabled,folder) {
  if (!launcher) return {supported:false,enabled:false}
  const shell=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
  const {stdout}=await execute(shell,['-NoProfile','-NonInteractive','-Command',shortcutScript],{
    windowsHide:true,timeout:10000,env:{...process.env,VACP_STARTUP_FOLDER:folder??'',
      VACP_STARTUP_NAME:launcher.filename,VACP_STARTUP_TARGET:launcher.target,
      VACP_STARTUP_ACTION:enabled===undefined?'read':enabled?'on':'off'},
  })
  return {supported:true,enabled:stdout.trim()==='on',label:launcher.label}
}
