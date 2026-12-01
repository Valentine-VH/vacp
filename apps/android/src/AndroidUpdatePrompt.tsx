import { useEffect, useRef, useState } from 'react'
import type { AndroidRelease, openService } from './workbenchTransport'

const CHECK_INTERVAL = 6 * 60 * 60 * 1000
const MANUAL_INTERVAL = 60_000
type Check = {at:number;message:string}
const checkedInMemory = new Map<string,Check>()

function checkKey(origin:string) { return 'vacp.android-update-status:' + origin }

function lastCheck(origin:string):Check|undefined {
  const memory=checkedInMemory.get(origin)
  if (memory) return memory
  try {
    const previous=JSON.parse(localStorage.getItem(checkKey(origin))??'null') as Check|null
    if (previous && typeof previous.at==='number' && typeof previous.message==='string') return previous
    const at=Number(localStorage.getItem('vacp.last-android-update-check:'+origin))
    if (at>0) return {at,message:'已检查更新'}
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
  const [notice,setNotice] = useState('')
  const [status,setStatus] = useState(()=>lastCheck(origin))
  const [checking,setChecking] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const active = useRef(false)
  const inFlight = useRef(false)
  async function check(manual:boolean) {
    if (!client || inFlight.current) return
    const last=lastCheck(origin)
    const now=Date.now()
    if (last && now>=last.at && now-last.at<(manual ? MANUAL_INTERVAL : CHECK_INTERVAL)) {
      if (manual) setStatus({...last,message:'请间隔至少 1 分钟再检查'})
      return
    }
    inFlight.current=true
    setChecking(true)
    saveCheck(origin,{at:now,message:'正在检查更新'})
    let message
    try {
      const result=await client.checkUpdate()
      message=!result.enabled ? '该服务未启用更新' : result.release ? '发现新版本' : '暂无可用更新'
      if (active.current && result.release) { setNotice(''); setRelease(result.release) }
    } catch (error) {
      message=(error as {code?:string})?.code==='CERTIFICATE_REJECTED'
        ? '证书校验失败，请在管理服务连接中核对指纹'
        : (error as {status?:number})?.status===404 ? '该服务暂未提供更新检查' : '检查失败，请确认网络和服务状态'
    } finally {
      inFlight.current=false
    }
    const result={at:now,message}
    saveCheck(origin,result)
    if (active.current) { setStatus(result);setChecking(false) }
  }
  useEffect(() => {
    active.current=true
    void check(false)
    return () => { active.current=false }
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
      if (result === 'permission') setNotice('允许 VACP 安装应用后，返回并再次点击下载并安装。')
      else setRelease(undefined)
    } catch (error) {
      setNotice(error instanceof Error ? error.message : '无法安装更新，请稍后重试。')
    } finally { setBusy(false) }
  }

  const settings=client && <section className="mw-block">
    <strong>App 更新</strong><p>当前版本 {client.build.version} · 构建 {client.build.versionCode}</p>
    {status && <p role="status">{new Date(status.at).toLocaleString('zh-CN')} · {status.message}</p>}
    <button type="button" className="android-check-update" disabled={checking || busy} onClick={()=>void check(true)}>
      {checking?'正在检查…':'检查更新'}
    </button>
  </section>
  const prompt=release && <dialog ref={dialog} className="android-update-prompt" data-mode={mode} aria-labelledby="android-update-title"
    onCancel={event => { event.preventDefault(); if (!busy) setRelease(undefined) }}>
    <h2 id="android-update-title">发现 App 更新</h2>
    <p>版本 {release.version} · 构建 {release.versionCode}</p>
    {release.notes && <p className="android-update-notes">{release.notes}</p>}
    {notice && <p role="status">{notice}</p>}
    <div>
      <button type="button" disabled={busy} onClick={() => setRelease(undefined)}>稍后</button>
      <button type="button" disabled={busy} onClick={() => void install(release)}>{busy?'正在下载并校验…':'下载并安装'}</button>
    </div>
  </dialog>
  return {settings,prompt}
}
