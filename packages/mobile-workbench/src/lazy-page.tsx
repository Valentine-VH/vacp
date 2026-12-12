import { lazy, type ComponentType } from 'react'
import './lazy-page.css'

function PageUnavailable() {
  return <section className="vacp-page-unavailable" role="alert">
    <strong>页面资源加载失败</strong>
    <p>请检查网络连接，或重新加载以获取最新页面。</p>
    <button type="button" onClick={() => window.location.reload()}>重新加载</button>
  </section>
}

// A tab kept open across a release may reference a retired chunk. Reload only on
// request so we never discard an in-progress form or loop on a failed connection.
export function lazyPage<P extends object>(load: () => Promise<{ default: ComponentType<P> }>) {
  return lazy<ComponentType<P>>(() => load().catch(() => ({ default: PageUnavailable })))
}
