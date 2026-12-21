import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import {workspaceResourceSession} from './resource-bindings.js'
import { createVacpClient } from './account-client.js'

export const workspaceIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i

export function selectedResources(config, workspace) {
  if (config.workspaceId!==workspace || config.plugin!=='dsh') throw new Error('资源配置与当前 DSH 工作空间不匹配')
  const skills=new Set(config.defaults?.skillIds)
  const mcps=new Set(config.defaults?.mcpIds)
  return {
    skills:config.skills.filter(item=>skills.has(item.id) && workspaceIdPattern.test(item.id)),
    mcps:config.mcps.filter(item=>mcps.has(item.id) && workspaceIdPattern.test(item.id)),
  }
}

export function mcpEndpoint(server,resource,token) {
  if (resource.mode==='proxy' && resource.path==='/api/v1/agent-plugin-auth/mcps/'+resource.id) {
    return {url:new URL(resource.path,server).href,headers:{Authorization:'Bearer '+token}}
  }
  if (resource.mode==='direct' && resource.auth==='none') {
    const endpoint=new URL(resource.endpoint)
    if (!endpoint.username && !endpoint.password && !endpoint.hash && (endpoint.protocol==='https:' ||
      (endpoint.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)))) {
      return {url:endpoint.href,headers:{}}
    }
  }
  throw new Error('该 MCP 尚无可用连接，请检查工作空间的代理配置')
}

export async function readSelectedSkill(client, token, expected) {
  const row=await client.getSkill(token,expected.id)
  if (row.id!==expected.id || typeof row.content!=='string' || Buffer.byteLength(row.content)>64000 ||
      createHash('sha256').update(row.content).digest('hex')!==expected.digest) {
    throw new Error('Skill 内容与审核版本不一致')
  }
  return row
}

function skillCandidate(item) {
  const slug=item.name.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,38).replace(/-$/,'')
  return {
    name:'vacp-'+(slug||'skill')+'-'+item.id.slice(0,8), description:item.description || item.name,
    source:'custom', provider:'vacp-workspace', rank:550, locator:item.id,
    invocation:{modelInvocable:true,userInvocable:true},
  }
}

function skillStatus(items) {
  return items.map(item=>({id:item.id,name:skillCandidate(item).name,version:item.version}))
}

export function createWorkspaceResources(ctx,mcpOnly=false) {
  const additional=new Map()
  let current
  let globalSkills=[]
  let invalidate=()=>{}
  let mcpHost
  const mounts=new Map()
  let state={workspace:null,skills:[],mcps:[]}
  let installedSignature=''

  if(!mcpOnly)ctx.inject(['skills'],scope=>{
    scope.skills.registerProvider(control=>{
      invalidate=control.invalidate
      return {
        name:'vacp-workspace',
        async list() {
          // The reviewed body is fetched only when invoked.
          return [...new Map([...(current?.skills??[]),...globalSkills.flatMap(entry=>entry.skills)].map(item=>[item.id,item])).values()].map(skillCandidate)
        },
        async get(candidate,{signal}) {
          const binding=globalSkills.find(entry=>entry.skills.some(item=>item.id===candidate.locator))??current
          const chosen=binding?.skills.find(item=>item.id===candidate.locator)
          if (!chosen || signal?.aborted) return
          try {
            const response=await readSelectedSkill(binding.client,binding.token,chosen)
            if ((current!==binding && !globalSkills.includes(binding)) || signal?.aborted) return
            return {...skillCandidate(chosen),content:response.content}
          } catch { return undefined }
        },
      }
    })
  })

  async function reset() {
    current=undefined
    globalSkills=[]
    installedSignature=''
    invalidate()
    const active=[...mounts.values()]
    mounts.clear()
    await Promise.allSettled(active.map(instance=>instance.dispose()))
    state={workspace:null,skills:[],mcps:[]}
  }

  async function mount(resources,account,token) {
    const result=await Promise.all(resources.map(async resource=>{
      try {
        const endpoint=mcpEndpoint(account.address,resource,token)
        if (!mcpHost) {
          const resolve=createRequire(ctx.profileContext.installAnchor)
          const {McpClientHost}=await import(pathToFileURL(resolve.resolve('@deepseek-ai/dsh-mcp-client')).href)
          mcpHost ??= new McpClientHost(ctx)
        }
        const config=mcpHost.validate({
          transport:'streamable-http',serverName:'vacp-'+resource.id.replaceAll('-','').slice(0,24),
          ...endpoint,startupTimeoutMs:5000,failOnStartupError:true,
        },['VACP',resource.id])
        const instance=mcpHost.mount(config)
        mounts.set(resource.id,instance)
        try { await instance.ready }
        catch (error) { mounts.delete(resource.id);await instance.dispose().catch(()=>{});throw error }
        return {id:resource.id,name:resource.name,status:'ready'}
      } catch { return {id:resource.id,name:resource.name,status:'unavailable'} }
    }))
    return result
  }

  async function sync(account,workspace,defaults,configs) {
    if (!account || !workspace) { await reset();return state }
    const client=createVacpClient(account.address)
    try {
      const same=current?.workspace===workspace && current.account===account.token && current.address===account.address
      const token=await workspaceResourceSession(client,account.token,workspace)
      let pending=configs?.get(token)
      if(!pending){
        pending=client.listResources(token)
        configs?.set(token,pending)
      }
      const config=await pending
      const {skills,mcps}=selectedResources(defaults ? {...config,defaults} : config,workspace)
      const signature=JSON.stringify([workspace,account.address,token,mcps])
      if (installedSignature!==signature) {
        await reset()
        installedSignature=signature
        state={workspace,skills:skillStatus(skills),
          mcps:mcps.map(item=>({id:item.id,name:item.name,status:'connecting'}))}
        state={workspace,skills:[],mcps:await mount(mcps,account,token)}
      } else if (state.mcps.some(row=>row.status==='unavailable')) {
        const pending=mcps.filter(item=>!mounts.has(item.id))
        const retried=await mount(pending,account,token)
        state={...state,mcps:state.mcps.map(item=>retried.find(next=>next.id===item.id)??item)}
      }
      const changed=!current || !same || current.token!==token || JSON.stringify(current.skills)!==JSON.stringify(skills)
      if (changed) {
        current={workspace,account:account.token,address:account.address,client,token,skills}
        invalidate()
      }
      state={...state,workspace,skills:skillStatus(skills)}
      return state
    } catch {
      await reset()
      state={...state,workspace,error:'无法验证工作空间资源，已停用此配置'}
      return state
    }
  }

  async function syncSkills(account,selections,configs) {
    const next=[]
    if(account)for(const [workspace,skillIds] of Object.entries(selections??{})) {
      if(!skillIds.length)continue
      try {
        const client=createVacpClient(account.address)
        const token=await workspaceResourceSession(client,account.token,workspace)
        let pending=configs?.get(token)
        if(!pending){pending=client.listResources(token);configs?.set(token,pending)}
        const config=await pending
        const {skills}=selectedResources({...config,defaults:{skillIds,mcpIds:[]}},workspace)
        next.push({workspace,client,token,skills})
      } catch { /* Unavailable or revoked resources must not remain callable. */ }
    }
    globalSkills=next
    invalidate()
  }

  async function syncMcps(account,selections,configs) {
    for(const [workspace,manager] of additional){
      if(account && selections?.[workspace]?.length)continue
      await manager.clear()
      additional.delete(workspace)
    }
    if(!account)return
    for(const [workspace,mcpIds] of Object.entries(selections??{})){
      if(!mcpIds.length)continue
      if(!additional.has(workspace))additional.set(workspace,createWorkspaceResources(ctx,true))
      await additional.get(workspace).sync(account,workspace,{skillIds:[],mcpIds},configs)
    }
  }
  async function clear(){
    await syncMcps(null)
    await reset()
  }
  return {sync,syncSkills,syncMcps,clear,status:()=>({...state,
    mcps:[...state.mcps,...Array.from(additional.values()).flatMap(manager=>manager.status().mcps)]})}
}
