import { EventEmitter } from 'node:events'

const updates = new EventEmitter()
updates.setMaxListeners(0)

export function teamChanged(room: string) {
  updates.emit(room)
}

export function watchTeam(room: string, notify: () => void) {
  updates.on(room,notify)
  return () => { updates.off(room,notify) }
}
