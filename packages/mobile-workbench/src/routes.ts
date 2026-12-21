// One ordered directory for the Web entry resolver, the APK and both navigation bars.
export const mobilePages = [
  { id: 'chat', label: '会话' },
  { id: 'agent-teams', label: '团队' },
  { id: 'agent', label: '设备' },
  { id: 'more', label: '更多' },
] as const

export type MobilePage = typeof mobilePages[number]['id']

export function routeKey(hash: string) {
  return hash.replace(/^#/, '').split('?', 1)[0]
}

export function mobilePage(hash: string): MobilePage | undefined {
  const key = routeKey(hash)
  if (!key) return 'chat'
  if (key === 'projects') return 'agent-teams'
  return mobilePages.find(page => page.id === key)?.id
}
