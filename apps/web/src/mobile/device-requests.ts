import type {Api} from './transport'

// The Chat and Devices tabs share discovery on quick tab changes. An explicit
// refresh must read the current channel state, even during that interval.
export function createDeviceRequests(api:Api) {
  let current:{request:Promise<unknown>;expires:number}|undefined
  const read:Api=<T,>(path:string,method?:string,body?:object)=>{
    if((path!=='agent-conversations/devices' && path!=='dsh-conversations/devices') || (method && method!=='GET'))return api<T>(path,method,body)
    if(current && Date.now()<current.expires)return current.request as Promise<T>
    const entry={request:api<T>(path),expires:Infinity}
    current=entry
    entry.request.then(
      ()=>{entry.expires=Date.now()+1500},
      ()=>{if(current===entry)current=undefined},
    )
    return entry.request
  }
  return {read,invalidate:()=>{current=undefined}}
}
