import { Activity, useState, type ReactNode } from 'react'
import { AppstoreOutlined, DownOutlined, FolderOutlined, MessageOutlined, RobotOutlined, TeamOutlined } from '@ant-design/icons'
import { mobilePages, type MobilePage } from './routes'

const icons = {
  chat: MessageOutlined, 'agent-teams': TeamOutlined, projects: FolderOutlined,
  agent: RobotOutlined, more: AppstoreOutlined,
}
export const tabs = mobilePages.map(page => ({ ...page, Icon: icons[page.id] }))

export function WorkbenchBar({spaces, selected, loading, onSelect}: {
  spaces: readonly { id: string; name: string }[]
  selected: string
  loading: boolean
  onSelect: (id: string) => void
}) {
  return <header className="mw-bar">
    <span className="mw-brand"><span className="vacp-whale" aria-hidden="true"/>VACP</span>
    <label className="mw-space">
      <FolderOutlined aria-hidden/>
      <select aria-label="VACP 工作空间" value={selected} disabled={loading || !spaces.length}
        onChange={event => onSelect(event.target.value)}>
        {spaces.length ? spaces.map(item => <option key={item.id} value={item.id}>{item.name}</option>) :
          <option value="">{loading ? '正在加载…' : '无工作空间'}</option>}
      </select>
      {!!spaces.length && <DownOutlined aria-hidden/>}
    </label>
  </header>
}

export function TabNavigation({page, onSelect, badges, className = 'mw-nav'}: {
  badges?: Partial<Record<MobilePage,{count:number;description:string}>>
  page: MobilePage
  onSelect: (id: MobilePage) => void
  className?: string
}) {
  return <nav className={className} aria-label="应用导航">
    {tabs.map(({id,label,Icon}) => <button key={id} type="button"
      aria-current={page === id ? 'page' : undefined} onClick={() => onSelect(id)}
      title={badges?.[id]?.description} aria-description={badges?.[id]?.description}>
      <span className="mw-tab-icon" aria-hidden="true"><Icon/>
        {!!badges?.[id]?.count && <span className="mw-tab-badge">{badges[id].count>99?'99+':badges[id].count}</span>}
      </span>{label}
    </button>)}
  </nav>
}

// Delay the first mount. Activity preserves visited screens and pauses hidden effects.
export function CachedTab({active, children}: {active: boolean; children: ReactNode}) {
  const [visited, setVisited] = useState(active)
  if (active && !visited) setVisited(true)
  if (!active && !visited) return null
  return <Activity mode={active ? 'visible' : 'hidden'}>
    <main className="mw-page" data-active={active}>{children}</main>
  </Activity>
}
