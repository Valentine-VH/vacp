import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import type { WorkbenchTransport, User } from '@vacp/web/mobile-transport'
import type { Connection } from './connections'

type Context = { contextId: string }
type Result<T> = Promise<{ data: T }>
type Frame = { id: string; type: 'message' | 'closed'; data: string }
export type AndroidRelease = {filename:string;version:string;versionCode:number;sha256:string;notes:string}
type AndroidUpdateStatus = {enabled:boolean;release:AndroidRelease|null}
const bridge = registerPlugin<{
  configure(service: Connection): Promise<Context & {version:string;versionCode:number}>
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
  installAndroidUpdate(c: Context & AndroidRelease): Result<'permission'|'installer'>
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
  const transport: WorkbenchTransport = {
    api: <T,>(path: string, method = 'GET', body?: object) => unwrap(bridge.request<T>({...c,path,method,body})),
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
    build: {version:c.version,versionCode:c.versionCode},
    close: () => bridge.close(c),
    probe: () => unwrap(bridge.probe(c)),
    checkUpdate: () => unwrap(bridge.checkAndroidUpdate(c)),
    installUpdate: (release:AndroidRelease) => unwrap(bridge.installAndroidUpdate({...c,...release})),
  }
}
