import { backendFetch, BackendPausedError } from './backendConnection'
import { Suspense, useEffect, useMemo, useState } from 'react'
import { lazyPage } from '@vacp/mobile-workbench/lazy-page'
import { Alert, Button, Card, Empty, Form, Input, Layout, Modal, Select, Space, Spin, Table, Tabs, Tag, Typography } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import { consoleDirectory, systemSections } from '../../server/src/console-directory'
import { ConsoleNavigation } from './ConsoleNavigation'
import { preferredSpace, rememberSpace } from './navigation'
import { TabNavigation } from '@vacp/mobile-workbench/navigation'
import { mobilePage, routeKey } from '@vacp/mobile-workbench/routes'
import { fixedMobileEntry, workbenchUrl } from './mobile/entry'
import { AppearanceSettings, PetCompanion, useMobileViewport } from '@vacp/mobile-ui'
import { Skills } from './Skills'
import { McpServices } from './McpServices'
import { ModelGateway } from './ModelGateway'
import { AgentPluginLogins } from './AgentPluginLogins'
import { TeamHostSettings } from './TeamHostSettings'
import { DshResourceDefaults } from './DshResourceDefaults'
import { PluginMarketplace } from './PluginMarketplace'
import { AndroidAppDownload, ConnectedApps } from './AndroidAppDownload'
import { AgentTeams } from './AgentTeams'
import { ProjectBoard, type PendingChat } from './ProjectBoard'
import { WorkspaceProjects } from './WorkspaceProjects'
import { SystemAdmin, platformRoleLabel, type PlatformRole } from './SystemAdmin'
import { CertificateLoginNotice, SystemCertificates } from './SystemCertificates'
import { openChatDrafts, forgetChatDrafts } from './mobile/chat-drafts'
import { WorkbenchContext, type Draft } from './mobile/transport'
import { webApi, webTransport } from './webTransport'

const ChatWorkbench = lazyPage(() => import('./ChatWorkbench'))

type User = { id: string; email: string; nickname?:string|null; platformRole: PlatformRole }
type Member = { email: string; role: string }
type Workspace = { id: string; name: string; role: string; permissions: string[] }
type Credentials = { email: string; password: string }
type OwnershipTransfer = { id: string; fromEmail: string | null; toEmail: string | null; transferredAt: string }
const roleLabels: Record<string, string> = {
  owner: '所有者', admin: '管理员', maintainer: '维护', member: '默认用户', viewer: '只读',
}
const roleLabel = (role: string) => roleLabels[role] ?? role
function sectionFromUrl(): string {
  const key = routeKey(window.location.hash)
  return consoleDirectory.find(section => section.key === key)?.key ?? 'workspace'
}
function bootstrapTokenFromUrl() {
  return new URLSearchParams(window.location.hash.slice(1)).get('setup')
}

const api=webApi

// This query flag controls layout only. Embedded and standalone consoles have separate preferences.
const embeddedConsole = new URLSearchParams(window.location.search).get('view') === 'dsh-console'
const pluginSession = embeddedConsole && new URLSearchParams(window.location.search).get('sso') === '1'
const navPreference = embeddedConsole ? 'vacp.navigation.dsh' : 'vacp.navigation.web'
function initialNavCollapsed() {
  try {
    const saved = localStorage.getItem(navPreference)
    if (saved === 'icons' || saved === 'full') return saved === 'icons'
  } catch { /* Storage can be unavailable in a private browser. */ }
  return embeddedConsole
}

export default function App() {
  const mobile = useMobileViewport()
  const [user, setUser] = useState<User>()
  const workbench=useMemo(()=>({transport:webTransport,compact:false,drafts:user?openChatDrafts(window.location.origin,user.id):new Map<string,Draft>()}),[user?.id])
  const [spaces, setSpaces] = useState<Workspace[]>([])
  const [selected, setSelected] = useState('')
  const [members, setMembers] = useState<Member[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [history, setHistory] = useState<OwnershipTransfer[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [section, setSection] = useState(sectionFromUrl)
  const [pendingChat,setPendingChat]=useState<PendingChat>()
  useEffect(()=>{if(section!=='chat')setPendingChat(undefined)},[section])
  useEffect(()=>{setPendingChat(undefined)},[selected])
  const [navCollapsed, setNavCollapsed] = useState(initialNavCollapsed)
  const [creating, setCreating] = useState(false)
  const [bootstrapToken, setBootstrapToken] = useState(bootstrapTokenFromUrl)
  const [authForm] = Form.useForm<Credentials>()
  const [createForm] = Form.useForm<{ name: string }>()
  const [memberForm] = Form.useForm<Member>()
  const [modal, context] = Modal.useModal()
  const workspace = spaces.find(item => item.id === selected)
  const isSuper = user?.platformRole === 'super_admin'
  const canCreateWorkspace = isSuper || user?.platformRole === 'admin'
  const systemPage = isSuper ? systemSections.find(item => item.key === section) : undefined
  const activeSection = section.startsWith('system-') && !systemPage ? 'workspace' : section
  const page = consoleDirectory.find(item => item.key === activeSection)
  const showNavigation = Boolean(user)
  const can = (permission: string) => workspace?.permissions.includes(permission) ?? false
  const roles = can('admins:manage') ? ['member', 'maintainer', 'viewer', 'admin'] : ['member', 'maintainer', 'viewer']

  function toggleNavigation() {
    setNavCollapsed(!navCollapsed)
    try { localStorage.setItem(navPreference, navCollapsed ? 'full' : 'icons') } catch { /* Keep the change for this page. */ }
  }

  function navigate(key: string) {
    setSection(key)
    window.location.hash = key
  }

  function logout() {
    return run(async () => {
      await api('auth/logout', 'POST')
      if(user) forgetChatDrafts(window.location.origin,user.id)
      setUser(undefined)
      setSpaces([])
      await selectSpace()
    })
  }

  async function run(action: () => Promise<void>, success?: string, keepDialogOnError = false) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action()
      if (success) setNotice(success)
    } catch (cause) {
      if (!(cause instanceof BackendPausedError)) setError(cause instanceof Error ? cause.message : '请求失败')
      if (keepDialogOnError) throw cause
    } finally {
      setBusy(false)
    }
  }

  async function selectSpace(next?: Workspace) {
    setMembers([])
    setSelected(next?.id ?? '')
    if (next?.permissions.includes('members:read')) {
      setMembers(await api<Member[]>('workspaces/' + next.id + '/members'))
    }
  }

  async function refreshSpaces(preferred?: string, account = user) {
    const result = await api<Workspace[]>('workspaces')
    setSpaces(result)
    await selectSpace(account && preferredSpace(result, window.location.origin, account.id, preferred))
  }

  useEffect(() => {
    const updateLocation = () => {
      setSection(sectionFromUrl())
      setBootstrapToken(bootstrapTokenFromUrl())
    }
    window.addEventListener('hashchange', updateLocation)
    return () => window.removeEventListener('hashchange', updateLocation)
  }, [])

  useEffect(() => {
    if (user && selected) rememberSpace(window.location.origin, user.id, selected)
  }, [user?.id, selected])

  useEffect(() => {
    window.scrollTo(0, 0)
    setNotice('')
    setError('')
  }, [activeSection])
  useEffect(() => {
    let needsRestore=true
    let restoring=false
    const restore=()=>{
      if(!needsRestore || restoring)return
      restoring=true
      void run(async () => {
        const session=await backendFetch('/api/v1/auth/me',{method:'GET',cache:'no-store'})
        if(session.status===401){needsRestore=false;return}
        if(!session.ok)throw Error('无法恢复会话')
        const account: User = await session.json()
        setUser(account)
        await refreshSpaces(undefined, account)
        needsRestore=false
      }).finally(()=>{restoring=false})
    }
    restore()
    window.addEventListener('vacp-reconnected',restore)
    return ()=>window.removeEventListener('vacp-reconnected',restore)
  }, [])

  function authenticate(values: Credentials, register = false) {
    if (register && Array.from(values.password).length < 8) {
      authForm.setFields([{ name: 'password', errors: ['新账户密码至少 8 个字符'] }])
      return
    }
    return run(async () => {
      if (register) {
        await api('auth/register', 'POST', bootstrapToken === null ? values : { ...values, bootstrapToken })
        if (bootstrapToken !== null) {
          window.history.replaceState(null, '', window.location.pathname + window.location.search)
          setBootstrapToken(null)
        }
      }
      const account = await api<User>('auth/login', 'POST', values)
      setUser(account)
      authForm.resetFields()
      await refreshSpaces(undefined, account)
    })
  }

  function transferOwnership(member: Member) {
    const path = 'workspaces/' + selected + '/ownership-transfer'
    modal.confirm({
      title: '转移工作空间所有权',
      content: `交接后，${member.email} 将成为所有者，你将成为管理员。`,
      okText: '确认转移',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: () => run(async () => {
        await api(path, 'POST', { email: member.email })
        await refreshSpaces(selected)
      }, '所有权已转移', true),
    })
  }

  function showOwnershipHistory() {
    return run(async () => {
      const records = await api<OwnershipTransfer[]>('workspaces/' + selected + '/ownership-transfers')
      setHistory(records)
      setHistoryOpen(true)
    })
  }

  return <WorkbenchContext.Provider value={workbench}>
  <Layout className={showNavigation ? 'console-shell console-shell--workspace' : 'console-shell'} data-section={user && activeSection}
    data-nav-collapsed={showNavigation && navCollapsed || undefined}>
    {context}
    <Modal title="最近 50 条所有权交接记录" open={historyOpen} footer={null}
      onCancel={() => { setHistoryOpen(false); setHistory([]) }}>
      <Table<OwnershipTransfer> rowKey="id" dataSource={history} size="small"
        pagination={{ pageSize: 10 }} locale={{ emptyText: '暂无交接记录' }}
        columns={[
          { title: '原所有者', dataIndex: 'fromEmail', render: (value: string | null) => value ?? '账户已删除' },
          { title: '新所有者', dataIndex: 'toEmail', render: (value: string | null) => value ?? '账户已删除' },
          { title: '交接时间', dataIndex: 'transferredAt', render: (value: string) => new Date(value).toLocaleString('zh-CN') },
        ]} />
    </Modal>
    {showNavigation && <a className="console-skip-link" href="#console-main" onClick={event=>{
      event.preventDefault()
      document.getElementById('console-main')?.focus()
    }}>跳到主要内容</a>}
    <Layout.Header className="console-header">
      {!showNavigation && <span className="console-brand"><span className="vacp-whale" aria-hidden="true" />VACP</span>}
      {!showNavigation && !embeddedConsole && (mobile || fixedMobileEntry(window.location)) &&
        <Button type="link" href={fixedMobileEntry(window.location) ? '#chat' : workbenchUrl('chat')}>返回移动工作台</Button>}
      {mobile && !showNavigation && <details className="login-appearance"><summary>外观与角色</summary><AppearanceSettings /></details>}
      {showNavigation && <span className="console-brand console-mobile-brand"><span className="vacp-whale" aria-hidden="true" />VACP</span>}
      {user && <Space wrap className="console-workspace-controls">
        <Select aria-label="当前工作空间" placeholder="选择工作空间" value={selected || undefined}
          disabled={busy || !spaces.length} className="console-workspace-select"
          options={spaces.map(item => ({ value: item.id, label: item.name + ' · ' + roleLabel(item.role) }))}
          onChange={id => void run(() => selectSpace(spaces.find(item => item.id === id)))} />
        {canCreateWorkspace && <Button icon={<PlusOutlined/>} className="console-desktop-action" disabled={busy} onClick={() => { setError(''); setCreating(true) }}>新建工作空间</Button>}
      </Space>}
      {user && <Space className="console-desktop-action console-account">
        <span className="console-account-name" title={user.email}>{user.nickname?.trim() || user.email}</span>
        {user.platformRole !== 'user' && <Tag color={isSuper ? 'purple' : 'blue'}>{platformRoleLabel(user.platformRole)}</Tag>}
        <Button disabled={busy} onClick={() => void logout()}>退出</Button>
      </Space>}
    </Layout.Header>
    {showNavigation && !mobile && <ConsoleNavigation active={activeSection} isSuper={isSuper} permissions={workspace?.permissions}
      collapsed={navCollapsed} toggle={toggleNavigation} navigate={navigate}/>}
    {showNavigation && mobile && <TabNavigation className="console-mobile-nav"
      page={mobilePage(activeSection) ?? 'more'} onSelect={navigate}/>}
    <Modal title="新建工作空间" open={creating} footer={null} destroyOnHidden
      onCancel={() => { if (!busy) setCreating(false) }}>
      {error && <Alert type="error" title={error} showIcon />}
      <Form name="workspace-create" form={createForm} preserve={false} layout="vertical" disabled={busy}
        onFinish={({ name }) => void run(async () => {
          const created = await api<Workspace>('workspaces', 'POST', { name })
          setCreating(false)
          await refreshSpaces(created.id)
        }, '工作空间已创建')}>
        <Form.Item name="name" label="新工作空间名称" rules={[{ required: true, whitespace: true }]}>
          <Input maxLength={80} />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={busy}>创建工作空间</Button>
      </Form>
    </Modal>
    <Layout.Content className="console-content" id="console-main" tabIndex={-1}>
      <Space orientation="vertical" size="large" className="console-page-stack">
        {error && <Alert type="error" title={error} showIcon />}
        {notice && <Alert type="success" title={notice} showIcon />}
        {!user && pluginSession ? <div role="status">{busy ? '正在连接 VACP-Console…' :
          '控制台会话已结束。点击上方「重新加载」使用插件账号重新进入。'}</div>
        : !user ? <Card title={bootstrapToken === null ? '登录控制台' : '创建首个超管'} className="console-login">
          <Form form={authForm} layout="vertical" disabled={busy} onFinish={values => void authenticate(values, bootstrapToken !== null)}>
            <Form.Item name="email" label="邮箱" rules={[{ required: true, type: 'email' }]}>
              <Input type="email" autoComplete="username" />
            </Form.Item>
            <Form.Item name="password" label="密码" rules={[{ required: true }]}>
              <Input.Password autoComplete={bootstrapToken === null ? 'current-password' : 'new-password'} />
            </Form.Item>
            <Space className="console-login-actions">
              <Button type="primary" htmlType="submit">{bootstrapToken === null ? '登录' : '创建超管'}</Button>
              {bootstrapToken === null && <Button onClick={() => void authForm.validateFields().then(values => authenticate(values, true), () => undefined)}>创建账户</Button>}
            </Space>
          </Form>
          <Typography.Paragraph style={{ marginTop: 12, marginBottom: 0 }}>新账户密码至少 8 个字符。</Typography.Paragraph>
        </Card> : <>
          {isSuper && <CertificateLoginNotice key={user.id} api={api} managing={activeSection==='system-certificates'}/>}
          {page && (workspace || systemPage || activeSection === 'apps') && !['chat','agent-teams'].includes(activeSection) &&
            <section className="console-page-intro" aria-labelledby="console-page-title">
              {mobile && <PetCompanion />}
              <h1 id="console-page-title">{page.label}</h1>
              <p>{page.description}</p>
            </section>}
          {!workspace && !systemPage && !busy && !['chat','apps'].includes(activeSection) && <Card><Empty description="你还没有工作空间">
            <Space>
              {canCreateWorkspace && <Button type="primary" onClick={() => { setError(''); setCreating(true) }}>创建第一个工作空间</Button>}
              <Button href="#chat">打开 Chat</Button>
            </Space>
          </Empty></Card>}
          {workspace && activeSection === 'workspace' && <Tabs key={workspace.id} className="console-section-tabs" items={[
            ...(can('members:read') ? [{ key: 'members', label: '成员与权限', children: <Card>
              {can('members:manage') && <Form form={memberForm} clearOnDestroy className="console-member-form" layout="vertical" disabled={busy} initialValues={{ role: 'member' }}
                onFinish={values => void run(async () => {
                  await api('workspaces/' + selected + '/members', 'PUT', values)
                  memberForm.resetFields()
                  await refreshSpaces(selected)
                }, '成员角色已保存')}>
                <Form.Item name="email" label="已注册用户邮箱" rules={[{ required: true, type: 'email' }]}><Input type="email" placeholder="输入成员的注册邮箱" /></Form.Item>
                <Form.Item name="role" label="角色" rules={[{ required: true }]}><Select options={roles.map(value => ({ value, label: roleLabel(value) }))} /></Form.Item>
                <Button type="primary" htmlType="submit">添加或更新成员</Button>
              </Form>}
              <Table<Member> rowKey="email" className="console-members" dataSource={members} loading={busy} size="middle" pagination={{hideOnSinglePage:true}}
                columns={[
                  { title: '邮箱', dataIndex: 'email' },
                  { title: '角色', dataIndex: 'role', render: (value: string) => <Tag>{roleLabel(value)}</Tag> },
                  { title: '操作', hidden: !can('members:manage'), render: (_, member) => can('members:manage') && member.role !== 'owner' &&
                    (member.role !== 'admin' || can('admins:manage')) && <Space wrap>
                    <Select aria-label={`更改 ${member.email} 的角色`} value={member.role} disabled={busy}
                      options={roles.map(value => ({ value, label: roleLabel(value) }))}
                      onChange={role => void run(async () => {
                        await api('workspaces/' + selected + '/members', 'PUT', { email: member.email, role })
                        await refreshSpaces(selected)
                      }, '成员角色已更新')} />
                    <Button danger type="link" disabled={busy} onClick={() => modal.confirm({
                      title: '移除成员',
                      content: member.email + ' 将失去对此工作空间的访问权限。',
                      okText: '移除',
                      cancelText: '取消',
                      okButtonProps: { danger: true },
                      onOk: () => run(async () => {
                        await api('workspaces/' + selected + '/members', 'DELETE', { email: member.email })
                        await refreshSpaces(selected)
                      }, '成员已移除', true),
                    })}>移除</Button>
                    {can('ownership:transfer') && <Button type="link" disabled={busy}
                      onClick={() => transferOwnership(member)}>转移所有权</Button>}
                    </Space> },
                ]} />
            </Card> }] : []),
            ...(isSuper ? [{ key: 'projects', label: '空间项目',
              children: <WorkspaceProjects workspaceId={workspace.id} api={api}/> }] : []),
            { key: 'details', label: '基本信息', children: <Card title={workspace.name} extra={<Tag>{roleLabel(workspace.role)}</Tag>}>
              {can('workspace:rename') && <Form key={workspace.id + workspace.name} layout="vertical" disabled={busy}
                initialValues={{ name: workspace.name }} onFinish={({ name }) => void run(async () => {
                  await api('workspaces/' + selected, 'PATCH', { name })
                  await refreshSpaces(selected)
                }, '工作空间名称已保存')}>
                <Form.Item label="工作空间名称" name="name" rules={[{ required: true, whitespace: true }]}><Input maxLength={80} /></Form.Item>
                <Button htmlType="submit">保存名称</Button>
              </Form>}
              {can('ownership:history') && <Button type="link" disabled={busy} onClick={() => void showOwnershipHistory()}>查看交接记录</Button>}
            </Card> },
          ]}/>}
          {workspace && activeSection === 'skills' && <Skills key={workspace.id} id={workspace.id} writable={can('tools:manage')} api={api} />}
          {workspace && activeSection === 'agent' && <Tabs key={workspace.id} className="console-section-tabs" items={[
            { key: 'devices', label: '登录设备', children: <Card>
              <AgentPluginLogins workspaceId={workspace.id} userId={user.id} api={api} canManageTags={can('members:manage')} />
            </Card> },
            ...(workspace.role!=='viewer' ? [{ key: 'team', label: 'Team 执行',
              children: <TeamHostSettings workspaceId={workspace.id} workspaceName={workspace.name} api={api}/> }] : []),
            ...(can('tools:manage') ? [{ key: 'defaults', label: 'DSH 默认资源',
              children: <DshResourceDefaults workspaceId={workspace.id} api={api}/> }] : []),
          ]}/>}
          {activeSection === 'chat' && <Suspense fallback={<Card><Spin aria-label="加载 Chat" /></Card>}>
            <ChatWorkbench workspace={workspace} user={user} api={api}
              initialDevice={pendingChat?.deviceId} initialDeviceView={pendingChat?'space':undefined} initialSession={pendingChat}/>
          </Suspense>}
          {workspace && activeSection==='projects' &&
            <ProjectBoard key={workspace.id} workspaceId={workspace.id} api={api} writable={workspace.role!=='viewer'}
              onChat={chat=>{setPendingChat(chat);navigate('chat')}}/>}
          {workspace && activeSection === 'plugin-market' && <PluginMarketplace key={workspace.id} workspaceId={workspace.id} writable={can('members:manage')} api={api} />}
          {activeSection === 'apps' && <ConnectedApps api={api}/>}
          {workspace && activeSection === 'apps' && <AndroidAppDownload key={workspace.id} workspaceId={workspace.id} api={api} />}
          {workspace && activeSection === 'agent-teams' &&
            <AgentTeams key={workspace.id} workspaceId={workspace.id}
              userId={user.id} userName={user.nickname??user.email} writable={workspace.role!=='viewer'} canManage={can('members:manage')} canMaintain={can('team:manage')} api={api} />}
          {workspace && activeSection === 'mcp' && <McpServices key={workspace.id} workspaceId={workspace.id}
            writable={can('tools:manage')} manageAccess={can('members:manage') || user.platformRole==='super_admin'} api={api} />}
          {workspace && activeSection === 'models' && (can('members:manage')
            ? <ModelGateway key={workspace.id} workspaceId={workspace.id} api={api} />
            : <Alert type="warning" title="需要工作空间管理员权限" showIcon />)}
          {systemPage?.key==='system-certificates' && <SystemCertificates api={api}/>}
          {systemPage && systemPage.key!=='system-certificates' && <SystemAdmin key={systemPage.key} section={systemPage.key} api={api} userId={user.id} permissions={workspace?.permissions}
            onSelfChanged={async () => setUser(await api<User>('auth/me'))} />}
        </>}
      </Space>
    </Layout.Content>
  </Layout>
  </WorkbenchContext.Provider>
}
