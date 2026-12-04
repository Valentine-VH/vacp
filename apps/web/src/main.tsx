/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client'
import { useSyncExternalStore, useLayoutEffect, useEffect, useState, lazy, Suspense } from 'react'
import { Alert, Button, theme } from 'antd'
import { XProvider } from '@ant-design/x'
import chatZhCN from '@ant-design/x/es/locale/zh_CN'
import { useAppearance, useMobileViewport } from '@vacp/mobile-ui'
import zhCN from 'antd/locale/zh_CN'
import App from './App'
import 'antd/dist/reset.css'
import './console.css'
import '@vacp/mobile-ui/style.css'

import { backendAttempt, observeBackend, reconnectBackend } from './backendConnection'
import { webTransport } from './mobile/transport'
const Workbench = lazy(()=>import('./mobile/MobileWorkbench').then(module=>({default:module.MobileWorkbench})))
const ClientAuthorization = lazy(()=>import('./ClientAuthorization'))
const locale = { ...zhCN, ...chatZhCN }
function Console() {
  const [hash,setHash]=useState(()=>location.hash.slice(1))
  useEffect(()=>{
    const change=()=>setHash(location.hash.slice(1))
    window.addEventListener('hashchange',change)
    return ()=>window.removeEventListener('hashchange',change)
  },[])
  const attempt=useSyncExternalStore(observeBackend,backendAttempt)
  const mobile = useMobileViewport()
  const { mode } = useAppearance()
  const night = mobile && mode === 'night'
  useLayoutEffect(() => {
    if (mobile) document.documentElement.dataset.mobileMode = mode
    else delete document.documentElement.dataset.mobileMode
  }, [mobile, mode])
  return <XProvider locale={locale} theme={{
    algorithm: night ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: night ? '#77edbf' : mobile ? '#254ad6' : '#4f46e5',
      colorText: night ? '#edf7f5' : '#17223a', colorTextSecondary: night ? '#a1b4b7' : '#53617a',
      colorBorderSecondary: night ? '#32434a' : '#e6eaf3', borderRadius: 8, controlHeight: 36,
      ...(night && { colorBgBase: '#0c151a', colorBgContainer: '#132329', colorBgElevated: '#1a2a30' }),
      fontFamily: 'Inter, "Microsoft YaHei UI", system-ui, sans-serif',
    },
    components: { Table: { headerBg: night ? '#172b30' : '#f6f8fd', headerColor: night ? '#dbefea' : '#34425e' } },
  }}>
    {attempt>0 && <div className="vacp-backend-notice" role="status"><Alert type="info"
      title={attempt>3?'自动重连已停止':`正在重连（${attempt}/3）…`}
      action={attempt>3 && <Button onClick={()=>void reconnectBackend()}>重新连接</Button>}/></div>}
    <div style={{display:attempt?'none':'contents'}}>
    {hash.split('?')[0]==='authorize' ? <Suspense fallback={null}><ClientAuthorization key={hash} hash={hash}/></Suspense> :
      (mobile || (import.meta.env.DEV && new URLSearchParams(location.search).get('view')==='mobile')) && ['', 'chat','agent-teams','agent','more'].includes(hash) ? <Suspense fallback={null}><Workbench transport={webTransport}/></Suspense> : <App />}
    </div>
  </XProvider>
}
createRoot(document.getElementById('app')!).render(<Console />)
