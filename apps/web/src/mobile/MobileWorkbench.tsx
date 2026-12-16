import { Suspense, type ComponentType, type ReactNode } from 'react'
import { lazyPage } from '@vacp/mobile-workbench/lazy-page'
import { WorkbenchShell, type WorkbenchClient } from '@vacp/mobile-workbench'
import type { Api } from '@vacp/mobile-workbench/transport'
import type { NotificationTarget } from './conversation-index'
import type { TeamCompletion } from './TeamCompletionNotifications'
import { forgetChatDrafts } from './chat-drafts'

export type { NotificationTarget } from './conversation-index'

const WorkbenchPages = lazyPage(() => import('./WorkbenchPages'))

export type WorkbenchProps = WorkbenchClient & {
  httpAccepted?: boolean
  accountActions?: boolean
  WebDirectory?: ComponentType<{isSuper: boolean; permissions?: string[]}>
  CertificateLoginNotice?: ComponentType<{api: Api}>
  notificationSettings?: ReactNode
  notificationTarget?: NotificationTarget
  consumeNotification?: () => void
  notifyChatCompletion?: (target?: NotificationTarget) => void
  notifyTeamCompletion?: (kind: TeamCompletion, target?: NotificationTarget) => void
}

// Both hosts enter the same pages only after restoring or creating a session.
export function MobileWorkbench(props: WorkbenchProps) {
  return <WorkbenchShell key={props.serverLink?.origin ?? window.location.origin} {...props} clearDrafts={forgetChatDrafts}>
    {session => <Suspense fallback={<div className="mw-auth" role="status">正在打开工作台…</div>}>
      <WorkbenchPages key={session.user.id} {...props} {...session}/>
    </Suspense>}
  </WorkbenchShell>
}
