import type { ConversationState } from './components/chat/ConversationStatus'
export { conversationStatusLabel as dshSessionStatusLabel } from './components/chat/ConversationStatus'

export type DshSessionStatus = ConversationState
export type DshSessionStatusSource = { outcome?: 'completed'|'stopped'|'error'; running?: boolean; question?: boolean; updatedAt?: number }

export function dshSessionStatus(session: DshSessionStatusSource): DshSessionStatus | undefined {
  if (session.question) return 'question'
  if (session.running) return 'running'
  return session.outcome ?? 'unknown'
}
