import { Capacitor } from '@capacitor/core'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { ConnectionRecoveryContext, ConnectionWait, AppearanceSettings, useAppearance, useNativeBack } from '@vacp/mobile-ui'
import { loadConnections, parsePairing, storeConnections, validateConnection, type Connection } from './connections'
import { LocalWorkbenchPreview, localWorkbenchUrl } from './LocalWorkbenchPreview'
import { MobileWorkbench } from '@vacp/web/mobile-workbench'
import { openService, setPasswordAutofill, setWindowTheme, type ConnectionStatus } from './workbenchTransport'
import { useAndroidUpdate } from './AndroidUpdatePrompt'
import { useChatNotifications } from './ChatNotifications'
import './style.css'
import '@vacp/mobile-ui/style.css'

const native = Capacitor.getPlatform() === 'android'

const errors: Record<string, string> = {
  INVALID_ADDRESS: '填写 HTTP 服务地址，例如 http://192.168.1.10:5776。地址只包含主机和端口。',
  INVALID_FINGERPRINT: '填写管理员提供的 64 位十六进制 SHA-256 证书指纹。',
  CONNECTION_FAILED: '无法建立 WebSocket，请检查服务地址和代理是否允许 Upgrade。',
  CERTIFICATE_REJECTED: 'TLS 握手失败。请核对证书指纹、有效期及手机日期。',
  INVALID_RESPONSE: '收到异常健康检查响应。请确认服务端已启用 VACP 移动测试入口。',
  TIMEOUT: '连接超时。请检查网络、代理和服务是否就绪。',
}

const emptyConnection: Connection = { name: '', origin: '', fingerprint: '' }

function Connected({service,back}:{service:Connection;back:()=>void}) {
  const { mode } = useAppearance()
  const [client,setClient]=useState<Awaited<ReturnType<typeof openService>>>()
  const [connection,setConnection]=useState<ConnectionStatus>()
  useEffect(()=>client?.observe(setConnection),[client])
  const update=useAndroidUpdate({client,origin:service.origin,mode})
  const notifications=useChatNotifications()
  const [error,setError]=useState('')
  useEffect(()=>{
    let active=true
    const opening=openService(service)
    void opening.then(value=>{if(active)setClient(value);else void value.close()}).catch(e=>{if(active)setError(e.message)})
    return ()=>{active=false;void opening.then(value=>value.close()).catch(()=>{})}
  },[service])
  const state = connection?.state
  const waiting=!error && !client
  const status=error || (state==='certificate' ? '服务证书校验失败' : '正在连接')
  const keepWorkbench = state==='online' || state==='reconnecting' || state==='stopped' || state==='sleeping'
  const connectionPage = <main className="native-shell connection-page" data-mode={mode}>
    <section className="connection-card">
      <span aria-hidden="true" className={'connection-symbol '+(waiting ? 'pending' : 'disconnected')}>{waiting ? '' : '×'}</span>
      <div role="status"><h1>{status}</h1><p>{service.name}</p></div>
      <button className="secondary" onClick={back}>管理服务连接</button>
      {update.settings ?? <section className="mw-block"><strong>关于与更新</strong>
        <p>连接成功后可校验更新。也可以在当前服务的 App 页查看 APK。</p>
        <a href={service.origin+'/#apps'} target="_blank" rel="noopener noreferrer">查看 APK 发布页</a></section>}
    </section>
  </main>
  return client ? <>
    {connection && !keepWorkbench && connectionPage}
    {(state==='reconnecting' || state==='stopped') && <ConnectionWait stopped={state==='stopped'} retry={()=>void client.reconnect()} manage={back}/>}
    <div hidden={Boolean(connection && !keepWorkbench)} style={{display:connection && !keepWorkbench?'none':'contents'}}>
    <ConnectionRecoveryContext.Provider value={Boolean(connection && state!=='online')}>
    <MobileWorkbench transport={client.transport} service={service.name} manage={back} updateSettings={update.settings}
      passwordAutofill={!connection || state==='online' ? setPasswordAutofill : undefined}
      notificationSettings={notifications.settings} notifyChatCompletion={notifications.notifyChat} notifyTeamCompletion={notifications.notifyTeam}
      notificationTarget={notifications.target} consumeNotification={notifications.consume}
      serverLink={{name:service.name,origin:service.origin,
        security:service.origin.startsWith('http:')?'WebSocket 内 TLS · 指纹校验':service.fingerprint?'HTTPS · 指纹校验':'HTTPS · 系统证书校验',
        state:connection?.state==='online' && connection.verifiedAt?'已连接':'正在验证',verifiedAt:connection?.verifiedAt}}/>
    </ConnectionRecoveryContext.Provider>
    </div>
    {state==='online' && update.prompt}
  </> :
    connectionPage
}

function App() {
  useEffect(()=>{
    const build=document.querySelector<HTMLMetaElement>('meta[name="vacp-web-build"]')?.content
    if(build) Object.assign(window,{vacpReadyBuild:build})
  },[])
  const { mode } = useAppearance()
  useEffect(()=>{if(native)setWindowTheme(mode==='night')},[mode])
  const [connections, setConnections] = useState(loadConnections)
  const [inside,setInside]=useState(native && Boolean(connections.selected))
  const [editor, setEditor] = useState<{ original?: string; values: Connection }>()
  const [confirmRemove, setConfirmRemove] = useState('')
  const [importOpen, setImportOpen] = useState(false)
  const [importText, setImportText] = useState('')
  const [showPairing, setShowPairing] = useState(false)
  const [pending, setPending] = useState('')
  const [results, setResults] = useState<Record<string, { ok: boolean; text: string }>>({})
  const [notice, setNotice] = useState('')
  const current = connections.services.find(service => service.origin === connections.selected)
  const formHeading = useRef<HTMLHeadingElement>(null)
  const editorOpen = Boolean(editor)
  useEffect(()=>{
    if (!importOpen && !editorOpen) return
    formHeading.current?.focus({preventScroll:true})
    formHeading.current?.scrollIntoView({block:'start'})
  },[importOpen,editorOpen])

  const [returnToWorkbench,setReturnToWorkbench]=useState(false)
  useNativeBack('page',!inside && Boolean(editor || importOpen || confirmRemove || showPairing || (current && returnToWorkbench)),()=>{
    if(pending)return
    if(confirmRemove)setConfirmRemove('')
    else if(editor)setEditor(undefined)
    else if(importOpen)setImportOpen(false)
    else if(showPairing)setShowPairing(false)
    else {setReturnToWorkbench(false);setInside(true)}
  })

  function save(next: typeof connections) {
    storeConnections(next)
    setConnections(next)
  }

  function edit(values: Connection = emptyConnection, original?: string) {
    setEditor({ values, original })
    setImportOpen(false)
    setConfirmRemove('')
    setNotice('')
  }

  async function saveEditor(event: FormEvent) {
    event.preventDefault()
    if (!editor || pending) return
    setPending('saving')
    try {
      const service = validateConnection(editor.values)
      if (connections.services.some(item => item.origin === service.origin && item.origin !== editor.original)) {
        throw new Error('这个服务地址已保存。请在已有服务中编辑指纹。')
      }
      const services = editor.original
        ? connections.services.map(item => item.origin === editor.original ? service : item)
        : [...connections.services, service]
      const previous=connections.services.find(item=>item.origin===editor.original)
      if (previous && (previous.origin!==service.origin || previous.fingerprint!==service.fingerprint)) await forget(previous)
      save({ services, selected: editor.original && editor.original!==connections.selected ? connections.selected : service.origin })
      setResults(previous => {
        const next = { ...previous }
        delete next[editor.original ?? service.origin]
        return next
      })
      setEditor(undefined)
      setShowPairing(false)
      setNotice('')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '无法保存服务。')
    } finally {setPending('')}
  }

  function select(service: Connection) {
    try {
      save({ ...connections, selected: service.origin })
      setConfirmRemove('')
      setShowPairing(false)
      setNotice('')
    } catch {
      setNotice('本机存储不可用，无法切换服务。')
    }
  }

  async function forget(service: Connection) {
    if (!native) return
    const client=await openService(service)
    try { await client.transport.logout() } catch { /* The native vault also clears credentials when the service is offline. */ }
    finally { await client.close() }
  }

  async function remove(service: Connection) {
    try {
      setPending(service.origin)
      await forget(service)
      const services = connections.services.filter(item => item.origin !== service.origin)
      save({ services, selected: connections.selected===service.origin ? services[0]?.origin ?? '' : connections.selected })
      setShowPairing(false)
      setConfirmRemove('')
    } catch {
      setNotice('本机存储不可用，无法移除服务。')
    } finally {setPending('')}
  }

  function importPairing(event: FormEvent) {
    event.preventDefault()
    try {
      const service = parsePairing(importText)
      edit(service, connections.services.find(item => item.origin === service.origin)?.origin)
      setImportText('')
      setNotice('请核对配对来源和证书指纹，再保存。')
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '无法导入配对配置。')
    }
  }

  async function probe(service: Connection) {
    if (pending || !native) return
    setNotice('')
    setPending(service.origin)
    try {
      const client=await openService(service)
      let ready=false
      try { ready=(await client.probe()).status==='ok' } finally {await client.close()}
      const result = {ok:ready,text:ready?'加密连接已建立，VACP 就绪。':'服务暂未就绪。'}
      setResults(previous => ({ ...previous, [service.origin]: result }))
    } catch (error) {
      const code = (error as {code?: string})?.code
      const result = { ok: false, text: (code && errors[code]) || '加密探测未完成，请重试。' }
      setResults(previous => ({ ...previous, [service.origin]: result }))
    } finally {
      setPending('')
    }
  }

  if (native && inside && current) return <Connected key={current.origin+'/'+current.fingerprint} service={current} back={()=>{setReturnToWorkbench(true);setInside(false)}}/>
  const result = current ? results[current.origin] : undefined
  return <main className="native-shell" data-mode={mode}>
    <header>
      <span className="brand"><span className="vacp-whale" aria-hidden="true"/>VACP</span>
      <h1>服务连接</h1>
    </header>
    <section className="connections" aria-label="VACP 服务">
      <div className="actions connection-tools">
        <button type="button" className={connections.services.length?'secondary':undefined} disabled={!!pending} onClick={() => edit()}>添加服务</button>
        <button type="button" className="secondary" disabled={!!pending} onClick={() => {
          setEditor(undefined)
          setConfirmRemove('')
          setImportOpen(true)
          setNotice('')
        }}>导入配对配置</button>
      </div>
      {!connections.services.length && !editor && !importOpen && <p className="muted">先添加一个 VACP 服务，或粘贴管理员发给你的配对配置。</p>}
      {connections.services.length > 0 && <ul className="services">
        {connections.services.map(service => <li key={service.origin}>
          <button className="service" type="button" disabled={!!pending} aria-pressed={connections.selected === service.origin}
            onClick={() => select(service)}>
            <strong>{service.name}</strong><small>{service.origin}</small>
            <span>{connections.selected === service.origin ? '当前服务' : '切换'}</span>
          </button>
          <div className="actions">
            {native && connections.selected===service.origin && !editor && !importOpen && <button type="button" onClick={()=>setInside(true)}>进入工作台</button>}
            <button type="button" className="secondary" disabled={!!pending} onClick={()=>edit(service,service.origin)}>编辑</button>
            <button type="button" className="danger" disabled={!!pending} onClick={()=>{setEditor(undefined);setImportOpen(false);setConfirmRemove(service.origin)}}>删除</button>
          </div>
          {confirmRemove===service.origin && <div className="remove-confirm">
            <p>从本机删除「{service.name}」的配置？</p>
            <div className="actions"><button type="button" className="danger" disabled={!!pending} onClick={()=>void remove(service)}>确认删除</button>
              <button type="button" className="secondary" disabled={!!pending} onClick={()=>setConfirmRemove('')}>取消</button></div>
          </div>}
        </li>)}
      </ul>}
      {notice && <p className="notice" role="status">{notice}</p>}
    </section>
    {importOpen && <form className="panel" onSubmit={importPairing}>
      <h2 tabIndex={-1} ref={formHeading}>导入配对配置</h2>
      <label>配对配置
        <textarea aria-label="配对配置" required maxLength={2048} rows={4} autoCapitalize="none" spellCheck={false} value={importText}
          onChange={event => setImportText(event.target.value)} />
      </label>
      <div className="actions"><button type="submit">核对配置</button>
        <button type="button" className="secondary" onClick={() => { setImportOpen(false); setNotice('') }}>取消</button></div>
    </form>}
    {editor && <form className="panel" onSubmit={saveEditor}>
      <h2 tabIndex={-1} ref={formHeading}>{editor.original?'编辑服务':'添加服务'}</h2>
      <label>服务名称
        <input required maxLength={48} value={editor.values.name} onChange={event =>
          setEditor({ ...editor, values: { ...editor.values, name: event.target.value } })} />
      </label>
      <label>服务地址
        <input type="url" autoCapitalize="none" spellCheck={false} required value={editor.values.origin}
          placeholder="http://192.168.1.10:5776" onChange={event =>
            setEditor({ ...editor, values: { ...editor.values, origin: event.target.value } })} />
      </label>
      <label>证书 SHA-256 指纹{editor.values.origin.trim().startsWith('https://')?'（系统信任的证书可留空）':''}
        <input type="text" autoCapitalize="none" spellCheck={false} autoComplete="off" maxLength={128} required={!editor.values.origin.trim().startsWith('https://')}
          placeholder="粘贴管理员提供的指纹" value={editor.values.fingerprint} onChange={event =>
            setEditor({ ...editor, values: { ...editor.values, fingerprint: event.target.value } })} />
      </label>
      <div className="actions"><button type="submit">保存服务</button>
        <button type="button" className="secondary" onClick={() => { setEditor(undefined); setNotice('') }}>取消</button></div>
    </form>}
    {current && !editor && !importOpen && <section className="panel connection-diagnostics" aria-label="连接诊断">
      <div><h2>连接诊断</h2><p>{current.name}</p><p className="muted">{current.origin.startsWith('http:')?'WebSocket 内 TLS 1.3 · 固定证书指纹':current.fingerprint?'HTTPS · 固定证书指纹':'HTTPS · 系统证书信任'}</p></div>
      <div className="actions">
        <button type="button" className="secondary" disabled={!!pending || !native} onClick={() => void probe(current)}>
          {pending === current.origin ? '正在验证…' : '验证加密连接'}
        </button>
        <button type="button" className="secondary" aria-expanded={showPairing} onClick={() => setShowPairing(value => !value)}>
          {showPairing ? '收起配对配置' : '查看配对配置'}
        </button>
      </div>
      {!native && <p className="muted">使用 Android APK 可验证连接。</p>}
      {result && <p className="result" data-ready={result.ok} role="status">{result.text}</p>}
      {showPairing && <label>可复制的配对配置<textarea aria-label="可复制的配对配置" readOnly rows={4}
        value={JSON.stringify({ v: current.origin.startsWith('https:')?2:1, ...current })} onFocus={event => event.currentTarget.select()} /></label>}

    </section>}
    <details className="native-appearance"><summary>外观与角色</summary><AppearanceSettings /></details>
  </main>
}

const previewUrl = !native ? localWorkbenchUrl() : undefined
createRoot(document.getElementById('app')!).render(previewUrl ? <LocalWorkbenchPreview url={previewUrl} /> : <App />)
