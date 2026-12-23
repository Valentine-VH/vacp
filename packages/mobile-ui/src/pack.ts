export const petNames = { lanxi: '蓝汐 · 工程师', xinglan: '星澜 · 领航员' } as const
export type PetId = keyof typeof petNames

export type PetState = 'idle' | 'thinking' | 'working' | 'attention' | 'notification' | 'error' | 'sleeping' | 'offline' | 'reading' | 'searching' | 'tap'
export type Animation = { sheet: string; frameW: number; frameH: number; cols: number; loop: boolean;
  box: { x: number; y: number; w: number; h: number }; frames: { i: number; ms: number }[]; ms: number }
export type PetPack = { id: PetId; schema: number; name: string; author: string; scale: number;
  canvas: { w: number; h: number }; animations: Record<string, Animation>;
  states: Record<PetState, string[]>; reactions: { tapLeft: string; tapRight: string };
  timings: { autoReturn: Record<string, number> } }
export const stateNames: Record<PetState, string> = {
  idle: '待命', thinking: '思考中', working: '编程中', reading: '阅读', searching: '搜索', tap: '比心', offline: '断线', attention: '已完成', notification: '等待确认', error: '运行失败', sleeping: '休息中',
}
declare const __VACP_WEB_PETS__: Record<PetId, PetPack> | null
const webPacks = typeof __VACP_WEB_PETS__ === 'undefined' ? null : __VACP_WEB_PETS__
export function assetUrl(id: PetId, file: string) { return webPacks ? '/assets/' + file : '/mobile-pets/' + id + '/' + file }
export async function loadPack(id: PetId, signal: AbortSignal) {
  if (webPacks) return webPacks[id]
  const response = await fetch(assetUrl(id, 'pack.json'), { signal })
  if (!response.ok) throw Error('missing pack')
  const pack = await response.json() as PetPack
  if (pack.schema !== 1 || pack.id !== id || !pack.animations?.idle || !pack.states?.idle ||
      !(pack.canvas.w > 0 && pack.canvas.h > 0 && pack.scale > 0)) throw Error('invalid pack')
  for (const clip of Object.values(pack.animations)) {
    if (!/^[\w-]+\.png$/.test(clip.sheet) || !clip.frames?.length || !Number.isInteger(clip.cols) || clip.cols < 1 ||
        clip.frames.some(frame => !Number.isInteger(frame.i) || frame.i < 0 || !(frame.ms > 0))) throw Error('invalid animation')
  }
  return pack
}
