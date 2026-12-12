import { useEffect, useRef, useState } from 'react'
import { Button } from 'antd'
import { completionTracker, type TeamCompletion } from './team-completion-tracker'
import type { WorkbenchTransport } from './transport'
import { maxStreamRetries, mobileBackgroundGraceMs, watch } from './watch'

export type { TeamCompletion } from './team-completion-tracker'

export function useTeamCompletionNotifications({ workspaceId, transport, notify }: {
  workspaceId?: string
  transport: WorkbenchTransport
  notify?: Parameters<typeof completionTracker>[0]
}) {
  const [revision,retry]=useState(0)
  const [stopped,setStopped]=useState(false)
  const tracker=useRef<ReturnType<typeof completionTracker> | null>(null)
  useEffect(()=>{
    tracker.current=notify ? completionTracker(notify) : null
  },[workspaceId,transport,notify])
  useEffect(()=>{
    setStopped(false)
    if (!workspaceId || !notify) return
    return watch(transport,'workspaces/'+workspaceId+'/agent-teams/notifications/updates',
      frame=>tracker.current?.(frame),attempt=>setStopped(attempt>maxStreamRetries),
      {backgroundGraceMs:mobileBackgroundGraceMs})
  },[workspaceId,transport,notify,revision])
  return stopped ? <Button onClick={()=>retry(n=>n+1)}>重新连接 Team 通知</Button> : null
}
