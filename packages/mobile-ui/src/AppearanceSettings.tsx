import { setAppearance, useAppearance } from './preferences'
import { mobilePet } from './pack'

export function AppearanceSettings() {
  const { theme, enabled } = useAppearance()
  return <fieldset className="vacp-appearance-settings"><legend>外观与角色</legend>
    <label>界面模式<select aria-label="界面模式" value={theme} onChange={event => {
      const next = event.target.value
      if (next === 'system' || next === 'paper' || next === 'night') setAppearance({ theme: next })
    }}><option value="paper">白纸 · 日间</option><option value="night">夜航 · 夜间</option><option value="system">跟随系统</option></select></label>
    <label className="vacp-pet-switch">显示{mobilePet.name}<input type="checkbox" role="switch" checked={enabled}
      onChange={event => setAppearance({ enabled: event.target.checked })} /></label>
  </fieldset>
}
