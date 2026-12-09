// DSH 会话列表状态点与未读跟踪。
// 蓝点=执行中（宿主 Agent 运行态）、黄点=待回答（问题卡未决）、绿点=执行完未读。
// 「未读」以本端 localStorage 记录的最近阅读时间与会话 updatedAt 比较；
// 打开会话或会话内收到新帧时都会刷新阅读时间，因此仅关闭后才可能变为未读。

export type DshSessionStatus = 'running' | 'question' | 'unread'

export type DshSessionStatusSource = { running?: boolean; question?: boolean; updatedAt?: number }

const storeKey = 'vacp:dsh-read'
const statusLabels: Record<DshSessionStatus, string> = {
  running: '执行中',
  question: '待回答',
  unread: '有未读回复',
}

function readMap(): Record<string, number> {
  try {
    const parsed = JSON.parse(localStorage.getItem(storeKey) ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed as Record<string, number> : {}
  } catch {
    return {}
  }
}

function writeMap(map: Record<string, number>) {
  try { localStorage.setItem(storeKey, JSON.stringify(map)) } catch { /* 配额或隐私模式下静默放弃 */ }
}

export function sessionReadAt(key: string): number | undefined {
  const value = readMap()[key]
  return Number.isFinite(value) ? value : undefined
}

/** 记录一次阅读：取本端时间与已知 updatedAt 的较大者，避免宿主时钟略快导致恒为未读。 */
export function markSessionRead(key: string, updatedAt?: number) {
  const map = readMap()
  const stamp = Math.max(Date.now(), Number.isFinite(updatedAt) ? updatedAt as number : 0)
  if (map[key] === stamp) return
  map[key] = stamp
  // 只保留最近 500 条，防止长期使用膨胀。
  const entries = Object.entries(map).sort((left, right) => right[1] - left[1])
  writeMap(Object.fromEntries(entries.slice(0, 500)))
}

export function dshSessionStatus(session: DshSessionStatusSource, readKey: string): DshSessionStatus | undefined {
  if (session.running) return 'running'
  if (session.question) return 'question'
  const readAt = sessionReadAt(readKey)
  // 从未在 VACP 打开过的会话不打点，避免历史会话全部标绿。
  if (readAt === undefined) return undefined
  return (session.updatedAt ?? 0) > readAt ? 'unread' : undefined
}

export function dshSessionStatusLabel(status: DshSessionStatus | undefined) {
  return status ? statusLabels[status] : undefined
}

/** 会话状态的圆点标记；列表行内使用，title/aria 提供文字说明。 */
export function DshSessionDot({ status }: { status: DshSessionStatus | undefined }) {
  if (!status) return null
  const label = statusLabels[status]
  return <i className="vacp-session-dot" data-status={status} title={label} aria-label={label} role="status" />
}
