import { useEffect } from 'react'
import type { Api } from './transport'
import type { TeamRoomFeed } from './team-room-feed'
import { refreshWhenVisible } from './team-refresh'

export type TeamCompletion = 'member' | 'leader'
type Room = { id: string; leaderId: string | null }

export function TeamCompletionNotifications({ workspaceId, api, feed, notify }: {
  workspaceId: string
  api: Api
  feed: TeamRoomFeed
  notify: (kind: TeamCompletion) => void
}) {
  useEffect(() => {
    const base = 'workspaces/' + workspaceId + '/agent-teams/rooms'
    const rooms = new Map<string, ReturnType<typeof monitor>>()

    function monitor(room: Room) {
      let previous: Set<string> | undefined
      const stop = feed.listen(base + '/' + room.id, {
        messages(replies) {
          const completed = new Map<string, TeamCompletion>()
          for (const reply of replies) {
            if (reply.agentStatus === 'succeeded') {
              completed.set(reply.id, reply.targetAgentId && reply.targetAgentId === room.leaderId ? 'leader' : 'member')
            }
            for (const child of reply.childTasks) {
              if (child.status === 'succeeded') completed.set(child.id, 'member')
            }
          }
          if (previous) {
            for (const [id, kind] of completed) if (!previous.has(id)) notify(kind)
          }
          previous = new Set(completed.keys())
        },
      })
      return { stop, setRoom(next: Room) { room = next } }
    }

    const stopListing = refreshWhenVisible(async active => {
      try {
        const next = await api<Room[]>(base)
        if (active()) {
          const ids = new Set(next.map(room => room.id))
          for (const [id, entry] of rooms) {
            if (!ids.has(id)) { entry.stop(); rooms.delete(id) }
          }
          for (const room of next) {
            const entry = rooms.get(room.id)
            if (entry) entry.setRoom(room)
            else rooms.set(room.id, monitor(room))
          }
        }
        return 30_000
      } catch { return 10_000 }
    }, true)
    return () => {
      stopListing()
      for (const entry of rooms.values()) entry.stop()
    }
  }, [workspaceId, api, feed, notify])

  return null
}
