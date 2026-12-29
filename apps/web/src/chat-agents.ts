import type {DeviceRow} from './agent-devices'
import type {AgentTag} from './AgentTags'
import {chatPlugin,chatProvider,chatProviders,type ChatCapabilities,type ChatPlugin} from '../../server/src/chat-providers.ts'

export type ChatAgent = {
  plugin?:ChatPlugin
  capabilities?:Partial<ChatCapabilities>
  id:string;name:string;instanceId?:string;hostName?:string;serviceAlias?:string
  userId?:string;email?:string;nickname?:string|null;own?:boolean;currentInstance?:boolean
  editTarget?:{id:string;instanceId:string}
  online?:boolean;chatAllowed?:boolean;catalogueBatch?:boolean;supportsGroups:boolean
  canContinue?:boolean
  groups:{id:string;name:string;canCreate?:boolean;memberAccess?:'read'|'operate'}[];tags?:AgentTag[];joinedAt?:string|null;lastSeen?:string
}

export const chatSource=(plugin:ChatAgent['plugin'])=>chatProvider(plugin).label
export const agentSourceOptions=(Object.keys(chatProviders) as ChatPlugin[]).map(plugin=>({plugin,label:chatSource(plugin)}))
export const agentSources=agentSourceOptions.map(option=>option.label)
export const agentChatPath=(scope='default')=>
  (scope==='default'?'':'workspaces/'+encodeURIComponent(scope)+'/')+'agent-conversations'

// Existing drafts, unread markers, scroll positions and receipts use the
// original channel key. Changing the transport must not invalidate them.
export const chatStorageKey=(route:string)=>route.replace(/^((?:workspaces\/[^/]+\/)?)agent-conversations(?=\/|$)/,'$1dsh-conversations')

export function agentCapabilities(agent:ChatAgent):ChatCapabilities {
  const base=chatProvider(agent.plugin).capabilities
  const offered=agent.capabilities
  // Older VAH servers never negotiated remote approvals. DSH predates the capabilities field.
  const questions=agent.plugin==='va-harness' ? agent.own===true && offered?.questions===true
    : base.questions && offered?.questions!==false
  if(!offered)return {...base,questions}
  const limit=offered.maxLength
  return {
    maxLength:typeof limit==='number' && Number.isSafeInteger(limit) && limit>0?Math.min(limit,base.maxLength):base.maxLength,
    queue:base.queue && offered.queue!==false,attachments:base.attachments && offered.attachments!==false,
    questions,subagents:base.subagents && offered.subagents!==false,
    statusRefresh:base.statusRefresh && offered.statusRefresh!==false,contiguousHistory:base.contiguousHistory,
  }
}

// Discovery is authoritative for Chat access. The device directory only supplies
// display metadata and the owner's unavailable devices.
export function chatAgents(available:ChatAgent[],logins:DeviceRow[],user:{id:string;email:string},space:boolean) {
  const usable=available.filter(item=>{
    const plugin=chatPlugin(item.plugin)
    if(!plugin)return false
    if(chatProvider(plugin).ownerOnly)return item.own===true && item.groups.length>0
    return space ? item.groups.length>0 : item.own??item.email?.toLowerCase()===user.email.toLowerCase()
  })
  const byId=new Map(usable.map(item=>[item.id,item]))
  for(const row of logins){
    if(row.status!=='active' || row.inventoryOnly)continue
    const plugin=chatPlugin(row.plugin)
    if(!plugin)continue
    const provider=chatProvider(plugin)
    if((provider.ownerOnly && row.userId!==user.id) || (provider.requiresInstance && row.instanceId===row.id))continue
    const id=row.instanceId===row.id?row.id:row.id+'~'+row.instanceId
    const discovered=byId.get(id)
    if(discovered && chatPlugin(discovered.plugin)!==plugin)continue
    const meta={...(row.canEditChat && provider.remoteConfiguration?{editTarget:{id:row.id,instanceId:row.instanceId}}:{}),userId:row.userId,nickname:row.nickname??discovered?.nickname,tags:row.tags,joinedAt:discovered?.joinedAt??row.joinedAt,
      currentInstance:row.userId===user.id && !!row.currentLogin && !!row.currentInstance,lastSeen:row.lastSeen}
    if(discovered)byId.set(id,{...discovered,...meta,serviceAlias:discovered.serviceAlias||row.serviceAlias,hostName:discovered.hostName||row.hostName})
    else if(!space && row.userId===user.id)byId.set(id,{...meta,id,plugin,name:row.device,hostName:row.hostName,serviceAlias:row.serviceAlias,
      instanceId:row.instanceId,email:row.email,groups:[],supportsGroups:true,online:!!row.online,chatAllowed:false})
  }
  return {devices:[...byId.values()],single:usable.length===1 && chatState(usable[0]).ready?usable[0].id:undefined}
}

function chatState(agent:ChatAgent) {
  const offline=agent.online===false
  const disabled=!offline && agent.chatAllowed===false
  const ready=!offline && !disabled && agent.groups.length>0
  if(!ready)return {ready,disabled,readOnly:false,status:offline?'Chat 离线':disabled?'Chat 未授权':'未共享工作区'}
  const personal=chatProvider(agent.plugin).ownerOnly
  const canCreate=agent.groups.some(group=>group.canCreate)
  // Older servers do not report continuation. Creation and continuation are independent.
  const readOnly=personal ? agent.canContinue===false && !canCreate
    : agent.own===false && agent.groups.every(group=>group.memberAccess==='read')
  const status=readOnly?'仅查看':!personal?'可会话':agent.canContinue?'可续聊':canCreate?'可新建':'已同步'
  return {ready,disabled,readOnly,status}
}

// Only display IDs can be abbreviated. Preserve the distinguishing part even
// when two UUIDs differ only near the end.
function shortIds(values:string[]) {
  const unique=[...new Set(values)].sort()
  const labels=new Map<string,string>()
  const used=new Set<string>()
  for(const [i,value] of unique.entries()){
    let length=8
    while(length<value.length && (unique[i-1]?.startsWith(value.slice(0,length)) || unique[i+1]?.startsWith(value.slice(0,length))))length++
    let label=length>12 ? value.slice(0,8)+'…'+value.slice(length-4,length) : value.slice(0,length)
    if(used.has(label))label=value.slice(0,length)
    labels.set(value,label)
    used.add(label)
  }
  return labels
}

export function chatAgentOptions(agents:ChatAgent[],selectedId?:string) {
  const ids=shortIds(agents.map(agent=>agent.instanceId || agent.id))
  const instances=new Map<string,ChatAgent[]>()
  for(const agent of agents){
    const owner=agent.userId || agent.email
    const key=owner && agent.instanceId && agent.instanceId!==agent.id ? JSON.stringify([agent.plugin??'dsh',owner,agent.instanceId]) : agent.id
    const rows=instances.get(key)??[]
    rows.push(agent)
    instances.set(key,rows)
  }
  const choices=[...instances.values()].flatMap(rows=>{
    // Two logins on one instance can share different workspaces. Never merge
    // their groups or substitute another login for a selected route.
    const visible=rows.filter(row=>row.groups.length || row.id===selectedId)
    if(!visible.some(row=>row.groups.length)){
      const best=rows.sort((a,b)=>Number(a.online===false)-Number(b.online===false) ||
        Number(!!b.currentInstance)-Number(!!a.currentInstance) || Date.parse(b.lastSeen??'')-Date.parse(a.lastSeen??''))[0]
      if(!visible.includes(best))visible.push(best)
    }
    const local=rows.some(row=>row.currentInstance)
    return visible.map(agent=>{
      const source=chatSource(agent.plugin)
      const displayName=agent.serviceAlias || agent.hostName || agent.name
      return {agent,local,loginCount:rows.length,source,displayName,capabilities:agentCapabilities(agent),
        name:displayName,instance:agent.instanceId || agent.id}
    })
  })
  // The same physical instance may also be shared by distinct space members.
  const duplicates=(values:string[])=>{
    const seen=new Set<string>(),repeated=new Set<string>()
    for(const value of values) {
      if(seen.has(value))repeated.add(value)
      seen.add(value)
    }
    return repeated
  }
  const sharedNames=duplicates(choices.map(row=>normalize(row.name)))
  const includeSource=new Set(choices.map(row=>row.source)).size>1
  const profiles=duplicates(choices.map(row=>row.instance))
  const logins=choices.map(({agent})=>agent.id.split('~')[0])
  const sharedLogins=duplicates(logins)
  const loginIds=shortIds(logins)
  return choices.map(choice=>{
    const {agent,instance,name}=choice
    const instanceLabel=ids.get(instance)!
    const loginId=agent.id.split('~')[0]
    const login=profiles.has(instance)?loginIds.get(loginId):undefined
    const shortId=!login ? '#'+instanceLabel : sharedLogins.has(loginId)
      ? '#'+instanceLabel+' / '+login : '登录 '+login
    const sourceName=includeSource?choice.source+' · '+choice.displayName:name
    const label=sourceName+' · '+shortId
    const distinguish=!!login || sharedNames.has(normalize(name))
    return {...choice,instanceLabel,login,shortId,...chatState(agent),value:agent.id,sourceName,label,distinguish}
  }).sort((a,b)=>Number(b.local)-Number(a.local) || Number(b.ready)-Number(a.ready) ||
    Number(a.agent.online===false)-Number(b.agent.online===false) || Number(!!b.agent.currentInstance)-Number(!!a.agent.currentInstance))
}

export type ChatAgentOption=ReturnType<typeof chatAgentOptions>[number]

export function recentAgentLabels(options:ChatAgentOption[]) {
  return new Map(options.map(({sourceName,value,label,distinguish})=>[value,distinguish?label:sourceName]))
}

const normalize=(text:string)=>text.normalize('NFKC').trim().toLocaleLowerCase()

export function matchesChatAgent(option:ChatAgentOption,query:string) {
  const {agent,instance,instanceLabel,label,local}=option
  if(!query.trim())return true
  const fields=[option.source,label,agent.hostName,agent.name,agent.email,agent.nickname,agent.id,'#'+instance,'#'+instanceLabel,local?'本机':'',option.status,
    ...agent.groups.map(group=>group.name),...(agent.tags??[]).map(tag=>tag.name)]
    .map(value=>normalize(value??''))
  return normalize(query).split(/\s+/).every(term=>fields.some(field=>field.includes(term)))
}

export function matchedWorkspaces(option:ChatAgentOption,query:string) {
  const groups=option.agent.groups.map(group=>group.name)
  const terms=normalize(query).split(/\s+/).filter(Boolean)
  const matches=terms.length?groups.filter(group=>terms.some(term=>normalize(group).includes(term))):[]
  return matches.length?matches:option.login?groups:[]
}

// Preferences are namespaced by the workbench's server, user and workspace.
// Persist route IDs only, never aliases, credentials, or workspace names.
export function readPinnedAgents(value?:string) {
  try {
    const raw:unknown=JSON.parse(value??'[]')
    return Array.isArray(raw)?[...new Set(raw.filter((item):item is string=>typeof item==='string' && !!item && item.length<=256))].slice(0,100):[]
  } catch {return []}
}

export function togglePinnedAgent(ids:string[],id:string) {
  return ids.includes(id)?ids.filter(value=>value!==id):[id,...ids].slice(0,100)
}

export function prioritizeAgents(options:ChatAgentOption[],pinned:string[],last?:string) {
  const pins=new Set(pinned)
  // Only adjust the default order. Explicit alphabetical/date sorting wins.
  const priority=(item:ChatAgentOption)=>item.local?0:!item.ready?4:pins.has(item.value)?1:item.value===last?2:3
  return [...options].sort((a,b)=>priority(a)-priority(b))
}
