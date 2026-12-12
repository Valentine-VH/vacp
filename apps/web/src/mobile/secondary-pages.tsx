import { Suspense, type ComponentType } from 'react'
import { lazyPage } from '@vacp/mobile-workbench/lazy-page'
import { ListSkeleton } from './RecentChats'

// CachedTab decides when to mount each page. Keep its navigation, refresh
// indicator and the other tabs mounted while that page's code is in flight.
function lazyTab<P extends object>(load: () => Promise<{default: ComponentType<P>}>) {
  const Page=lazyPage(load)
  return function Tab(props:P) {
    return <Suspense fallback={<ListSkeleton/>}><Page {...props}/></Suspense>
  }
}

// Member DMs use the same lazy component as the Team tab. A static import
// from ChatWorkbench would otherwise pull the entire task editor into Chat.
export const AgentTeams=lazyTab(async()=>({default:(await import('../AgentTeams')).AgentTeams}))
export const ProjectBoard=lazyTab(async()=>({default:(await import('../ProjectBoard')).ProjectBoard}))
export const AgentDevices=lazyTab(async()=>({default:(await import('./MobileDevices')).AgentDevices}))
