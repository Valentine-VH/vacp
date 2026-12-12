import { backendFetch } from './backendConnection'
import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Alert, Button, Card, Drawer, Empty, Form, Input, Layout, Menu, Modal, Select, Space, Spin, Table, Tag, Typography } from 'antd'
import { ApiOutlined, AppstoreOutlined, ClusterOutlined, FolderOpenOutlined, MessageOutlined,
  MobileOutlined, RobotOutlined, SettingOutlined, TeamOutlined, ToolOutlined } from '@ant-design/icons'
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
import { SystemAdmin, platformRoleLabel, systemSections, type PlatformRole } from './SystemAdmin'
import { CertificateLoginNotice, SystemCertificates } from './SystemCertificates'
import { openChatDrafts, forgetChatDrafts } from './mobile/chat-drafts'
import { WorkbenchContext, webApi, webTransport, type Draft } from './mobile/transport'
import { version } from '../../../package.json'

const ChatWorkbench = lazy(() => import('./ChatWorkbench'))

type User = { id: string; email: string; nickname?:string|null; platformRole: PlatformRole }
type Member = { email: string; role: string }
type Workspace = { id: string; name: string; role: string; permissions: string[] }
type Credentials = { email: string; password: string }
type OwnershipTransfer = { id: string; fromEmail: string | null; toEmail: string | null; transferredAt: string }
const roleLabels: Record<string, string> = {
  owner: '所有者', admin: '管理员', maintainer: '维护', member: '默认用户', viewer: '只读',
}
const roleLabel = (role: string) => roleLabels[role] ?? role
const sections = [
  { key: 'workspace', label: '工作空间', icon:<FolderOpenOutlined /> },
  { key: 'chat', label: 'Chat', icon:<MessageOutlined /> },
  { key: 'agent-teams', label: 'Team', icon:<TeamOutlined /> },
  { key: 'projects', label: '项目', icon:<AppstoreOutlined /> },
  { key: 'agent', label: 'Agent', icon:<RobotOutlined /> },
  { key: 'plugin-market', label: '插件', icon:<ApiOutlined /> },
  { key: 'apps', label: 'App', icon:<MobileOutlined /> },
  { key: 'tools', label: '工具', icon:<ToolOutlined />, children: [
    { key: 'mcp', label: 'MCP' },
    { key: 'skills', label: 'Skill' },
  ] },
  { key: 'models', label: '模型', icon:<ClusterOutlined /> },
]
const pages = sections.flatMap(item => item.children ?? [item])
const mobilePages = [
  { key: 'chat', label: 'Chat', icon: MessageOutlined },
  { key: 'agent-teams', label: 'Team', icon: TeamOutlined },
  { key: 'projects', label: '项目', icon: AppstoreOutlined },
  { key: 'agent', label: 'Agent', icon: RobotOutlined },
]
const sectionDescriptions: Record<string,string> = {
  workspace: '管理空间设置、成员和角色权限。',
  chat: '按授权范围新建或继续 DSH 会话。',
  agent: '查看已登录的 Agent 客户端和设备。',
  'plugin-market': '查看 DeepSeek Harness 和 OpenCode 的插件版本、安装包和安装指南。',
  apps: '查看已连接的移动设备，下载 Android 工作台。',
  'agent-teams': '在当前工作空间组织成员与 Agent，开展群聊和私聊。',
  projects: '处理会话请求，跟踪任务进展并验收交付。',
  skills: '发现技能、审核版本，并管理当前空间可用的技能。',
  mcp: '管理工作空间的 MCP 地址、认证与启用状态。',
  models: '统一配置上游模型、网关 Key 与请求频率。',
}
function sectionFromUrl() {
  const key = window.location.hash.slice(1)
  return [...pages,...systemSections].find(section => section.key === key)?.key ?? 'workspace'
}

function bootstrapTokenFromUrl() {
  return new URLSearchParams(window.location.hash.slice(1)).get('setup')
}

const api=webApi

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
  const [openMenus, setOpenMenus] = useState<string[]>([])
  const [moreOpen, setMoreOpen] = useState(false)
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
  const parentMenu = systemPage ? 'system' : sections.find(item => item.children?.some(child => child.key === activeSection))?.key
  const showNavigation = Boolean(user && (workspace || isSuper))
  const can = (permission: string) => workspace?.permissions.includes(permission) ?? false
  const menuItems = [...sections.filter(item => item.key !== 'models' || can('members:manage')),
    ...(isSuper ? [{key:'system',label:'系统',icon:<SettingOutlined />,children:[...systemSections]}] : [])]
  const roles = can('admins:manage') ? ['member', 'maintainer', 'viewer', 'admin'] : ['member', 'maintainer', 'viewer']

  function navigate(key: string) {
    setSection(key)
    setMoreOpen(false)
    setNotice('')
    setError('')
    window.location.hash = key
    if (window.matchMedia('(max-width: 760px)').matches) window.scrollTo(0, 0)
  }

  function logout() {
    return run(async () => {
      await api('auth/logout', 'POST')
      if(user) forgetChatDrafts(window.location.origin,user.id)
      setMoreOpen(false)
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
      setError(cause instanceof Error ? cause.message : '请求失败')
      if (keepDialogOnError) throw cause
    } finally {
      setBusy(false)
    }
  }

  async function selectSpace(next?: Workspace) {
    setMembers([])
    setSelected(next?.id ?? '')
    memberForm.resetFields()
    if (next?.permissions.includes('members:read')) {
      setMembers(await api<Member[]>('workspaces/' + next.id + '/members'))
    }
  }

  async function refreshSpaces(preferred?: string) {
    const result = await api<Workspace[]>('workspaces')
    setSpaces(result)
    await selectSpace(result.find(item => item.id === preferred) ?? result[0])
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
    if (parentMenu) setOpenMenus(keys => keys.includes(parentMenu) ? keys : [...keys,parentMenu])
  }, [activeSection,parentMenu])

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
        setUser(await session.json())
        await refreshSpaces()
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
      setUser(await api<User>('auth/login', 'POST', values))
      authForm.resetFields()
      await refreshSpaces()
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

  return <Layout className={showNavigation ? 'console-shell console-shell--workspace' : 'console-shell'} data-section={user && activeSection}>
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
      {mobile && !showNavigation && <details className="login-appearance"><summary>外观与角色</summary><AppearanceSettings /></details>}
      {showNavigation && <span className="console-brand console-mobile-brand"><span className="vacp-whale" aria-hidden="true" />VACP</span>}
      {user && <Space wrap className="console-workspace-controls">
        <Select aria-label="当前工作空间" placeholder="选择工作空间" value={selected || undefined}
          disabled={busy || !spaces.length} className="console-workspace-select"
          options={spaces.map(item => ({ value: item.id, label: item.name + ' · ' + roleLabel(item.role) }))}
          onChange={id => void run(() => selectSpace(spaces.find(item => item.id === id)))} />
        {canCreateWorkspace && <Button className={showNavigation ? 'console-desktop-action' : undefined} disabled={busy} onClick={() => { setError(''); setCreating(true) }}>新建工作空间</Button>}
      </Space>}
      {user && <Space wrap className={showNavigation ? 'console-desktop-action' : undefined}>
        <span className="console-account-name" title={user.email}>{user.nickname?.trim() || user.email}</span>
        {user.platformRole !== 'user' && <Tag color={isSuper ? 'purple' : 'blue'}>{platformRoleLabel(user.platformRole)}</Tag>}
        <Button disabled={busy} onClick={() => void logout()}>退出</Button>
      </Space>}
    </Layout.Header>
    {showNavigation && <nav className="console-navigation" aria-label="工作空间导航">
      <span className="console-brand"><span className="vacp-whale" aria-hidden="true" />VACP</span>
      <Menu mode="inline" inlineIndent={16} selectedKeys={[activeSection]} openKeys={openMenus} onOpenChange={setOpenMenus}
        items={menuItems} onClick={({ key }) => navigate(key)} />
      <small className="console-version" aria-label={`VACP 版本 ${version}`}>v{version}</small>
    </nav>}
    {showNavigation && <nav className="console-mobile-nav" aria-label="手机导航">
      {mobilePages.map(({key,label,icon:Icon}) => <button key={key} type="button"
        aria-current={activeSection===key ? 'page' : undefined} onClick={() => navigate(key)}>
        <Icon aria-hidden="true" /><span>{label}</span>
      </button>)}
      <button type="button" aria-haspopup="dialog" aria-expanded={moreOpen}
        data-active={!mobilePages.some(item => item.key===activeSection) || undefined} onClick={() => setMoreOpen(true)}>
        <AppstoreOutlined aria-hidden="true" /><span>更多</span>
      </button>
    </nav>}
    {showNavigation && user && <Drawer title="更多" placement="bottom" size="min(70dvh, 560px)" open={moreOpen}
      onClose={() => setMoreOpen(false)} className="console-mobile-menu">
      <Typography.Text className="console-mobile-email">{user.email}</Typography.Text>
      <AppearanceSettings />
      <Menu mode="inline" inlineIndent={14} selectedKeys={[activeSection]} openKeys={openMenus} onOpenChange={setOpenMenus}
        items={menuItems.filter(item => !mobilePages.some(page => page.key===item.key))} onClick={({key}) => navigate(key)} />
      <Space wrap className="console-mobile-menu-actions">
        {canCreateWorkspace && <Button disabled={busy} onClick={() => { setMoreOpen(false); setError(''); setCreating(true) }}>新建工作空间</Button>}
        <Button disabled={busy} onClick={() => { setMoreOpen(false); void logout() }}>退出</Button>
        <Typography.Text type="secondary">v{version}</Typography.Text>
      </Space>
    </Drawer>}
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
        {!user ? <Card title={bootstrapToken === null ? '登录控制台' : '创建首个超管'} className="console-login">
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
          {systemPage && <section className="console-page-intro" aria-labelledby="console-page-title">
            <div className="console-page-context">系统 <span>超管</span></div>
            <h1 id="console-page-title">{systemPage.label}</h1>
          </section>}
          {workspace && !systemPage && !['chat','agent-teams'].includes(activeSection) && <section className="console-page-intro" aria-labelledby="console-page-title">
            {mobile && <PetCompanion />}
            <div className="console-page-context">{workspace.name} <span>{roleLabel(workspace.role)}</span></div>
            <h1 id="console-page-title">{pages.find(item => item.key === activeSection)?.label}</h1>
            <p>{sectionDescriptions[activeSection]}</p>
          </section>}
          {!workspace && !systemPage && !busy && !['chat','apps'].includes(activeSection) && <Card><Empty description="你还没有工作空间">
            <Space>
              {canCreateWorkspace && <Button type="primary" onClick={() => { setError(''); setCreating(true) }}>创建第一个工作空间</Button>}
              <Button href="#chat">打开 Chat</Button>
            </Space>
          </Empty></Card>}
          {workspace && activeSection === 'workspace' && isSuper && <WorkspaceProjects key={workspace.id} workspaceId={workspace.id} api={api}/>}
          {workspace && activeSection === 'workspace' && <Card title={workspace.name} extra={<Space wrap>
            <Tag>{roleLabel(workspace.role)}</Tag>
            {can('ownership:history') && <Button disabled={busy} onClick={() => void showOwnershipHistory()}>交接记录</Button>}
          </Space>}>
            {can('workspace:rename') && <Form key={workspace.id + workspace.name} layout="vertical" disabled={busy}
              initialValues={{ name: workspace.name }} onFinish={({ name }) => void run(async () => {
                await api('workspaces/' + selected, 'PATCH', { name })
                await refreshSpaces(selected)
              }, '工作空间名称已保存')}>
              <Form.Item label="工作空间名称" name="name" rules={[{ required: true, whitespace: true }]}><Input maxLength={80} /></Form.Item>
              <Button htmlType="submit">保存名称</Button>
            </Form>}
            {can('members:read') && <>
              <Typography.Title level={4}>成员</Typography.Title>
              <Table<Member> rowKey="email" dataSource={members} loading={busy}
                columns={[
                  { title: '邮箱', dataIndex: 'email' },
                  { title: '角色', dataIndex: 'role', render: (value: string) => <Tag>{roleLabel(value)}</Tag> },
                  { title: '操作', render: (_, member) => can('members:manage') && member.role !== 'owner' &&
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
              {can('members:manage') && <Form form={memberForm} layout="vertical" disabled={busy} initialValues={{ role: 'member' }}
                onFinish={values => void run(async () => {
                  await api('workspaces/' + selected + '/members', 'PUT', values)
                  await refreshSpaces(selected)
                }, '成员角色已保存')}>
                <Form.Item name="email" label="已注册用户邮箱" rules={[{ required: true, type: 'email' }]}><Input type="email" /></Form.Item>
                <Form.Item name="role" label="角色" rules={[{ required: true }]}><Select options={roles.map(value => ({ value, label: roleLabel(value) }))} /></Form.Item>
                <Button type="primary" htmlType="submit">添加或更新角色</Button>
              </Form>}
            </>}
          </Card>}
          {workspace && activeSection === 'skills' && <Skills key={workspace.id} id={workspace.id} writable={can('tools:manage')} api={api} />}
          {workspace && activeSection === 'agent' && <>
            <Card title="已登录设备" extra={<Button href="#authorize">客户端授权</Button>}>
              <AgentPluginLogins key={workspace.id} workspaceId={workspace.id} userId={user.id} api={api} canManageTags={can('members:manage')} />
            </Card>
            {workspace.role!=='viewer' && <TeamHostSettings key={'team-'+workspace.id} workspaceId={workspace.id} workspaceName={workspace.name} api={api}/>}
            {can('tools:manage') && <DshResourceDefaults key={workspace.id} workspaceId={workspace.id} api={api}/>}
          </>}
          {activeSection === 'chat' && <Suspense fallback={<Card><Spin aria-label="加载 Chat" /></Card>}>
            <WorkbenchContext.Provider value={workbench}><ChatWorkbench workspace={workspace} user={user} api={api}
              initialDevice={pendingChat?.deviceId} initialDeviceView={pendingChat?'space':undefined} initialSession={pendingChat}/></WorkbenchContext.Provider>
          </Suspense>}
          {workspace && activeSection==='projects' && <WorkbenchContext.Provider value={workbench}>
            <ProjectBoard key={workspace.id} workspaceId={workspace.id} api={api} writable={workspace.role!=='viewer'}
              onChat={chat=>{setPendingChat(chat);navigate('chat')}}/>
          </WorkbenchContext.Provider>}
          {workspace && activeSection === 'plugin-market' && <PluginMarketplace key={workspace.id} workspaceId={workspace.id} writable={can('members:manage')} api={api} />}
          {activeSection === 'apps' && <ConnectedApps api={api}/>}
          {workspace && activeSection === 'apps' && <AndroidAppDownload key={workspace.id} workspaceId={workspace.id} api={api} />}
          {workspace && activeSection === 'agent-teams' && <WorkbenchContext.Provider value={workbench}>
            <AgentTeams key={workspace.id} workspaceId={workspace.id}
              userId={user.id} userName={user.nickname??user.email} writable={workspace.role!=='viewer'} canManage={can('members:manage')} canMaintain={can('team:manage')} api={api} />
          </WorkbenchContext.Provider>}
          {workspace && activeSection === 'mcp' && <McpServices key={workspace.id} workspaceId={workspace.id}
            writable={can('tools:manage')} manageAccess={can('members:manage') || user.platformRole==='super_admin'} api={api} />}
          {workspace && activeSection === 'models' && (can('members:manage')
            ? <ModelGateway key={workspace.id} workspaceId={workspace.id} api={api} />
            : <Alert type="warning" title="需要工作空间管理员权限" showIcon />)}
          {systemPage?.key==='system-certificates' && <SystemCertificates api={api}/>}
          {systemPage && systemPage.key!=='system-certificates' && <SystemAdmin key={systemPage.key} section={systemPage.key} api={api} userId={user.id}
            onSelfChanged={async () => setUser(await api<User>('auth/me'))} />}
        </>}
      </Space>
    </Layout.Content>
  </Layout>
}
