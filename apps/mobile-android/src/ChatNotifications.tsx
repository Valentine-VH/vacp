import { Capacitor, registerPlugin } from '@capacitor/core'
import { useCallback, useState } from 'react'

type Kind = 'chat' | 'member' | 'leader'
const plugin = registerPlugin<{
  enable(): Promise<{ allowed: boolean }>
  show(options: { kind: Kind }): Promise<void>
}>('VacpChatNotifications')
const key = (kind: Kind) => 'vacp.chat-notifications.' + kind
const options = [
  { kind: 'chat', label: 'Chat' },
  { kind: 'member', label: 'Team 成员' },
  { kind: 'leader', label: 'Team Leader' },
] as const

export function useChatNotifications() {
  const [enabled, setEnabled] = useState(() => ({
    chat: localStorage.getItem(key('chat')) === 'true',
    member: localStorage.getItem(key('member')) === 'true',
    leader: localStorage.getItem(key('leader')) === 'true',
  }))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const available = Capacitor.isPluginAvailable('VacpChatNotifications')
  const notify = useCallback((kind: Kind) => {
    if (localStorage.getItem(key(kind)) === 'true') void plugin.show({ kind }).catch(() => {})
  }, [])
  const notifyChat = useCallback(() => notify('chat'), [notify])

  async function toggle(kind: Kind, next: boolean) {
    setBusy(true)
    setError('')
    try {
      if (next && !(await plugin.enable()).allowed) {
        setError('请在 Android 系统设置中允许 VACP 通知。')
        return
      }
      localStorage.setItem(key(kind), String(next))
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

  return { settings, notifyChat: available && enabled.chat ? notifyChat : undefined,
    notifyTeam: available && (enabled.member || enabled.leader) ? notify : undefined }
}
