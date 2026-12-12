import { useNativeBack } from '@vacp/mobile-ui'
import { useEffect, useRef, useState } from 'react'
import type { AndroidRelease, openService } from './workbenchTransport'

const CHECK_INTERVAL = 30 * 60 * 1000
const REUSE_SUCCESS_FOR = 60_000
type Check = {at:number;message:string}
const checkedInMemory = new Map<string,Check>()

// Earlier versions also persisted failures. Only successful checks may throttle polling.
function checkKey(origin:string) { return 'vacp.android-update-success:' + origin }

function lastCheck(origin:string):Check|undefined {
  const memory=checkedInMemory.get(origin)
  if (memory) return memory
  try {
    const previous=JSON.parse(localStorage.getItem(checkKey(origin))??'null') as Check|null
    if (previous && typeof previous.at==='number' && typeof previous.message==='string') return previous
  } catch {}
}

function saveCheck(origin:string, value:Check) {
  checkedInMemory.set(origin,value)
  try { localStorage.setItem(checkKey(origin),JSON.stringify(value)) } catch {}
}

export function useAndroidUpdate({client,origin,mode}:{
  client?:Awaited<ReturnType<typeof openService>>
  origin:string
  mode:'paper'|'night'
}) {
  const [release,setRelease] = useState<AndroidRelease>()
  const [busy,setBusy] = useState(false)
  useNativeBack('popup',Boolean(release),()=>{if(!busy)setRelease(undefined)})
  const [notice,setNotice] = useState('')
  const [status,setStatus] = useState(()=>lastCheck(origin))
  const [checking,setChecking] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const active = useRef(false)
  const inFlight = useRef(false)
  const recent = useRef<{client:NonNullable<typeof client>;status:Check;release:AndroidRelease|null} | null>(null)
  async function check(manual:boolean) {
    if (!client || inFlight.current) return
    const last=lastCheck(origin)
    const now=Date.now()
    if (!manual && last && now>=last.at && now-last.at<CHECK_INTERVAL) return
    const previous=recent.current
    if (manual && previous?.client===client && now>=previous.status.at && now-previous.status.at<REUSE_SUCCESS_FOR) {
      setStatus(previous.status)
      setNotice('')
      setRelease(previous.release ?? undefined)
      return
    }
    inFlight.current=true
    setChecking(true)

    let message
    try {
      const result=await client.checkUpdate()
      if (!result.enabled) message='服务端已关闭更新检查'
      else if (result.release) {
        const modes={web:'可热更新',apk:'需要更新 APK'}
        const mode=result.release.updateMode
        message=(mode ? modes[mode] : '发现更新，下载后检查兼容性')+' · 构建 '+result.release.versionCode
      } else message=result.published===false ? '服务器暂无可用发布包' : '已是该服务器发布的最新构建'
      if (!active.current) return
      const success={at:Date.now(),message}
      recent.current={client,status:success,release:result.release}
      saveCheck(origin,success)
      setStatus(success)
      setNotice('')
      setRelease(result.release ?? undefined)
    } catch (error) {
      recent.current=null
      message=(error as {code?:string})?.code==='CERTIFICATE_REJECTED'
        ? '证书校验失败，请在管理服务连接中核对指纹'
        : (error as {status?:number})?.status===404 ? '该服务暂未提供更新检查' : '检查失败，请确认网络后重试'
      if (active.current) setStatus({at:Date.now(),message})
    } finally {
      inFlight.current=false
      if (active.current) setChecking(false)
    }
  }
  useEffect(() => {
    active.current=true
    const checkVisible=()=>{if(!document.hidden)void check(false)}
    checkVisible()
    const timer=window.setInterval(checkVisible,CHECK_INTERVAL)
    document.addEventListener('visibilitychange',checkVisible)
    return () => { active.current=false;clearInterval(timer);document.removeEventListener('visibilitychange',checkVisible) }
  },[client,origin])

  useEffect(() => {
    if (release && !dialog.current?.open) dialog.current?.showModal()
  },[release])

  async function install(update:AndroidRelease) {
    setBusy(true)
    setNotice('')
    if (!client) { setBusy(false); return }
    try {
      const result = await client.installUpdate(update)
      recent.current=null
      const value={at:Date.now(),message:result==='web'?'可热更新 · 正在应用资源构建 '+update.versionCode:'需要更新 APK · 构建 '+update.versionCode}
      saveCheck(origin,value)
      setStatus(value)
      if (result === 'permission') setNotice('允许 VACP 安装应用后，返回并再次点击更新。')
      else setRelease(undefined)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '无法安装更新，请稍后重试。')
    } finally { setBusy(false) }
  }

  const settings=client && <section className="mw-block mw-update">
    <strong>关于与更新</strong><p>当前服务器 · {origin}</p>
    <p>APK {client.build.version} · 构建 {client.build.nativeVersionCode ?? '旧客户端未提供'}</p>
    <p>当前界面资源 · 构建 {client.build.versionCode}</p>
    {status && <p role="status">{new Date(status.at).toLocaleString('zh-CN')} · {status.message}</p>}
    <button type="button" className="android-check-update" disabled={checking || busy} onClick={()=>void check(true)}>
      {checking?'正在检查…':'检查更新'}
    </button>
  </section>
  const prompt=release && <dialog ref={dialog} className="android-update-prompt" data-mode={mode} aria-labelledby="android-update-title"
    onCancel={event => { event.preventDefault(); if (!busy) setRelease(undefined) }}>
    <h2 id="android-update-title">发现 App 更新</h2>
    <p>版本 {release.version} · 构建 {release.versionCode}</p>
    <p>{release.updateMode==='web'?'可热更新，校验后在应用内加载。':release.updateMode==='apk'?'需要更新 APK，校验后将打开 Android 安装界面。':'下载校验后将判断是否可以热更新。'}</p>
    {release.notes && <p className="android-update-notes">{release.notes}</p>}
    {notice && <p role="status">{notice}</p>}
    <div>
      <button type="button" disabled={busy} onClick={() => setRelease(undefined)}>稍后</button>
      <button type="button" disabled={busy} onClick={() => void install(release)}>{busy?'正在下载并校验…':'立即更新'}</button>
    </div>
  </dialog>
  return {settings,prompt}
}
