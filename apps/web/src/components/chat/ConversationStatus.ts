import { createElement } from 'react'

export type ConversationActivity = 'running' | 'question' | 'error'
export type ConversationState = ConversationActivity | 'completed' | 'stopped' | 'unknown'
const labels: Record<ConversationState, string> = {
  running: '执行中', question: '待处理', error: '异常', completed: '完成', stopped: '已停止', unknown: '状态未知',
}

export function conversationStatusLabel(status?: ConversationState | null) {
  return status ? labels[status] : undefined
}

/** 移动端将圆点叠在图标上，桌面端放在标题前。文字与圆点分开布局，读屏只播报一次。 */
export function ConversationStatus({ status, part }: { status?: ConversationState | null; part: 'dot' | 'label' }) {
  const label = conversationStatusLabel(status)
  if (!label) return null
  if (part === 'dot') return createElement('i', {
    className: 'vacp-session-dot', 'data-status': status, role: 'status', title: label, 'aria-label': label,
  })
  if (status === 'completed' || status === 'stopped' || status === 'unknown') return null
  return createElement('small', { className: 'vacp-session-state', 'data-status': status, 'aria-hidden': true }, label)
}
