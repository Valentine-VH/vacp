import { useEffect, useRef, useState } from 'react'
import { Button, Input, Menu, Modal, type InputRef, type MenuProps } from 'antd'
import {
  ApiOutlined, ApartmentOutlined, ArrowRightOutlined, BlockOutlined, CloudServerOutlined, DatabaseOutlined,
  CodeOutlined, FolderOpenOutlined, KeyOutlined, MenuFoldOutlined, MenuUnfoldOutlined, MessageOutlined,
  MobileOutlined, ProductOutlined, RobotOutlined, SafetyCertificateOutlined, SearchOutlined,
  SettingOutlined, TeamOutlined, ToolOutlined, UserOutlined,
} from '@ant-design/icons'
import { consoleDirectory, type ConsolePage } from '../../server/src/console-directory'
import { findPages, visiblePages } from './navigation'
import { mobilePage } from '@vacp/mobile-workbench/routes'
import { fixedMobileEntry, workbenchUrl } from './mobile/entry'
import { version } from '../../../package.json'

const icons = {
  chat: MessageOutlined, 'agent-teams': TeamOutlined,
  workspace: FolderOpenOutlined, skills: ToolOutlined, mcp: CloudServerOutlined, models: ApartmentOutlined,
  agent: RobotOutlined, 'va-harness': CodeOutlined, 'plugin-market': ApiOutlined, apps: MobileOutlined,
  'system-status': SettingOutlined, 'system-workspaces': BlockOutlined, 'system-teams': TeamOutlined,
  'system-users': UserOutlined, 'system-roles': KeyOutlined, 'system-menus': ProductOutlined,
  'system-file-cache': DatabaseOutlined, 'system-certificates': SafetyCertificateOutlined,
}

function groupPages(pages: ConsolePage[]) {
  const groups = new Map<string, ConsolePage[]>()
  for (const page of pages) {
    if (!groups.has(page.group)) groups.set(page.group, [])
    groups.get(page.group)!.push(page)
  }
  return Array.from(groups)
}

type Access = { isSuper: boolean; permissions?: string[] }

export function WebDirectory({isSuper, permissions}: Access) {
  const pages = visiblePages(consoleDirectory, isSuper, permissions).filter(page => !mobilePage(page.key))
  return <nav aria-label="控制台功能">
    <a className="mw-desktop-entry" href="/?view=desktop#chat">切换到桌面版<ArrowRightOutlined aria-hidden/></a>
    {groupPages(pages).map(([group, items]) => <section key={group} className="mw-settings-group">
      <h2>{group}</h2>
      <div className="console-mobile-links">{items.map(({key, label}) => {
        const Icon = icons[key]
        return <a key={key} href={'#'+key}><Icon aria-hidden="true"/>{label}</a>
      })}</div>
    </section>)}
  </nav>
}

function menuItems(pages: ConsolePage[], collapsed: boolean) {
  const items: MenuProps['items'] = []
  for (const [group, entries] of groupPages(pages)) {
    const children = entries.map(({key, label}) => {
      const Icon = icons[key]
      return {key, label, icon: <Icon/>, className: key === 'va-harness' ? 'console-vah-menu' : undefined}
    })
    if (group === '平台管理') {
      items.push({type: 'divider'}, {key: 'system', label: group, icon: <SettingOutlined/>, children})
    } else if (collapsed) {
      if (items.length) items.push({type: 'divider'})
      items.push(...children)
    } else {
      items.push({type: 'group', label: group, key: group, children})
    }
  }
  return items
}

type Props = Access & { active: string; collapsed: boolean; toggle: () => void; navigate: (key: string) => void }

export function ConsoleNavigation({ active, collapsed, toggle, navigate, isSuper, permissions }: Props) {
  const [searching, setSearching] = useState(false)
  const action = collapsed ? '展开菜单' : '收起菜单'
  const pages = visiblePages(consoleDirectory, isSuper, permissions)
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return
      if (event.target instanceof HTMLElement && (event.target.isContentEditable ||
        event.target.closest('input,textarea,select,[role="dialog"],[role="textbox"]'))) return
      event.preventDefault()
      setSearching(true)
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [])
  return <nav className="console-navigation" aria-label="工作空间导航">
    <div className="console-nav-header">
      {!collapsed && <span className="console-brand"><span className="vacp-whale" aria-hidden="true" />VACP</span>}
      <Button type="text" aria-label={action} title={action} aria-expanded={!collapsed}
        aria-controls="console-menu" icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />} onClick={toggle} />
    </div>
    <Button className="console-search-button" aria-label="查找功能" aria-keyshortcuts="Control+k Meta+k"
      aria-haspopup="dialog" title="查找功能 (Ctrl+K)" icon={<SearchOutlined/>} onClick={() => setSearching(true)}>
      {!collapsed && <span className="console-search-label">查找功能<kbd>Ctrl K</kbd></span>}
    </Button>
    <Menu id="console-menu" key={collapsed ? 'icons' : 'full'} mode={collapsed ? 'inline' : 'vertical'}
      {...(collapsed ? {inlineCollapsed: true} : {})} triggerSubMenuAction="click" selectedKeys={[active]}
      items={menuItems(pages, collapsed)} onClick={({ key }) => navigate(key)} />
    {new URLSearchParams(location.search).get('view') !== 'dsh-console' && <Button
      type="text" className="console-mobile-entry" title="打开移动工作台" aria-label="打开移动工作台"
      icon={<MobileOutlined/>} href={fixedMobileEntry(location) ? '#more' : workbenchUrl(active)}>
      {!collapsed && '移动工作台'}
    </Button>}
    {!collapsed && <small className="console-version" aria-label={'VACP 版本 '+version}>v{version}</small>}
    {searching && <PageFinder pages={pages} close={() => setSearching(false)} navigate={navigate}/>}
  </nav>
}

function PageFinder({ pages, close, navigate }: { pages: ConsolePage[]; close: () => void; navigate: Props['navigate'] }) {
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const input = useRef<InputRef>(null)
  const results = findPages(pages, query)
  const current = results[index] ?? results[0]
  function choose(page: ConsolePage) {
    close()
    navigate(page.key)
  }
  useEffect(() => {
    if (current) document.getElementById('finder-'+current.key)?.scrollIntoView({block:'nearest'})
  }, [current])
  return <Modal title="查找功能" open onCancel={close} footer={null} width={560}
    afterOpenChange={open => { if (open) input.current?.focus() }}>
    <Input ref={input} size="large" value={query} allowClear autoComplete="off"
      placeholder="输入功能或关键词，如「白名单」「验收」「配对」" prefix={<SearchOutlined/>}
      role="combobox" aria-label="搜索控制台功能" aria-expanded="true" aria-controls="console-results"
      aria-activedescendant={current && 'finder-'+current.key}
      onChange={e => { setQuery(e.target.value); setIndex(0) }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || !current) return
        if (e.key === 'Enter') { e.preventDefault(); choose(current) }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          setIndex((results.indexOf(current) + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length)
        }
      }}/>
    <div className="console-results" role="listbox" id="console-results" aria-label="匹配的功能">
      {results.map(page => {
        const Icon = icons[page.key]
        return <button key={page.key} type="button" id={'finder-'+page.key} role="option" aria-selected={current === page}
          tabIndex={-1} onClick={() => choose(page)}>
          <Icon/><span><strong>{page.label}</strong><small>{page.description}</small></span>
          <small>{page.group}</small><ArrowRightOutlined/>
        </button>
      })}
    </div>
    <div className="console-search-hint" role="status">{results.length
      ? results.length + ' 项　↑ ↓ 选择　Enter 打开　Esc 关闭'
      : '没有匹配的功能，试试更短的关键词。'}</div>
  </Modal>
}
