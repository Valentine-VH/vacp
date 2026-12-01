import { useState } from 'react'

const configured = import.meta.env.VITE_VACP_LOCAL_WORKBENCH

export function localWorkbenchUrl() {
  if (!import.meta.env.DEV || !configured ||
      !['localhost', '127.0.0.1'].includes(window.location.hostname)) return undefined
  try {
    const url = new URL(configured)
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) &&
        !url.username && !url.password) return url.href
  } catch {}
}

export function LocalWorkbenchPreview({ url }: { url: string }) {
  const [entered, setEntered] = useState(() => new URLSearchParams(window.location.search).get('view') === 'workbench')
  return <main className="preview-shell" data-entered={entered}>
    <header>
      <span className="brand"><span className="vacp-whale" aria-hidden="true"/> VACP</span>
      <h1>移动工作台预览</h1>
    </header>
    <section className="connections">
      <div className="preview-environment">
        <div><strong>本地测试环境</strong><p className="muted">Chat、Team、Agent · 示例数据</p></div>
        <button type="button" className={entered ? 'secondary' : ''} onClick={() => setEntered(value => !value)}>
          {entered ? '返回连接页' : '进入工作台'}
        </button>
      </div>
    </section>
    {entered && <iframe className="preview-workbench" title="VACP 手机工作台" src={url} />}
  </main>
}
