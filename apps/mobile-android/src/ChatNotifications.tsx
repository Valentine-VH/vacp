import { Capacitor, registerPlugin } from '@capacitor/core'
import { useCallback, useEffect, useState } from 'react'
import type { NotificationTarget } from '@vacp/web/mobile-workbench'
import { consumeNotification, listenNotificationOpens, rememberNotification } from './notification-routes'

type Kind = 'chat' | 'member' | 'leader'
const plugin = registerPlugin<{
  enable(): Promise<{ allowed: boolean }>
  show(options: { kind: Kind;token?:string }): Promise<void>
  addListener(name:'notificationOpen',callback:(event:{token:string})=>void):Promise<{remove():Promise<void>}>
}>('VacpChatNotifications')
const key = (kind: Kind) => 'vacp.chat-notifications.' + kind
const storage={
  getItem:(name:string)=>localStorage.getItem(name),
  setItem:(name:string,value:string)=>localStorage.setItem(name,value),
}
function enabledFor(kind:Kind) {
  try {return storage.getItem(key(kind))==='true'} catch {return false}
}
const options = [
  { kind: 'chat', label: 'Chat' },
  { kind: 'member', label: 'Team 成员' },
  { kind: 'leader', label: 'Team Leader' },
] as const

export function useChatNotifications() {
  const [enabled, setEnabled] = useState(() => ({
    chat: enabledFor('chat'),
    member: enabledFor('member'),
    leader: enabledFor('leader'),
  }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const available = Capacitor.isPluginAvailable('VacpChatNotifications')
  const [target,setTarget]=useState<NotificationTarget>()
  const consume=useCallback(()=>setTarget(current=>current===target?undefined:current),[target])
  useEffect(()=>{
    if(!available)return
    return listenNotificationOpens(storage,onOpen=>plugin.addListener('notificationOpen',onOpen),setTarget)
  },[available])
  const notify = useCallback((kind: Kind,destination?:NotificationTarget) => {
    if (!enabledFor(kind))return
    const token=destination && rememberNotification(storage,destination)
    void plugin.show({ kind,token }).catch(() => {if(token)consumeNotification(storage,token)})
  }, [])
  const notifyChat = useCallback((destination?:NotificationTarget) => notify('chat',destination), [notify])

  async function toggle(kind: Kind, next: boolean) {
    setBusy(true)
    setError('')
    try {
      if (next && !(await plugin.enable()).allowed) {
        setError('请在 Android 系统设置中允许 VACP 通知。')
        return
      }
      storage.setItem(key(kind), String(next))
      setEnabled(previous => ({ ...previous, [kind]: next }))
    } catch {
      setError('无法更新通知设置，请重试。')
    } finally {
      setBusy(false)
    }
  }

  const settings = available && <section className="mw-block" aria-label="通知">
    <strong>回复完成通知</strong>
    {options.map(({ kind, label }) => <label className="mw-notification-row" key={kind}>
      <span>{label}</span><input className="mw-notification-switch" type="checkbox" role="switch" checked={enabled[kind]}
        disabled={busy} onChange={event => void toggle(kind, event.target.checked)}/>
    </label>)}
    {error && <p role="status">{error}</p>}
  </section>

  return { settings,target,consume,notifyChat: available && enabled.chat ? notifyChat : undefined,
    notifyTeam: available && (enabled.member || enabled.leader) ? notify : undefined }
}
