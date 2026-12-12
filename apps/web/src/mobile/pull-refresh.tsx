import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDownOutlined, LoadingOutlined } from '@ant-design/icons'
import type { Api } from './transport'

// Keep the API identity stable between gestures so a pull does not tear down
// conversations or streams. Track only reads started by this refresh cycle.
export function useRefreshRequests(api:Api) {
  const [revision,update]=useState(0)
  const cycle=useRef<{reads:number;finish:()=>void}|null>(null)
  const read=useMemo<Api>(()=><T,>(path:string,method?:string,body?:object)=>{
    const current=cycle.current
    // A batched DSH catalogue is a read, sent via POST to carry version tags.
    if(!current || (method && method!=='GET' && !(method==='POST' && path.endsWith('/catalogue'))))return api<T>(path,method,body)
    current.reads++
    return api<T>(path,method,body).finally(()=>current.reads--)
  },[api])
  const refresh=useCallback(()=>new Promise<void>(resolve=>{
    cycle.current?.finish()
    const started=Date.now()
    const loop=setInterval(()=>{
      const elapsed=Date.now()-started
      if(elapsed>=10000 || (elapsed>=380 && !entry.reads))entry.finish()
    },100)
    const entry={reads:0,finish:()=>{clearInterval(loop);cycle.current=null;resolve()}}
    cycle.current=entry
    update(n=>n+1)
  }),[])
  useEffect(()=>()=>cycle.current?.finish(),[])
  return {read,refresh,revision}
}

export function PullIndicator({refresh}:{refresh:()=>Promise<void>}) {
  const marker=useRef<HTMLDivElement>(null)
  const [progress,setProgress]=useState(0)
  const [busy,setBusy]=useState(false)
  useEffect(()=>{
    const page=marker.current?.parentElement
    if(!page || busy)return
    let origin:{x:number;y:number}|undefined
    let distance=0
    const reset=()=>{
      page.removeEventListener('touchmove',move)
      origin=undefined
      if(distance){distance=0;setProgress(0)}
    }
    const start=(e:TouchEvent)=>{
      reset()
      if(e.touches.length!==1 || page.scrollTop>0 || page.querySelector('.mobile-thread-open'))return
      const node=e.target
      if(!(node instanceof Element) || node.closest('input,textarea,select,[contenteditable=true],[role=slider],.ant-dropdown,.mw-gesture-ignore'))return
      for(let el:Element|null=node;el && el!==page;el=el.parentElement)if(el.scrollTop>0)return
      origin={x:e.touches[0].clientX,y:e.touches[0].clientY}
      // Never install a blocking scroll listener in a thread or below the
      // top of a list. A horizontal swipe also releases it immediately.
      page.addEventListener('touchmove',move,{passive:false})
    }
    const move=(e:TouchEvent)=>{
      if(!origin)return
      if(e.touches.length!==1 || page.scrollTop>0)return reset()
      const dx=Math.abs(e.touches[0].clientX-origin.x)
      const dy=e.touches[0].clientY-origin.y
      if(Math.max(dx,Math.abs(dy))<8 && !distance)return
      if(dy<0 || dx>dy*0.75)return reset()
      if(e.cancelable)e.preventDefault()
      const next=Math.min(100,Math.floor(dy/0.94))
      if(distance!==next)setProgress(distance=next)
    }
    const end=()=>{
      if(distance>=100){setBusy(true);void refresh().finally(()=>setBusy(false))}
      reset()
    }
    page.addEventListener('touchstart',start,{passive:true})
    page.addEventListener('touchend',end)
    page.addEventListener('touchcancel',reset)
    return ()=>{
      page.removeEventListener('touchstart',start)
      page.removeEventListener('touchmove',move)
      page.removeEventListener('touchend',end)
      page.removeEventListener('touchcancel',reset)
    }
  },[busy,refresh])
  return <div className="mw-pull" ref={marker}>
    {(busy || progress>10) && <span role="status" style={{opacity:busy?1:Math.min(1,progress/55),transform:'translateY('+(busy?4:progress*0.4-36)+'px)'}}>
      {busy?<><LoadingOutlined/>正在刷新</>:progress>=100?<><ArrowDownOutlined rotate={180}/>松开刷新</>:<><ArrowDownOutlined/>下拉刷新</>}
    </span>}
  </div>
}
