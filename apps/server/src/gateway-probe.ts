import { upstreamRequest, type UpstreamSecret } from './gateway-target.js'

const failures: Record<number,string> = {
  400:'请求参数或模型配置不被上游接受',401:'上游鉴权失败，请检查 Key',403:'上游拒绝访问，请检查模型权限',
  404:'上游路径或模型不存在',429:'上游限流或配额不足',
}

export async function probeModel(base:string, secret:UpstreamSecret, model:string, maxTokens:number, stream:boolean) {
  const start=Date.now()
  const stop=new AbortController()
  const signal=AbortSignal.any([stop.signal,AbortSignal.timeout(20000)])
  const result=(ok:boolean,detail:string)=>({ok,detail,ms:Date.now()-start})
  try {
    const {url,headers,dispatcher}=upstreamRequest(base,secret)
    const request={method:'POST',redirect:'error',headers,dispatcher,signal,body:JSON.stringify({
      model,stream,max_tokens:Math.min(32,maxTokens),messages:[{role:'user',content:'Reply OK.'}],
    })} as const
    const res=await fetch(url,request)
    if (!res.ok) return result(false,'HTTP '+res.status+' · '+(failures[res.status]??'上游返回错误'))
    if (!res.body) return result(false,'上游响应为空')
    const reader=res.body.getReader()
    const decoder=new TextDecoder()
    let buffer='',bytes=0
    while (true) {
      const {value,done}=await reader.read()
      bytes+=value?.length??0
      if(bytes>256*1024) return result(false,'探测响应超出大小限制')
      buffer+=decoder.decode(value,{stream:!done})
      if(stream) {
        const lines=buffer.split(/\r?\n/)
        buffer=done?'':lines.pop()!
        for(const line of lines) {
          if(!line.startsWith('data:')) continue
          const data=line.slice(5).trim()
          if(!data || data==='[DONE]') continue
          const frame=JSON.parse(data)
          if(frame.error) return result(false,'上游在流中返回错误')
          if(frame.choices?.some((c:{delta?:{content?:unknown}})=>typeof c.delta?.content==='string' && c.delta.content.length>0))
            return result(true,'收到流式首字')
        }
      }
      if(done) break
    }
    if(stream) return result(false,'流结束前未收到文本')
    const content=JSON.parse(buffer).choices?.[0]?.message?.content
    return typeof content==='string' && content.length>0 ? result(true,'收到回复') : result(false,'上游未返回回复文本')
  } catch(error) {
    return result(false,signal.aborted?'上游连接或响应超时':error instanceof SyntaxError?'上游响应格式无效':'连接失败，请检查上游地址、DNS 和网络')
  } finally { stop.abort() }
}
