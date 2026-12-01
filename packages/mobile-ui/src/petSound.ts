import { getAppearance } from './preferences'
import type { PetId } from './pack'

let audio: AudioContext | undefined
let lastTap = -Infinity

export function preparePetAudio() {
  try {
    audio ??= new AudioContext()
    if (audio.state === 'suspended') void audio.resume().catch(() => {})
  } catch { /* Audio is optional on older WebViews. */ }
}

export function playPetCompletion() {
  const { enabled, petSound, pet } = getAppearance()
  if (!enabled || !petSound || document.hidden || audio?.state !== 'running') return
  const pitch = pet === 'deepy-whale' ? 360 : 600
  for (const [offset, frequency] of [[0,pitch],[0.12,pitch*1.5]]) {
    const start = audio.currentTime + offset
    const tone = audio.createOscillator()
    const gain = audio.createGain()
    tone.frequency.value = frequency
    gain.gain.setValueAtTime(0.0001,start)
    gain.gain.exponentialRampToValueAtTime(0.045,start+0.015)
    gain.gain.exponentialRampToValueAtTime(0.0001,start+0.18)
    tone.connect(gain).connect(audio.destination)
    tone.onended = () => { tone.disconnect(); gain.disconnect() }
    tone.start(start)
    tone.stop(start+0.19)
  }
}

export async function playPetTap(pet: PetId, right: boolean) {
  const now = performance.now()
  if (document.hidden || now - lastTap < 160 || typeof AudioContext === 'undefined') return
  lastTap = now
  try {
    audio ??= new AudioContext()
    if (audio.state === 'suspended') await audio.resume()
    if (audio.state !== 'running' || document.hidden || performance.now() - now > 400) return
    const tone = audio.createOscillator()
    const gain = audio.createGain()
    const start = audio.currentTime
    const pitch = pet === 'deepy-whale' ? 360 : 640
    tone.type = pet === 'deepy-whale' ? 'sine' : 'triangle'
    tone.frequency.setValueAtTime(pitch, start)
    tone.frequency.exponentialRampToValueAtTime(pitch * (right ? 1.45 : 0.8), start + 0.09)
    gain.gain.setValueAtTime(0.0001, start)
    gain.gain.exponentialRampToValueAtTime(0.07, start + 0.012)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.13)
    tone.connect(gain).connect(audio.destination)
    tone.onended = () => { tone.disconnect(); gain.disconnect() }
    tone.start(start)
    tone.stop(start + 0.14)
  } catch { /* Audio output may be unavailable while the animation is still interactive. */ }
}
