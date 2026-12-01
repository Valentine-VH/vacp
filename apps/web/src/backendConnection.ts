// All Web views share one recovery loop when the API changes or goes offline.
let attempt=0
let recovery:Promise<boolean>|undefined
const listeners=new Set<()=>void>()
export const backendAttempt=()=>attempt // 0 online, 1–3 retrying, 4 stopped
export const observeBackend=(notify:()=>void)=>{listeners.add(notify);return ()=>{listeners.delete(notify)}}
function report(value:number){attempt=value;for(const notify of listeners)notify()}

export function reconnectBackend() {
  if(recovery)return recovery
  recovery=(async()=>{
    for(let n=1;n<=3;n++){
      report(n)
      await new Promise(resolve=>setTimeout(resolve,1000*2**(n-1)))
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
  const read=options.method==='GET'
  if(attempt && (!read || !recovery || !await recovery))throw Error('服务连接已暂停')
  const send=()=>fetch(path,{...options,signal:AbortSignal.timeout(30000)})
  let response:Response|undefined
  try {
    response=await send()
    if(![502,503,504].includes(response.status))return response
  } catch { /* Offline and timed-out requests use the same health probe. */ }
  const restored=reconnectBackend()
  if(!read){
    if(response)return response
    throw Error('连接已中断，请在恢复后核对操作结果')
  }
  if(!await restored)throw Error('自动重连已停止')
  return send()
}
