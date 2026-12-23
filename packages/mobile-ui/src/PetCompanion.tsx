import { useEffect, useMemo, useRef, useState } from 'react'
import { assetUrl, loadPack, petNames, stateNames, type PetId, type PetPack, type PetState } from './pack'
import { useAppearance, useReducedMotion } from './preferences'
import { playPetTap, preparePetAudio } from './petSound'

function Sprite({ pack, clip, fitted, onError }: { pack: PetPack; clip: string; fitted: boolean; onError: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const still = useReducedMotion()
  const bounds = useMemo(() => {
    if (!fitted) return {x:0,y:0,...pack.canvas}
    // Keep every clip in the same coordinate system, including tap reactions.
    const boxes = Object.values(pack.animations).map(animation => animation.box)
    const x = Math.min(...boxes.map(box => box.x))
    const y = Math.min(...boxes.map(box => box.y))
    return {x,y,w:Math.max(...boxes.map(box => box.x + box.w)) - x,
      h:Math.max(...boxes.map(box => box.y + box.h)) - y}
  }, [pack, fitted])
  useEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (!context) return
    const anim = pack.animations[clip]
    const {width:w,height:h} = context.canvas
    context.imageSmoothingEnabled = true
    const image = new Image()
    let timer: number | undefined, index = 0, ready = false
    function paint() {
      window.clearTimeout(timer)
      if (!ready || document.hidden) return
      const frame = anim.frames[index]
      context!.clearRect(0, 0, w, h)
      context!.drawImage(image, (frame.i % anim.cols) * anim.frameW, Math.floor(frame.i / anim.cols) * anim.frameH,
        anim.frameW, anim.frameH, (anim.box.x - bounds.x) * pack.scale, (fitted ? bounds.h - anim.box.h : anim.box.y) * pack.scale, anim.box.w * pack.scale, anim.box.h * pack.scale)
      if (!still && (anim.loop || index < anim.frames.length - 1)) {
        timer = window.setTimeout(() => { index = (index + 1) % anim.frames.length; paint() }, frame.ms)
      }
    }
    image.onload = () => { ready = true; paint() }
    image.onerror = onError
    image.src = assetUrl(pack.id, anim.sheet)
    document.addEventListener('visibilitychange', paint)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', paint)
      image.onload = image.onerror = null
      if (!ready) image.removeAttribute('src')
    }
  }, [pack, clip, bounds, fitted, still, onError])
  return <canvas ref={canvas} width={bounds.w * pack.scale} height={bounds.h * pack.scale} aria-hidden="true" />
}

function Player({ id, activity, inspect, fitted }: { id: PetId; activity: PetState; inspect: boolean; fitted: boolean }) {
  const { petSound } = useAppearance()
  useEffect(() => {
    if (!petSound) return
    document.addEventListener('click', preparePetAudio, true)
    document.addEventListener('keydown', preparePetAudio, true)
    return () => {
      document.removeEventListener('click', preparePetAudio, true)
      document.removeEventListener('keydown', preparePetAudio, true)
    }
  }, [petSound])
  const [pack, setPack] = useState<PetPack>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [manual, setManual] = useState('')
  const [reaction, setReaction] = useState('')
  const [done, setDone] = useState(false)
  const previous = useRef(activity)
  const imageError = useRef(() => setFailed(true)).current
  useEffect(() => {
    const request = new AbortController()
    setFailed(false)
    setPack(undefined)
    loadPack(id, request.signal).then(value => {
      if (!request.signal.aborted) setPack(value)
    }).catch(() => { if (!request.signal.aborted) setFailed(true) })
    return () => request.abort()
  }, [id, attempt])
  useEffect(() => {
    const finished = activity === 'idle' && ['thinking', 'working', 'reading', 'searching'].includes(previous.current)
    previous.current = activity
    setDone(finished)
    setReaction('')
    if (!finished) return
    const timer = window.setTimeout(() => setDone(false), pack?.timings.autoReturn.attention ?? 3000)
    return () => window.clearTimeout(timer)
  }, [activity, pack])
  useEffect(() => {
    if (!reaction || !pack) return
    const timer = window.setTimeout(() => setReaction(''), pack.animations[reaction].ms)
    return () => window.clearTimeout(timer)
  }, [reaction, pack])
  const [asleep, sleep] = useState(false)
  useEffect(() => {
    if (activity !== 'idle' || reaction || manual || inspect) { sleep(false); return }
    const timer = window.setTimeout(() => sleep(true), 90000)
    return () => window.clearTimeout(timer)
  }, [activity, reaction, manual, inspect])
  if (failed) return <span className="vacp-pet-error" role="status">{petNames[id]} 素材未加载
    <button type="button" onClick={() => setAttempt(value => value + 1)}>重试</button></span>
  if (!pack) return <span className="vacp-pet-loading" role="status">正在加载{petNames[id]}…</span>
  const state = done ? 'attention' : asleep && activity === 'idle' ? 'sleeping' : activity
  const clip = manual || reaction || pack.states[state]?.[0] || 'idle'
  return <div className="vacp-pet" data-pet={id} data-clip={clip}>
    <button type="button" className="vacp-pet-body" aria-label={'与' + petNames[id] + '互动'} onMouseDown={event=>event.preventDefault()} onClick={event => {
      if (manual) return
      const bounds = event.currentTarget.getBoundingClientRect()
      const right = event.clientX > bounds.left + bounds.width / 2
      if (petSound) void playPetTap(id, right)
      setReaction(right ? pack.reactions.tapRight : pack.reactions.tapLeft)
    }}><Sprite pack={pack} clip={clip} fitted={fitted} onError={imageError} /></button>
    {inspect && <span className="vacp-pet-label"><strong>{petNames[id]}</strong><small>{manual ? '预览动作' : stateNames[state]}</small></span>}
    {inspect && <label className="vacp-pet-clips">动作预览<select aria-label="预览角色动作" value={manual}
      onChange={event => { setManual(event.target.value); setReaction('') }}>
      <option value="">随会话变化</option>
      {Object.keys(pack.animations).map(name => <option key={name} value={name}>{stateNames[name as PetState] ?? name}</option>)}
    </select></label>}
  </div>
}

export function PetCompanion({ activity = 'idle', inspect = false, fitted = false }: { activity?: PetState; inspect?: boolean; fitted?: boolean }) {
  const { enabled, pet } = useAppearance()
  return enabled ? <Player key={pet} id={pet} activity={activity} inspect={inspect} fitted={fitted} /> : null
}
