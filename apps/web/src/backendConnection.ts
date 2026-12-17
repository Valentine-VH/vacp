// All Web views share one recovery loop when the API changes or goes offline.
let attempt=0
let recovery:Promise<boolean>|undefined
const listeners=new Set<()=>void>()
export const backendAttempt=()=>attempt // 0 online, 1–3 retrying, 4 stopped
export const observeBackend=(notify:()=>void)=>{listeners.add(notify);return ()=>{listeners.delete(notify)}}
function report(value:number){attempt=value;for(const notify of listeners)notify()}

// Failed background reads are already represented by the global reconnect UI.
export class BackendPausedError extends Error {
  constructor(){super('等待服务恢复')}
}

export function reconnectBackend() {
  if(recovery)return recovery
  const manual=attempt===4
  recovery=(async()=>{
    for(let n=1;n<=3;n++){
      report(n)
      if(manual && n===1) await Promise.resolve()
      else await new Promise(resolve=>setTimeout(resolve,1000*2**(n-1)))
      try {
        const response=await fetch('/api/v1/auth/me',{cache:'no-store',signal:AbortSignal.timeout(8000)})
        if(response.status!==401 && !(response.ok && (await response.json())?.id))continue
        report(0)
        window.dispatchEvent(new Event('vacp-reconnected'))
        return true
      } catch { /* Retry connectivity only. */ }
    }
    report(4)
    return false
  })().finally(()=>{recovery=undefined})
  return recovery
}

export async function backendFetch(path:string,options:RequestInit):Promise<Response>{
  const read=(options.method??'GET').toUpperCase()==='GET'
  if(attempt){
    if(!read)throw Error('操作未发送，请在连接恢复后重试')
    if(!recovery || !await recovery)throw new BackendPausedError()
  }
  const send=()=>fetch(path,{...options,signal:AbortSignal.timeout(30000)})
  let response:Response|undefined
  try {
    response=await send()
    if(![502,503,504].includes(response.status))return response
  } catch { /* Offline and timed-out requests use the same health probe. */ }
  // A slow request from the last outage must not start another automatic loop.
  const restored=attempt===4 ? false : reconnectBackend()
  if(!read){
    if(response)return response
    throw Error('连接已中断，请在恢复后核对操作结果')
  }
  if(!await restored)throw new BackendPausedError()
  return send()
}
