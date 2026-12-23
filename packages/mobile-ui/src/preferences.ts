import { useSyncExternalStore } from 'react'
import { type PetId } from './pack'

export type ThemeChoice = 'system' | 'paper' | 'night'
type Preferences = { theme: ThemeChoice; enabled: boolean; pet: PetId; petSound: boolean }
const key = 'vacp.mobile.appearance.v1'
const defaults: Preferences = { theme: 'paper', enabled: false, pet: 'lanxi', petSound: false }

function read(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (!saved) return defaults
    return {
      ...defaults,
      theme: saved.theme === 'night' || saved.theme === 'system' ? saved.theme : defaults.theme,
      enabled: saved.enabled === true,
      petSound: saved.petSound === true,
      pet: saved.pet === 'xinglan' || saved.pet === 'deepy-whale' ? 'xinglan' : defaults.pet,
    }
  } catch { return defaults }
}

let current = read()
const listeners = new Set<() => void>()
function restore(event: StorageEvent) {
  if (event.key === key || event.key === null) {
    current = read()
    listeners.forEach(notify => notify())
  }
}
function subscribe(notify: () => void) {
  if (!listeners.size) window.addEventListener('storage', restore)
  listeners.add(notify)
  return () => {
    listeners.delete(notify)
    if (!listeners.size) window.removeEventListener('storage', restore)
  }
}
export const getAppearance = () => current
export function setAppearance(change: Partial<Preferences>) {
  current = { ...current, ...change }
  try { localStorage.setItem(key, JSON.stringify(current)) } catch { /* Session-only if storage is unavailable. */ }
  listeners.forEach(notify => notify())
}
function media(query: string) {
  const result = window.matchMedia(query)
  const listen = (notify: () => void) => {
    result.addEventListener('change', notify)
    return () => result.removeEventListener('change', notify)
  }
  return () => useSyncExternalStore(listen, () => result.matches)
}
const useNight = media('(prefers-color-scheme: dark)')
export const useMobileViewport = media('(max-width: 760px)')
export const useReducedMotion = media('(prefers-reduced-motion: reduce)')
export function useAppearance() {
  const preferences = useSyncExternalStore(subscribe, () => current)
  const night = useNight()
  return { ...preferences, mode: preferences.theme === 'system' ? (night ? 'night' : 'paper') : preferences.theme }
}
