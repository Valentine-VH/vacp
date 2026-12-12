import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'

export const ConnectionRecoveryContext=createContext(false)
export const useServiceRecovering=()=>useContext(ConnectionRecoveryContext)

export function ConnectionWait({stopped,retry,manage}:{stopped:boolean;retry:()=>void;manage?:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null)
  const [visible,setVisible]=useState(false)
  const [elapsed,setElapsed]=useState(false)
  useLayoutEffect(()=>{
    const element=dialog.current
    const focused=document.activeElement
    element?.showModal()
    const reveal=setTimeout(()=>setVisible(true),800)
    const timer=setTimeout(()=>setElapsed(true),10000)
    return ()=>{
      clearTimeout(reveal)
      clearTimeout(timer)
      element?.close()
      if (focused instanceof HTMLElement && focused.isConnected) focused.focus({preventScroll:true})
    }
  },[])
  const confirm=elapsed && stopped
  return <dialog data-block-native-back="" ref={dialog} className="vacp-connection-wait" data-visible={visible} aria-label="服务连接" onCancel={event=>event.preventDefault()}>
    <div role="status">{!confirm && <i aria-hidden="true"/>}{confirm?'暂时无法连接服务':'正在恢复连接…'}</div>
    {confirm && <div><button onClick={retry}>重新连接</button>{manage && <button onClick={manage}>管理服务连接</button>}</div>}
  </dialog>
}
