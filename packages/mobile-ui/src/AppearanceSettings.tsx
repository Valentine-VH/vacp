import { setAppearance, useAppearance } from './preferences'
import { PetCompanion } from './PetCompanion'
import { petNames } from './pack'

export function AppearanceSettings() {
  const { theme, enabled, pet, petSound } = useAppearance()
  return <fieldset className="vacp-appearance-settings"><legend>外观与角色</legend>
    <label>界面模式<select aria-label="界面模式" value={theme} onChange={event => {
      const next = event.target.value
      if (next === 'system' || next === 'paper' || next === 'night') setAppearance({ theme: next })
    }}><option value="paper">白纸 · 日间</option><option value="night">夜航 · 夜间</option><option value="system">跟随系统</option></select></label>
    <label className="vacp-pet-switch">显示虚拟形象<input type="checkbox" role="switch" checked={enabled}
      onChange={event => setAppearance({ enabled: event.target.checked })} /></label>
    {enabled && <label>虚拟形象<select value={pet} onChange={event=>{
      const id=event.target.value
      if(id==='lanxi' || id==='xinglan')setAppearance({pet:id})
    }}>
      {Object.entries(petNames).map(([id,name])=><option key={id} value={id}>{name}</option>)}
    </select></label>}
    {enabled && <label className="vacp-pet-switch">启用虚拟形象音效<input type="checkbox" role="switch" checked={petSound}
      onChange={event => setAppearance({petSound:event.target.checked})} /></label>}
    {enabled && <PetCompanion inspect />}
  </fieldset>
}
