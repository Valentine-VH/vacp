import type { ConsolePage } from '../../server/src/console-directory'

export function visiblePages(pages: readonly ConsolePage[], isSuper: boolean, permissions?: string[]) {
  return pages.filter(page => {
    if (page.key.startsWith('system-')) return isSuper
    if (page.key === 'models') return permissions?.includes('members:manage')
    return !!permissions || ['workspace', 'chat', 'apps'].includes(page.key)
  })
}

export function matchesQuery(query: string, fields: (string | undefined)[]) {
  const text = fields.join(' ').toLowerCase()
  const compact = text.replaceAll(' ', '')
  return query.trim().toLowerCase().split(/\s+/).every(term => compact.includes(term))
}

export function findPages(pages: ConsolePage[], query: string) {
  const input = query.trim().toLowerCase()
  if (!input) return pages
  function rank({label}: ConsolePage) {
    const name = label.toLowerCase()
    return name === input ? 0 : name.startsWith(input) ? 1 : name.includes(input) ? 2 : 3
  }
  return pages.filter(({label, group, description, keywords}) =>
    matchesQuery(input, [label, group, description, keywords])
  ).sort((a, b) => rank(a) - rank(b))
}

// Scope the saved selection to both the account and the server, including in the native app.
function selectionKey(origin: string, userId: string) {
  return 'vacp.workspace.' + JSON.stringify([origin, userId])
}

export function rememberSpace(origin: string, userId: string, id: string) {
  if (!id) return
  try { localStorage.setItem(selectionKey(origin, userId), id) } catch { /* Private browsing */ }
}

export function preferredSpace<T extends {id: string}>(spaces: T[], origin: string, userId: string, selected?: string) {
  let preference = selected
  if (!preference) {
    try { preference = localStorage.getItem(selectionKey(origin, userId)) ?? '' } catch { /* Private browsing */ }
  }
  return spaces.find(item => item.id === preference) ?? spaces[0]
}
