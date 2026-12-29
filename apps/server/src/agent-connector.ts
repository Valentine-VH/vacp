import {accountHash,harnessAccountHash} from './agent-plugin-sessions.js'
import {digest} from './crypto.js'
import {chatPlugin,chatProvider,type ChatPlugin,type ChatCapabilities} from './chat-providers.js'
import type {Device} from './dsh-session-access.js'

type Packet = Record<string,unknown>
type Connector = {
  hello:(packet:Packet)=>Packet
  tokenHash:(token:string)=>string
  accepts:(type:unknown)=>boolean
  sessionId:(device:Device,requestId:string)=>string
  sendSessionId:boolean
  team:boolean
  sessionReadOnly:boolean
}

// Only the server chooses the authentication scheme and wire protocol.
// A client's advertised features cannot extend its provider's permissions.
const connectors:Record<ChatPlugin,Connector> = {
  'va-harness': {
    hello:({type,v,token,workspace,instance,history,historyRounds,stopChat,approvals})=>
      ({type,v,token,workspace,instance,history,historyRounds,stopChat,approvals}),
    tokenHash:harnessAccountHash,
    accepts:type=>typeof type==='string' && ['catalog','frame','watch-ended','history-response','create-result','receipt','model-response'].includes(type),
    sessionId:(device,id)=>digest(JSON.stringify([device.routeId,device.workspace,id])).slice(0,32),
    sendSessionId:true,team:false,sessionReadOnly:true,
  },
  dsh: {
    hello:packet=>packet,
    tokenHash:token=>accountHash({headers:{authorization:'Bearer '+token}}),
    accepts:()=>true,
    sessionId:(device,id)=>'session-vacp-chat-'+device.workspace+'-'+id,
    sendSessionId:false,team:true,sessionReadOnly:false,
  },
}

export const connector = (plugin:ChatPlugin='dsh')=>connectors[plugin]

export function readAgentHello(raw:Packet) {
  const plugin=chatPlugin(raw.plugin)
  if (!plugin) return
  const adapter=connector(plugin)
  return {plugin,adapter,msg:adapter.hello(raw)}
}

export function chatCapabilities(device:Device, previous?:ChatCapabilities):ChatCapabilities {
  const capabilities=chatProvider(device.plugin).capabilities
  // One login can serve several spaces. Session permissions are checked separately.
  return {...capabilities,attachments:capabilities.attachments && (device.files || previous?.attachments===true),
    questions:capabilities.questions && (device.plugin!=='va-harness' || device.approvals===true || previous?.questions===true),
    subagents:capabilities.subagents && (device.subagents===true || previous?.subagents===true)}
}
