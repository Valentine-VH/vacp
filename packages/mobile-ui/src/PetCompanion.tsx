import { useEffect, useRef, useState } from 'react'
import { assetUrl, loadPack, mobilePet, stateNames, type PetId, type PetPack, type PetState } from './pack'
import { useAppearance, useReducedMotion } from './preferences'

function Sprite({ pack, clip, onError }: { pack: PetPack; clip: string; onError: () => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const still = useReducedMotion()
  useEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (!context) return
    const anim = pack.animations[clip]
    const w = pack.canvas.w * pack.scale, h = pack.canvas.h * pack.scale
    context.imageSmoothingEnabled = false
    context.clearRect(0, 0, w, h)
    const image = new Image()
    let timer: number | undefined, index = 0, ready = false
    function paint() {
      window.clearTimeout(timer)
      if (!ready || document.hidden) return
      const frame = anim.frames[index]
      context!.clearRect(0, 0, w, h)
      context!.drawImage(image, (frame.i % anim.cols) * anim.frameW, Math.floor(frame.i / anim.cols) * anim.frameH,
        anim.frameW, anim.frameH, anim.box.x * pack.scale, anim.box.y * pack.scale, anim.box.w * pack.scale, anim.box.h * pack.scale)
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
  }, [pack, clip, still, onError])
  return <canvas ref={canvas} width={pack.canvas.w * pack.scale} height={pack.canvas.h * pack.scale} aria-hidden="true" />
}

function Player({ id, activity, inspect }: { id: PetId; activity: PetState; inspect: boolean }) {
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
    const finished = activity === 'idle' && ['thinking', 'working'].includes(previous.current)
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
  if (failed) return <span className="vacp-pet-error" role="status">{mobilePet.name} 素材未加载
    <button type="button" onClick={() => setAttempt(value => value + 1)}>重试</button></span>
  if (!pack) return <span className="vacp-pet-loading" role="status">正在加载{mobilePet.name}…</span>
  const state = done ? 'attention' : activity
  const clip = manual || reaction || pack.states[state]?.[0] || 'idle'
  return <div className="vacp-pet" data-pet={id} data-clip={clip}>
    <button type="button" className="vacp-pet-body" aria-label={'与' + mobilePet.name + '互动'} onClick={event => {
      if (manual) return
      const bounds = event.currentTarget.getBoundingClientRect()
      setReaction(event.clientX > bounds.left + bounds.width / 2 ? pack.reactions.tapRight : pack.reactions.tapLeft)
    }}><Sprite pack={pack} clip={clip} onError={imageError} /></button>
    <span className="vacp-pet-label"><strong>{mobilePet.name}</strong><small>{manual ? '预览动作' : stateNames[state]}</small></span>
    {inspect && <label className="vacp-pet-clips">原版动作<select aria-label="预览角色动作" value={manual}
      onChange={event => { setManual(event.target.value); setReaction('') }}>
      <option value="">随会话变化</option>
      {Object.keys(pack.animations).map(name => <option key={name} value={name}>{name}</option>)}
    </select></label>}
  </div>
}

export function PetCompanion({ activity = 'idle', inspect = false }: { activity?: PetState; inspect?: boolean }) {
  const { enabled, pet } = useAppearance()
  return enabled ? <Player key={pet} id={pet} activity={activity} inspect={inspect} /> : null
}
