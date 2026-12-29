// Public Chat defaults shared with the workbench. These are upper bounds.
// The connector and each session can offer fewer features.
export type ChatCapabilities = {
  maxLength:number; queue:boolean; attachments:boolean; questions:boolean; subagents:boolean
  statusRefresh:boolean; contiguousHistory:boolean
}
type Provider = {
  label:string; ownerOnly:boolean; requiresInstance:boolean; remoteConfiguration:boolean
  capabilities:ChatCapabilities
}
export const chatProviders = {
  'va-harness': {
    label:'VAH', ownerOnly:true, requiresInstance:true, remoteConfiguration:false,
    capabilities:{maxLength:16000,queue:false,attachments:false,questions:false,subagents:false,
      statusRefresh:false,contiguousHistory:true},
  },
  dsh: {
    label:'DSH', ownerOnly:false, requiresInstance:false, remoteConfiguration:true,
    capabilities:{maxLength:32000,queue:true,attachments:true,questions:true,subagents:true,
      statusRefresh:true,contiguousHistory:false},
  },
} as const satisfies Record<string,Provider>

export type ChatPlugin = keyof typeof chatProviders

// Only pre-provider DSH clients omit this field. Never reinterpret an
// explicit but unrecognised connector as another provider.
export function chatPlugin(value:unknown):ChatPlugin|undefined {
  if (value===undefined) return 'dsh'
  if (typeof value==='string' && Object.hasOwn(chatProviders,value)) return value as ChatPlugin
}

export function chatProvider(plugin:ChatPlugin='dsh') {
  return chatProviders[plugin]
}
