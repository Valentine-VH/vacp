export type DshSessionStatus = 'running' | 'question' | 'completed' | 'error' | 'unknown'

export type DshSessionStatusSource = { outcome?: 'completed'|'error'; running?: boolean; question?: boolean; updatedAt?: number }

const statusLabels: Record<DshSessionStatus, string> = {
  running: '执行中',
  question: '待回答',
  completed: '完成', error: '异常', unknown: '状态未知',
}

export function dshSessionStatus(session: DshSessionStatusSource): DshSessionStatus | undefined {
  if (session.question) return 'question'
  if (session.running) return 'running'
  return session.outcome ?? 'unknown'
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
