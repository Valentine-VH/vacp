import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {delimiter,isAbsolute,join} from 'node:path'
import {homedir,tmpdir} from 'node:os'
import {access,constants} from 'node:fs/promises'

const execute=promisify(execFile)
const options={windowsHide:true,timeout:3500,maxBuffer:128*1024,cwd:tmpdir(),encoding:'utf8'}
async function locate() {
  const win=process.platform==='win32'
  const paths=(process.env.PATH??'').split(delimiter).filter(isAbsolute)
  paths.push(join(homedir(),'.local','bin'))
  if (!win) paths.push('/opt/homebrew/bin','/usr/local/bin','/Applications/Codex.app/Contents/Resources')
  for (const dir of new Set(paths)) {
    const file=join(dir,win?'codex.exe':'codex')
    try { await access(file,constants.X_OK); return file } catch {}
  }
  if (win) {
    // Desktop DSH may not inherit the PATH that Codex adds to its own terminals.
    try {
      const ps=join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe')
      const {stdout}=await execute(ps,['-NoProfile','-NonInteractive','-Command',
        '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'],options)
      const root=stdout.trim()
      if (isAbsolute(root)) {
        const file=join(root,'app','resources','codex.exe')
        await access(file,constants.X_OK)
        return file
      }
    } catch {}
  }
}

export async function detectCodex(find=locate,run=execute) {
  const file=await find()
  if (!file) return {status:'missing'}
  const invoke=args=>run(file,args,options).then(({stdout,stderr})=>stdout+'\n'+stderr)
  try {
    const version=(await invoke(['--version'])).match(/\bcodex(?:-cli)?\s+(\d+\.\d+\.\d+[\w.-]*)/i)?.[1]
    if (!version) return {status:'unknown'}
    const [login,help]=await Promise.all([
      invoke(['login','status']).catch(error=>error.code===1 && /not logged in/i.test(error.stderr+' '+error.stdout)?'Not logged in':''),
      invoke(['exec','--help']).catch(()=>'')
    ])
    const auth=/not logged in/i.test(login)?'signed-out':/logged in/i.test(login)?'signed-in':'unknown'
    const readOnly=help.includes('--sandbox') && help.includes('read-only')
    return {version,auth,readOnly,status:readOnly && auth==='signed-in'?'ready':'incomplete'}
  } catch {return {status:'unknown'}}
}

let pending
export function localCodexStatus(){
  return pending??=detectCodex().catch(()=>({status:'unknown'})).finally(()=>{pending=undefined})
}
