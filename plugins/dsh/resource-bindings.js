import {createHash,randomUUID} from 'node:crypto'
import {readFile,writeFile,rename,mkdir,readdir} from 'node:fs/promises'
import {join} from 'node:path'

export function groupForSession(groups,id) {
  const matches=groups.filter(group=>group.sessionIds.includes(id))
  return matches.length===1 ? matches[0].id : undefined
}
function bindingFile(profile,origin,email,group) {
  const key=createHash('sha256').update(JSON.stringify([new URL(origin).origin,email.trim().toLowerCase(),group])).digest('hex')
  return join(profile,'vacp-resource-bindings',key+'.json')
}
export async function readBinding(profile,origin,email,group) {
  const path=bindingFile(profile,origin,email,group)
  try {return JSON.parse(await readFile(path,'utf8'))}
  catch(error){if(error.code==='ENOENT')return null;throw error}
}
export async function writeBinding(profile,account,group,binding) {
  const path=bindingFile(profile,account.serverAddress,account.email,group)
  await mkdir(join(profile,'vacp-resource-bindings'),{recursive:true,mode:0o700})
  const next=path+'.'+randomUUID()
  await writeFile(next,JSON.stringify(binding),{mode:0o600})
  await rename(next,path)
}

const grants=new Map()

// One file per override keeps edits to different resources independent,
// including edits from a separate CLI process.
export function sessionResources(profile,origin,email,group,workspace,session) {
  if(!session || !group || !workspace)throw new Error('需要指定会话和已绑定的工作区')
  const dir=bindingFile(profile,origin,email,[group,workspace,session])+'.session'
  async function read() {
    const overrides={skill:{},mcp:{}}
    let names
    try {names=await readdir(dir)} catch(error){if(error.code==='ENOENT')return overrides;throw error}
    await Promise.all(names.map(async name=>{
      const parts=/^(skill|mcp)-([a-f0-9-]{36})$/.exec(name)
      if(parts)overrides[parts[1]][parts[2]]=(await readFile(join(dir,name),'utf8'))==='enable'
    }))
    return overrides
  }
  async function set(kind,id,action) {
    if(!['skill','mcp'].includes(kind)||!/^[a-f0-9-]{36}$/.test(id)||!['enable','disable'].includes(action))
      throw new Error('会话资源参数无效')
    await mkdir(dir,{recursive:true,mode:0o700})
    const tmp=join(dir,randomUUID()+'.tmp')
    await writeFile(tmp,action,{mode:0o600})
    await rename(tmp,join(dir,kind+'-'+id))
  }
  return {read,set}
}

export function effectiveResources(binding,overrides) {
  const result={...binding}
  for(const [kind,key] of [['skill','skillIds'],['mcp','mcpIds']]){
    const ids=new Set(binding[key])
    for(const [id,enabled] of Object.entries(overrides[kind])) {
      if(enabled)ids.add(id)
      else ids.delete(id)
    }
    result[key]=[...ids]
  }
  return result
}

export function selectionLabel(binding,overrides,kind,id) {
  if(Object.hasOwn(overrides[kind],id))return overrides[kind][id]?'本会话启用':'本会话已停用'
  return binding[kind==='skill'?'skillIds':'mcpIds'].includes(id)?'工作区默认':''
}
export function workspaceResourceSession(client,accountToken,workspace) {
  const key=createHash('sha256').update(accountToken+'\n'+workspace).digest('hex')
  const existing=grants.get(key)
  if(existing)return existing
  const pending=client.connectWorkspace(accountToken,workspace,'resources').then(session=>{
    const ttl=Date.parse(session.expiresAt)-Date.now()
    const timer=setTimeout(()=>grants.delete(key),Math.max(1,Math.min(ttl||1,2_147_483_647)))
    timer.unref()
    return session.accessToken
  }).catch(error=>{grants.delete(key);throw error})
  grants.set(key,pending)
  return pending
}
