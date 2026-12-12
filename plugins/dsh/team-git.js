import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve, isAbsolute, sep } from 'node:path'

const run=promisify(execFile)
const id=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const maxFile=256*1024, maxFiles=40, maxDiff=32000
const sensitive=/(^|\/)(?:\.git|\.ssh|\.aws|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_(?:rsa|ed25519)|credentials?(?:\..*)?|secrets?(?:\..*)?|.*\.(?:key|pem|p12|pfx))($|\/)/i
const empty=Buffer.alloc(0)

// Chat reads only the existing DSH log. Never resolve paths supplied by a browser,
// replay file contents or include the raw arguments of a write.
export function sessionFileChanges(page) {
  const results=new Map(),calls=[]
  for (const {event} of page.records) {
    const data=event?.data
    if (event?.type==='tool/call' && ['read','write','edit','apply_patch'].includes(data?.name) && data.callId) calls.push(event)
    if (event?.type==='tool/result') {
      const id=data?.message?.source?.callId??data?.message?.toolCallId??data?.callId
      if (id) results.set(id,data)
    }
  }
  const files=[]
  let remaining=32000,truncated=page.hasMore===true
  for (const {seq,data} of calls.reverse()) {
    const result=results.get(data.callId)
    const meta=result?.meta
    let args
    try {args=JSON.parse(data.arguments)} catch {continue}
    const patch=data.name==='apply_patch'
    const paths=patch ? [...String(args?.input??'').matchAll(/^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/gm)]
      .map(m=>({path:m[2],op:({'Add File':'create','Update File':'edit','Delete File':'delete','Move to':'move'})[m[1]]})) :
      [{path:args?.file_path??args?.path??meta?.path,op:meta?.operation==='create'?'create':data.name}]
    for (const {path,op} of paths) {
      if (typeof path!=='string' || !path || sensitive.test(path.replaceAll('\\','/'))) continue
      if (files.length>=60) {truncated=true;break}
      const failed=result?.message?.isError || result?.error || meta?.stopped
      const item={seq,path:path.slice(0,320),op,state:!result?'pending':failed?'failed':'completed',hunks:[]}
      if (!failed && data.name!=='read' && Array.isArray(meta?.diffs)) {
        for (const d of meta.diffs) {
          if (typeof d?.path!=='string' || typeof d.newText!=='string' || !(d.oldText===null||typeof d.oldText==='string')) continue
          if (patch && !(d.path===path || d.path.replaceAll('\\','/').endsWith('/'+path.replaceAll('\\','/')))) continue
          if (sensitive.test(d.path.replaceAll('\\','/'))) continue
          if (remaining<=0 || item.hunks.length>=10) {truncated=true;break}
          const max=Math.min(4000,Math.floor(remaining/2))
          const before=(d.oldText??'').slice(0,max),after=d.newText.slice(0,max)
          if ((d.oldText?.length??0)>max || d.newText.length>max) truncated=true
          remaining-=before.length+after.length
          item.hunks.push({before,after})
        }
      }
      files.push(item)
    }
  }
  return {files,truncated}
}

function inside(root,path) {
  const rel=relative(root,path)
  return !!rel && !isAbsolute(rel) && rel!=='..' && !rel.startsWith('..'+sep)
}
async function git(cwd,signal,...args) {
  const env={...process.env,GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_LITERAL_PATHSPECS:'1'}
  for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_COMMON_DIR','GIT_INDEX_FILE','GIT_EXTERNAL_DIFF','GIT_OBJECT_DIRECTORY']) delete env[key]
  const result=await run('git',['--no-pager','-c','core.longpaths=true','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],
    {cwd,env,windowsHide:true,maxBuffer:2*1024*1024,timeout:15000,signal,encoding:'buffer'})
  return result.stdout
}
async function line(cwd,signal,...args) {
  return (await git(cwd,signal,...args)).toString().trimEnd()
}
async function repository(cwd,signal) {
  const top=await line(cwd,signal,'rev-parse','--show-toplevel')
  if (relative(await realpath(cwd),await realpath(top))!=='') throw Error('Room must be the repository root')
  const hash=await line(cwd,signal,'rev-parse','--verify','HEAD^{commit}')
  if (!/^[a-f0-9]{40,64}$/.test(hash)) throw Error('Missing Git base')
  return hash
}

// Worktree paths and branch names are derived exclusively from server-generated ids.
// Never reset, clean, switch or remove a previous checkout.
async function checkout(root,source,key,signal) {
  const branch='vacp/'+key
  const parent=join(root,'worktrees')
  await mkdir(parent,{recursive:true})
  if (relative(await realpath(root),await realpath(parent))!=='worktrees') throw Error('Invalid worktree root')
  const cwd=join(parent,key)
  const exists=await lstat(cwd).catch(e=>{if(e.code!=='ENOENT')throw e})
  if (!exists) {
    // Removing a clean worktree leaves its branch intact. Reattach that branch
    // without overriding Git's refusal if it is checked out somewhere else.
    const ref='refs/heads/'+branch
    const retained=await line(source,signal,'for-each-ref','--format=%(refname)',ref)===ref
    if (retained) await git(source,signal,'worktree','add','--',cwd,branch)
    else await git(source,signal,'worktree','add','-b',branch,'--',cwd,'HEAD')
  }
  if (relative(await realpath(parent),await realpath(cwd))!==key) throw Error('Invalid checkout')
  const common=async dir=>realpath(resolve(dir,await line(dir,signal,'rev-parse','--git-common-dir')))
  if (relative(await common(source),await common(cwd))!=='' ||
      await line(cwd,signal,'symbolic-ref','--short','HEAD')!==branch) throw Error('Unexpected task branch')
  return {cwd,branch}
}

async function paths(cwd,base,signal) {
  const files=new Set()
  for (const args of [['diff','--no-ext-diff','--no-textconv','--name-only','--no-renames','-z',base,'--'],
    ['ls-files','--others','--exclude-standard','-z']]) {
    for (const name of (await git(cwd,signal,...args)).toString().split('\0')) {
      if (name) files.add(name)
    }
  }
  return files
}
function allowed(name) {
  return name.length<=320 && !/[\x00-\x1f\\:\ufffd]/.test(name) && !name.split('/').some(part=>part==='..'||part==='.') && !sensitive.test(name)
}
async function file(cwd,name) {
  const path=resolve(cwd,name)
  if (!inside(cwd,path)) throw Error('Invalid path')
  const stat=await lstat(path).catch(e=>{if(e.code!=='ENOENT')throw e})
  if (!stat) return null
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1 || stat.size>maxFile ||
    relative(await realpath(cwd),await realpath(path))!==relative(cwd,path)) throw Error('Skipped file')
  const f=await open(path,'r')
  try {
    const s=await f.stat()
    if (s.ino!==stat.ino || s.dev!==stat.dev || s.size>maxFile) throw Error('Changed file')
    const bytes=Buffer.alloc(s.size)
    const result=await f.read(bytes,0,s.size,0)
    if (result.bytesRead!==s.size) throw Error('Short read')
    return bytes
  } finally {await f.close()}
}
async function original(cwd,base,name,signal) {
  const entry=await line(cwd,signal,'ls-tree','-z',base,'--',name)
  if (!entry) return null
  const blob=/^100(?:644|755) blob ([a-f0-9]{40,64})\t/.exec(entry)
  if (!blob || Number(await line(cwd,signal,'cat-file','-s',blob[1]))>maxFile) throw Error('Skipped blob')
  return git(cwd,signal,'cat-file','blob',blob[1])
}
async function patch(dir,before,after,signal) {
  if (before.includes(0) || after.includes(0)) return undefined
  await writeFile(join(dir,'before'),before)
  await writeFile(join(dir,'after'),after)
  try {
    await git(dir,signal,'diff','--no-index','--no-color','--no-ext-diff','--no-textconv','--','before','after')
    return ''
  } catch (e) {
    if (e.code!==1 || !e.stdout) throw e
    const diff=e.stdout.toString()
    const start=diff.indexOf('@@ ')
    return start===-1?undefined:diff.slice(start)
  }
}

export async function beginTeamGit(root,source,job,signal) {
  const {gitMode,boardTaskId,targetAgentId}=job.context
  if (!['diff','worktree'].includes(gitMode) || !id.test(boardTaskId) || !id.test(targetAgentId) ||
      !inside(await realpath(root),await realpath(source))) throw Error('Invalid Team repository')
  const head=await repository(source,signal)
  const isolated=gitMode==='worktree'
  // Keep the ref and Git's internal .git/worktrees path short on Windows.
  const key=createHash('sha256').update(boardTaskId+'/'+targetAgentId).digest('hex').slice(0,24)
  const {cwd,branch}=isolated ? await checkout(root,source,key,signal) : {cwd:source}
  const base=isolated?await repository(cwd,signal):head
  const dirty=await paths(cwd,base,signal)
  const previous=new Map()
  for (const name of [...dirty].filter(allowed).slice(0,maxFiles)) {
    try {previous.set(name,await file(cwd,name))} catch { /* Do not expose an unreadable baseline. */ }
  }
  return {cwd,branch,async finish(){
    const deadline=AbortSignal.timeout(12000)
    const result={base,branch,files:[],skipped:0,truncated:false}
    let temp,remaining=maxDiff
    try {
      const end=await repository(cwd,deadline)
      result.head=end
      if (branch && await line(cwd,deadline,'symbolic-ref','--short','HEAD')!==branch) throw Error('Branch changed')
      const names=await paths(cwd,base,deadline)
      for (const name of dirty) names.add(name)
      temp=await mkdtemp(join(tmpdir(),'vacp-compare-'))
      for (const name of names) {
        if (deadline.aborted || result.files.length>=maxFiles || remaining<=0) { result.truncated=true;break }
        if (!allowed(name) || (dirty.has(name)&&!previous.has(name))) {result.skipped++;continue}
        try {
          const a=dirty.has(name)?previous.get(name):await original(cwd,base,name,deadline)
          const b=await file(cwd,name)
          if ((a===null && b===null) || (a && b && a.equals(b))) continue
          const diff=await patch(temp,a??empty,b??empty,deadline)
          const limit=Math.min(remaining,12000)
          if (diff && diff.length>limit) result.truncated=true
          result.files.push({name,status:a===null?'added':b===null?'deleted':'modified',diff:diff?.slice(0,limit)})
          remaining-=Math.min(limit,diff?.length??0)
        } catch {result.skipped++}
      }
    } catch {result.incomplete=true}
    finally {if(temp)await rm(temp,{recursive:true,force:true}).catch(()=>{})}
    return result
  }}
}
