/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client'
import { useSyncExternalStore, useLayoutEffect, useState, Suspense } from 'react'
import { lazyPage } from '@vacp/mobile-workbench/lazy-page'
import { theme } from 'antd'
import { XProvider } from '@ant-design/x'
import chatZhCN from '@ant-design/x/es/locale/zh_CN'
import { ConnectionRecoveryContext, ConnectionWait, useAppearance, useMobileViewport } from '@vacp/mobile-ui'
import zhCN from 'antd/locale/zh_CN'
import { consoleDirectory } from '../../server/src/console-directory'
import { addressStore, rememberHttpChoice, restoreHttpChoice, webEntry } from './mobile/entry'
import 'antd/dist/reset.css'
import './console.css'
import '@vacp/mobile-ui/style.css'

import { backendAttempt, observeBackend, reconnectBackend } from './backendConnection'
const App = lazyPage(() => import('./App'))
const Workbench = lazyPage(() => import('./mobile/WebWorkbench'))
const MobileAccess = lazyPage(() => import('./mobile/MobileAccess'))
const ClientAuthorization = lazyPage(() => import('./ClientAuthorization'))
const locale = { ...zhCN, ...chatZhCN }
const addressBar = addressStore(window)
function Console() {
  const address = new URL(useSyncExternalStore(addressBar.subscribe, addressBar.getSnapshot))
  const hash = address.hash.slice(1)
  const attempt=useSyncExternalStore(observeBackend,backendAttempt)
  const narrow = useMobileViewport()
  // A phone can first enter the narrow layout after loading in landscape.
  const [phone, setPhone] = useState(false)
  useLayoutEffect(() => {
    if (narrow && window.matchMedia('(pointer: coarse)').matches) setPhone(true)
  }, [narrow])
  const [httpAccepted, acceptHttp] = useState(()=>restoreHttpChoice(address))
  const entry = webEntry(address, narrow || phone, window.isSecureContext, consoleDirectory, httpAccepted)
  useLayoutEffect(()=>{
    // A fresh visit (including a new tab with copied sessionStorage) must
    // make its own choice before a subsequent reload can restore it.
    if(entry==='access')rememberHttpChoice(address,false)
  },[entry])
  const mobile = narrow || entry === 'workbench' || entry === 'access'
  const { mode } = useAppearance()
  const night = mobile && mode === 'night'
  useLayoutEffect(() => {
    if (mobile) document.documentElement.dataset.mobileMode = mode
    else delete document.documentElement.dataset.mobileMode
  }, [mobile, mode])
  return <XProvider locale={locale} theme={{
    algorithm: night ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      colorPrimary: night ? '#77edbf' : '#254ad6',
      colorText: night ? '#edf7f5' : '#17223a', colorTextSecondary: night ? '#a1b4b7' : '#53617a',
      colorBorderSecondary: night ? '#32434a' : '#e6eaf3', borderRadius: 8, controlHeight: 36,
      ...(night && { colorBgBase: '#0c151a', colorBgContainer: '#132329', colorBgElevated: '#1a2a30' }),
      fontFamily: 'Inter, "Microsoft YaHei UI", system-ui, sans-serif',
    },
    components: { Table: { headerBg: night ? '#172b30' : '#f6f8fd', headerColor: night ? '#dbefea' : '#34425e' } },
  }}>
    {attempt>0 && <ConnectionWait stopped={attempt>3} retry={()=>void reconnectBackend()}/>}
    <ConnectionRecoveryContext.Provider value={attempt>0}>
      <Suspense fallback={<div className="console-opening" role="status">正在打开 VACP…</div>}>
        {entry === 'authorization' && <ClientAuthorization key={hash} hash={hash}/>}
        {entry === 'access' && <MobileAccess hash={hash} onContinue={remember=>{
          rememberHttpChoice(address,remember)
          acceptHttp(true)
        }}/>}
        {entry === 'workbench' && <Workbench httpAccepted={httpAccepted}/>}
        {entry === 'console' && <App/>}
      </Suspense>
    </ConnectionRecoveryContext.Provider>
  </XProvider>
}
createRoot(document.getElementById('app')!).render(<Console />)
