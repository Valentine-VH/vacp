import { useEffect, useRef, useState } from 'react'
import { Button, Image } from 'antd'
import { useNativeBack } from '@vacp/mobile-ui'
import { useWorkbench } from '../../mobile/transport'

export function InlineImage({name, url, path}: {name:string; url?:string; path?:string}) {
  const {transport,compact}=useWorkbench()
  const [open,setOpen]=useState(false)
  useNativeBack('popup',compact && open,()=>setOpen(false))
  const anchor=useRef<HTMLSpanElement>(null)
  const [visible,setVisible]=useState(false)
  const [loaded,setLoaded]=useState<{path:string;src:string}|null>(null)
  const [retry,setRetry]=useState(0)
  const [failed,setFailed]=useState<string>()
  useEffect(()=>{
    if (!path || !anchor.current || visible) return
    if (!('IntersectionObserver' in window)) { setVisible(true);return }
    const observer=new IntersectionObserver(([entry])=>{
      if (entry.isIntersecting) {setVisible(true);observer.disconnect()}
    },{rootMargin:'120px'})
    observer.observe(anchor.current)
    return ()=>observer.disconnect()
  },[path,visible])
  useEffect(()=>{
    if (!path || !visible) return
    let active=true
    transport.api<{type:string;data:string}>(path).then(result=>{
      if (!/^image\/(png|jpeg|gif|webp)$/.test(result.type) || !/^[A-Za-z0-9+/]+={0,2}$/.test(result.data))
        throw new Error('Invalid image')
      if (active) setLoaded({path,src:'data:'+result.type+';base64,'+result.data})
    }).catch(()=>{if(active)setFailed(path)})
    return ()=>{active=false}
  },[path,visible,transport,retry])
  const src=url ?? (loaded && loaded.path===path ? loaded.src : undefined)
  return <span className="vacp-inline-image" ref={anchor}>
    {failed && failed===(path??url) ? <span role="status">{name} · 图片暂不可用 <Button type="link" size="small" onClick={()=>{setFailed(undefined);setLoaded(null);setRetry(n=>n+1)}}>重试预览</Button></span>
      : src ? <Image key={retry} src={src} alt={name} preview={{open,onOpenChange:setOpen}} loading="lazy" decoding="async" referrerPolicy="no-referrer"
        onError={()=>setFailed(path??url)}/>
      : <span role="status">{name} · 正在读取图片</span>}
  </span>
}
