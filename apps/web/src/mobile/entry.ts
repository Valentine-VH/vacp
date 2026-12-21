import { mobilePage, routeKey } from '@vacp/mobile-workbench/routes'
export { mobilePage }

type Address = Pick<Location, 'pathname' | 'search' | 'hash'>

function entryView({pathname, search}: Omit<Address, 'hash'>) {
  return /^\/m(?:\/(?:index\.html)?)?$/.test(pathname) ? 'mobile' : new URLSearchParams(search).get('view')
}

export function fixedMobileEntry(address: Omit<Address, 'hash'>) {
  return entryView(address) === 'mobile'
}

// A tab can opt into retaining its HTTP choice on reload. Never use this for
// fresh navigations, shared links, authorization, or token-bearing routes.
const httpChoiceKey='vacp.http-workbench.reload'

export function reloadableWorkbench(address:URL) {
  return address.protocol==='http:' && !address.username && !address.password &&
    (!address.search || address.search==='?view=mobile') &&
    (address.pathname==='/' || /^\/m(?:\/(?:index\.html)?)?$/.test(address.pathname)) &&
    !address.hash.includes('?') && !!mobilePage(address.hash.slice(1))
}

export function restoreHttpChoice(address:URL) {
  if(!reloadableWorkbench(address))return false
  try {
    const navigation=performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming|undefined
    return navigation?.type==='reload' && sessionStorage.getItem(httpChoiceKey)===address.origin
  } catch {return false}
}

export function rememberHttpChoice(address:URL,remember:boolean) {
  try {
    if(remember && reloadableWorkbench(address))sessionStorage.setItem(httpChoiceKey,address.origin)
    else sessionStorage.removeItem(httpChoiceKey)
  } catch { /* Storage is optional. Consent still applies to this page. */ }
}

export function webEntry(address: Address, mobile: boolean, secure: boolean, directory: readonly {key: string}[], httpAccepted = false) {
  const key = routeKey(address.hash)
  if (key === 'authorize') return 'authorization'
  const view = entryView(address)
  if (!mobile && view !== 'mobile') return 'console'
  if (!secure && !httpAccepted) return 'access'
  if (view === 'desktop' || view === 'dsh-console' || key.startsWith('setup=')) return 'console'
  // Keep unknown bookmarks on the workbench's chat fallback. More links use the Web directory.
  if (!mobilePage(key) && directory.some(page => page.key === key)) return 'console'
  return 'workbench'
}

// Back/forward can change the path or view without changing the fragment.
export function addressStore(browser: Window) {
  return {
    getSnapshot: () => browser.location.href,
    subscribe(notify: () => void) {
      browser.addEventListener('popstate', notify)
      browser.addEventListener('hashchange', notify)
      return () => {
        browser.removeEventListener('popstate', notify)
        browser.removeEventListener('hashchange', notify)
      }
    },
  }
}

export function workbenchUrl(hash: string) {
  return '/m/#' + (mobilePage(hash) ?? 'chat')
}

// Only the deployer's explicit HTTPS origin is eligible. Never forward query strings,
// activation codes, arbitrary hash data or a destination from an incoming link.
export function secureWorkbenchUrl(origin: string | undefined, hash: string) {
  if (!origin) return
  try {
    const url = new URL(origin)
    if (url.protocol === 'https:' && !url.username && !url.password &&
        url.pathname === '/' && !url.search && !url.hash) {
      return new URL(workbenchUrl(hash), url.origin).href
    }
  } catch { /* An invalid deployment setting must not produce a login link. */ }
}
