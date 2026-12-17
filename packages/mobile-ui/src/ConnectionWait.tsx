import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'

export const ConnectionRecoveryContext=createContext(false)
export const useServiceRecovering=()=>useContext(ConnectionRecoveryContext)

export function ConnectionWait({stopped,retry,manage}:{stopped:boolean;retry:()=>void;manage?:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null)
  const [visible,setVisible]=useState(false)
  const manual=useRef(false)
  useLayoutEffect(()=>{
    if (!stopped) {
      if (manual.current) {setVisible(true);return}
      const timer=setTimeout(()=>setVisible(true),400)
      return ()=>{clearTimeout(timer);setVisible(false)}
    }
    manual.current=false
    const element=dialog.current
    const focused=document.activeElement
    element?.showModal()
    return ()=>{
      element?.close()
      if (focused instanceof HTMLElement && focused.isConnected) focused.focus({preventScroll:true})
    }
  },[stopped])
  if (!stopped) return visible ? <div className="vacp-connection-wait vacp-connection-progress">
    <div role="status"><i aria-hidden="true"/>正在恢复连接…</div>
  </div> : null
  return <dialog data-block-native-back="" ref={dialog} className="vacp-connection-wait" aria-label="服务连接" onCancel={event=>event.preventDefault()}>
    <div role="status">连接已断开</div>
    <div><button onClick={()=>{manual.current=true;retry()}}>重新连接</button>{manage && <button onClick={manage}>管理服务连接</button>}</div>
  </dialog>
}
