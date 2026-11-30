/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client'
import { useLayoutEffect, useEffect, useState, lazy, Suspense } from 'react'
import { ConfigProvider, theme } from 'antd'
import { useAppearance, useMobileViewport } from '@vacp/mobile-ui'
import zhCN from 'antd/locale/zh_CN'
import App from './App'
import 'antd/dist/reset.css'
import './console.css'
import '@vacp/mobile-ui/style.css'

import { webTransport } from './mobile/transport'
const Workbench = lazy(()=>import('./mobile/MobileWorkbench').then(module=>({default:module.MobileWorkbench})))
const ClientAuthorization = lazy(()=>import('./ClientAuthorization'))
function Console() {
  const [hash,setHash]=useState(()=>location.hash.slice(1))
  useEffect(()=>{
    const change=()=>setHash(location.hash.slice(1))
    window.addEventListener('hashchange',change)
    return ()=>window.removeEventListener('hashchange',change)
  },[])
  const mobile = useMobileViewport()
  const { mode } = useAppearance()
  const night = mobile && mode === 'night'
  useLayoutEffect(() => {
    if (mobile) document.documentElement.dataset.mobileMode = mode
    else delete document.documentElement.dataset.mobileMode
  }, [mobile, mode])
  return <ConfigProvider locale={zhCN} theme={{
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
    {hash.split('?')[0]==='authorize' ? <Suspense fallback={null}><ClientAuthorization key={hash} hash={hash}/></Suspense> :
      (mobile || (import.meta.env.DEV && new URLSearchParams(location.search).get('view')==='mobile')) && ['', 'chat','agent-teams','agent','more'].includes(hash) ? <Suspense fallback={null}><Workbench transport={webTransport}/></Suspense> : <App />}
  </ConfigProvider>
}
createRoot(document.getElementById('app')!).render(<Console />)
