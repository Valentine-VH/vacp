import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { WorkbenchTransport, User } from '@vacp/web/mobile-transport'
import type { Connection } from './connections'

type Context = { contextId: string }
export type ConnectionStatus = Context & {state:'online'|'reconnecting'|'stopped'|'sleeping'|'certificate';verifiedAt?:number;attempt:number}
type Result<T> = Promise<{ data: T }>
type Frame = { id: string; type: 'message' | 'closed'; data: string }
export type AndroidRelease = {updateMode?:'web'|'apk';filename:string;version:string;versionCode:number;sha256:string;notes:string}
type AndroidUpdateStatus = {published?:boolean;enabled:boolean;release:AndroidRelease|null}
const bridge = registerPlugin<{
  connectionStatus(): Promise<ConnectionStatus>
  reconnect(c:Context): Promise<void>
  addListener(name:'connection', listener:(state:ConnectionStatus)=>void):Promise<PluginListenerHandle>
  configure(service: Connection): Promise<Context & {version:string;versionCode:number;nativeVersionCode?:number}>
  close(c: Context): Promise<void>
  login(c: Context & { email: string; password: string }): Result<User>
  authorizationRequest(c: Context): Result<string>
  openAuthorization(c: Context & { challenge: string }): Result<null>
  loginWithCode(c: Context & { code: string; challenge: string }): Result<User>
  logout(c: Context): Result<null>
  request<T>(o: Context & { path: string; method: string; body?: object }): Result<T>
  subscribe(o: Context & { id: string; path: string }): Promise<void>
  unsubscribe(o: { id: string }): Promise<void>
  addListener(name: 'frame', listener: (frame: Frame) => void): Promise<PluginListenerHandle>
  download(o: Context & { path: string; name: string }): Result<null>
  probe(c: Context): Result<{status: string}>
  checkAndroidUpdate(c: Context): Result<AndroidUpdateStatus>
  installAndroidUpdate(c: Context & AndroidRelease): Result<'permission'|'installer'|'web'>
}>('VacpWorkbench')

async function unwrap<T>(result: Result<T>) {
  try { return (await result).data }
  catch (cause) {
    const code = String((cause as {code?: string})?.code ?? '')
    if (/^HTTP_[0-9]{3}$/.test(code) && cause instanceof Error) Object.assign(cause,{ status: Number(code.slice(5)) })
    throw cause
  }
}
export async function openService(service: Connection) {
  const c = await bridge.configure(service)
  let closed=false
  let status:ConnectionStatus={...c,state:'online',attempt:0}
  const listeners=new Set<(value:ConnectionStatus)=>void>()
  const waiting=new Set<(ready:boolean)=>void>()
  function update(value:ConnectionStatus) {
    if(closed || value.contextId!==c.contextId)return
    const recovered=status.state!=='online' && value.state==='online'
    status=value
    for(const listener of listeners)listener(value)
    if(value.state!=='reconnecting' && value.state!=='sleeping'){
      for(const resolve of waiting)resolve(value.state==='online')
      waiting.clear()
    }
    if(recovered)window.dispatchEvent(new Event('vacp-reconnected'))
  }
  const handle=await bridge.addListener('connection',update)
  update(await bridge.connectionStatus())
  const ready=()=>status.state==='online' ? Promise.resolve(true) :
    !closed && (status.state==='reconnecting' || status.state==='sleeping') ?
      new Promise<boolean>(resolve=>waiting.add(resolve)) : Promise.resolve(false)
  async function request<T>(path:string,method='GET',body?:object):Promise<T> {
    const send=()=>unwrap(bridge.request<T>({...c,path,method,body}))
    if (method!=='GET')return send()
    if(!await ready())throw Error('连接已暂停')
    try {return await send()} catch(error){
      if(!['CONNECTION_FAILED','HTTP_502','HTTP_503','HTTP_504','HTTP_500'].includes(String((error as {code?:string}).code)))throw error
      update(await bridge.connectionStatus())
      if(status.state==='online' || !await ready())throw error
      return send()
    }
  }
  const transport: WorkbenchTransport = {
    api: request,
    login: (email,password) => unwrap(bridge.login({...c,email,password})),
    authorization: {
      request: ()=>unwrap(bridge.authorizationRequest(c)),
      open: async challenge=>{await unwrap(bridge.openAuthorization({...c,challenge}))},
      redeem: (code,challenge)=>unwrap(bridge.loginWithCode({...c,code,challenge})),
    },
    logout: async () => { await unwrap(bridge.logout(c)) },
    download: async (path,name) => { await unwrap(bridge.download({...c,path,name})) },
    subscribe(path,data,disconnected) {
      const id = crypto.randomUUID()
      let closed = false
      let handle: PluginListenerHandle | undefined
      void (async () => {
        try {
          handle = await bridge.addListener('frame', frame => {
            if (closed || frame.id !== id) return
            if (frame.type === 'message') data(frame.data)
            else disconnected()
          })
          if (closed) { await handle.remove(); return }
          await bridge.subscribe({...c,id,path})
          if (closed) await bridge.unsubscribe({id})
        } catch { if (!closed) disconnected() }
      })()
      return () => {
        closed = true
        void handle?.remove()
        void bridge.unsubscribe({id}).catch(() => {})
      }
    },
  }
  return {
    transport,
    build: {nativeVersionCode:c.nativeVersionCode,version:c.version,versionCode:Math.max(c.versionCode,
      Number(document.querySelector<HTMLMetaElement>('meta[name="vacp-web-build"]')?.content) || 0)},
    observe(listener:(value:ConnectionStatus)=>void) {
      listeners.add(listener);listener(status)
      return ()=>{listeners.delete(listener)}
    },
    reconnect:()=>bridge.reconnect(c),
    close: async () => {
      closed=true
      for(const resolve of waiting)resolve(false)
      waiting.clear();listeners.clear()
      await handle.remove()
      await bridge.close(c)
    },
    probe: () => unwrap(bridge.probe(c)),
    checkUpdate: () => unwrap(bridge.checkAndroidUpdate(c)),
    installUpdate: (release:AndroidRelease) => unwrap(bridge.installAndroidUpdate({...c,...release})),
  }
}
