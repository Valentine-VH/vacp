import {MemberName} from './components/MemberName'
import { useEffect, useState } from 'react'
import { Alert, Button, Card, Form, Input, InputNumber, Modal, Popconfirm, Space, Spin, Switch, Table, Tabs, Tag } from 'antd'
import { ArrowRightOutlined, CheckCircleOutlined, DatabaseOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import './system-settings.css'
import { type Api } from './mobile/transport'
import { RegistrationDomains } from './RegistrationDomains'
import { consoleDirectory, type systemSections } from '../../server/src/console-directory'
import { matchesQuery, visiblePages } from './navigation'

export type PlatformRole = 'super_admin' | 'admin' | 'user'
const platformRoles = ['super_admin','admin','user'] as const
export const platformRoleLabel = (role: PlatformRole) => ({super_admin:'超管',admin:'管理员',user:'默认用户'})[role]

type CacheRow={id:string;name:string;quotaMiB:number;ttlHours:number;usedBytes:number;files:number}
type Section = typeof systemSections[number]['key']
type User = {id:string;email:string;nickname:string|null;platformRole:PlatformRole;workspaceCount:number}
type Workspace = {id:string;name:string;ownerEmail:string|null;ownerNickname?:string|null;memberCount:number}
type Role = {id:string;scope:string;name:string;description:string;count:number}
type Menu = {id:string;name:string;group:string;access:string}
type Status = {database:string;users:number;workspaces:number;superAdmins:number}
type FileRelay = {enabled:boolean;maxFiles:number;maxTotalKiB:number;maxConcurrent:number}
type ClientLimits = {dsh:number;apps:number}
type TeamRow = {id:string;name:string;workspace:string;creator:string|null;people:number;agents:number;activeTasks:number;updatedAt:string}
type TeamRoomSettings = {maxGroupsPerMember:number}

type SystemProps = {
  section: Section; api:Api; userId:string; permissions?:string[]; onSelfChanged:() => Promise<void>
}

export function SystemAdmin(props:SystemProps) {
  return props.section === 'system-status' ? <GlobalSettings api={props.api}/> : <SystemDirectory {...props} />
}

function SystemDirectory({ section, api, userId, permissions, onSelfChanged }:SystemProps) {
  const [cacheRows,setCacheRows]=useState<CacheRow[]>([])
  const [downloadForm]=Form.useForm<{maxKiB:number}>()
  const [editing,setEditing]=useState<CacheRow>()
  const [cacheError,setCacheError]=useState('')
  const [cacheForm]=Form.useForm<Pick<CacheRow,'quotaMiB'|'ttlHours'>>()
  const [users,setUsers] = useState<User[]>([])
  const [nicknameUser,setNicknameUser] = useState<User>()
  const [nickname,setNickname] = useState('')
  const [nicknameError,setNicknameError] = useState('')
  const [spaces,setSpaces] = useState<Workspace[]>([])
  const [roles,setRoles] = useState<Role[]>([])
  const [menus,setMenus] = useState<Menu[]>([])
  const [menuQuery,setMenuQuery] = useState('')
  const [page,setPage]=useState(1)
  const [teams,setTeams]=useState<{items:TeamRow[];total:number}>({items:[],total:0})
  const [saving,setSaving] = useState(false)
  const [saved,setSaved] = useState(false)
  const [busy,setBusy] = useState(true)
  const [error,setError] = useState('')
  const [revision,setRevision] = useState(0)

  useEffect(() => {
    let active = true
    setBusy(true)
    setError('')
    setSaved(false)
    async function load() {
      switch (section) {
        case 'system-teams': {
          const result=await api<typeof teams>('system/teams?page='+page)
          if (active) {
            setTeams(result)
            if (page>1 && !result.items.length) setPage(Math.max(1,Math.ceil(result.total/20)))
          }
          break
        }
        case 'system-file-cache': {
          const [rows,policy]=await Promise.all([api<CacheRow[]>('system/settings/file-cache'),api<{maxKiB:number}>('system/settings/dsh-download')])
          if(active){setCacheRows(rows);downloadForm.setFieldsValue(policy)}
          break
        }
        case 'system-users': { const rows = await api<User[]>('system/users'); if (active) setUsers(rows); break }
        case 'system-workspaces': { const rows = await api<Workspace[]>('system/workspaces'); if (active) setSpaces(rows); break }
        case 'system-roles': { const rows = await api<Role[]>('system/roles'); if (active) setRoles(rows); break }
        case 'system-menus': { const rows = await api<Menu[]>('system/menus'); if (active) setMenus(rows); break }
      }
    }
    void load().catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '读取失败') })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [api,section,revision,page,downloadForm])

  async function changeRole(user: User, role: PlatformRole) {
    setBusy(true)
    setError('')
    try {
      await api('system/users/' + user.id + '/role', 'PUT', {role})
      if (user.id === userId) await onSelfChanged()
      else setRevision(value => value+1)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '修改失败')
      setBusy(false)
    }
  }

  const available = visiblePages(consoleDirectory, true, permissions)
  const query = menuQuery.trim().toLowerCase()
  const filteredMenus = menus.filter(row => {
    const page = consoleDirectory.find(item => item.key === row.id)
    return matchesQuery(query, [row.name, row.group, row.access, page?.keywords, page?.description])
  })

  function menuLink(row:Menu) {
    if (row.id === section) return <span aria-current="page">{row.name}（当前页）</span>
    if (available.some(item => item.key === row.id)) return <a href={'#'+row.id}>{row.name}</a>
    const reason = !consoleDirectory.some(item => item.key === row.id) ? '当前版本暂不支持' :
      permissions ? '当前空间权限不足' : '需先加入工作空间'
    return <span className="system-unavailable">{row.name}<small>{reason}</small></span>
  }
  const counts:Partial<Record<Section,number>> = {
    'system-users':users.length, 'system-teams':teams.total, 'system-workspaces':spaces.length,
    'system-roles':roles.length, 'system-file-cache':cacheRows.length,
  }
  return <Card className="system-directory">
    <div className="system-directory-toolbar">
      {section === 'system-menus'
        ? <Input prefix={<SearchOutlined />} aria-label="搜索功能目录" placeholder="搜索功能、分组或权限"
            value={menuQuery} allowClear onChange={event => setMenuQuery(event.target.value)}/>
        : !busy && !error && counts[section] != null && <span>共 {counts[section]} 条记录</span>}
      <Button icon={<ReloadOutlined />} disabled={busy || saving} onClick={() => setRevision(value => value+1)}>刷新</Button>
    </div>
    {error && <Alert type="error" title={error} showIcon style={{marginBottom:12}} />}
    {section==='system-teams' && <Table<TeamRow> rowKey="id" size="small" scroll={{x:700}}
      loading={busy} dataSource={teams.items}
      pagination={{current:page,pageSize:20,total:teams.total,showSizeChanger:false,onChange:setPage}}
      columns={[
        {title:'Team',dataIndex:'name'}, {title:'工作空间',dataIndex:'workspace'},
        {title:'创建者',dataIndex:'creator',render:value=>value??'超管'},
        {title:'成员',render:(_,row)=>row.people+' 人 · '+row.agents+' Agent'},
        {title:'待处理 / 运行中任务总数',dataIndex:'activeTasks'},
        {title:'最近更新',dataIndex:'updatedAt',render:value=>new Date(value).toLocaleString()},
        {title:'操作',render:(_,row)=><Popconfirm title={'解散「'+row.name+'」？'}
          description="此操作将删除房间、聊天记录和服务端任务，无法恢复。"
          okText="解散 Team" cancelText="取消" okButtonProps={{danger:true}}
          onConfirm={async()=>{
            setSaving(true);setError('')
            try {await api('system/teams/'+row.id,'DELETE');setRevision(value=>value+1)}
            catch(cause){setError(cause instanceof Error?cause.message:'解散失败')}
            finally {setSaving(false)}
          }}><Button type="link" danger disabled={saving || busy}>解散</Button></Popconfirm>},
      ]}/>}
    {section==='system-workspaces' && <Table<Workspace> rowKey="id" size="small" scroll={{x:500}} loading={busy} dataSource={spaces} columns={[
      {title:'工作空间',dataIndex:'name'},
      {title:'所有者',render:(_,row)=>row.ownerEmail?<MemberName person={{nickname:row.ownerNickname,email:row.ownerEmail}} showEmail/>:'—'},
      {title:'成员数',dataIndex:'memberCount'},
    ]} />}
    {section==='system-users' && <Table<User> rowKey="id" size="small" scroll={{x:700}} loading={busy} dataSource={users} columns={[
      {title:'用户',render:(_,row)=><MemberName person={row} showEmail/>},
      {title:'平台角色',dataIndex:'platformRole',render:(role:PlatformRole)=><Tag color={role==='super_admin'?'purple':undefined}>{platformRoleLabel(role)}</Tag>},
      {title:'工作空间数',dataIndex:'workspaceCount'},
      {title:'操作',render:(_,row)=><Space wrap>
        <Button type="link" onClick={()=>{setNicknameUser(row);setNickname(row.nickname??'');setNicknameError('')}}>编辑昵称</Button>
        {platformRoles.filter(role=>role!==row.platformRole).map(role=>
        <Popconfirm key={role} title={'将平台角色改为' + platformRoleLabel(role) + '？'} description={row.email}
          onConfirm={()=>changeRole(row,role)}>
          <Button type="link" disabled={busy}>设为{platformRoleLabel(role)}</Button>
        </Popconfirm>)}</Space>},
    ]} />}
    {section==='system-users' && nicknameUser && <Modal open title="编辑昵称" okText="保存" cancelText="取消"
      confirmLoading={saving} onCancel={()=>{if (!saving) setNicknameUser(undefined)}} onOk={async()=>{
        if (saving) return
        setSaving(true);setNicknameError('')
        try {
          const saved=await api<Pick<User,'id'|'nickname'>>('system/users/'+nicknameUser.id+'/nickname','PUT',{nickname})
          setUsers(list=>list.map(row=>row.id===saved.id?{...row,nickname:saved.nickname}:row))
          if (saved.id===userId) await onSelfChanged()
          setNicknameUser(undefined)
        } catch (cause) {setNicknameError(cause instanceof Error?cause.message:'昵称保存失败')}
        finally {setSaving(false)}
      }}>
      <p>{nicknameUser.email}</p>
      <label htmlFor="system-user-nickname">昵称</label>
      <Input id="system-user-nickname" autoFocus allowClear value={nickname} disabled={saving}
        onChange={event=>setNickname(event.target.value)} placeholder="留空时聊天显示邮箱"/>
      {nicknameError && <Alert type="error" title={nicknameError} showIcon/>}
    </Modal>}
    {section==='system-file-cache' && <>
      <Form form={downloadForm} layout="inline" onFinish={async values=>{
        setSaving(true);setSaved(false);setError('')
        try{await api('system/settings/dsh-download','PUT',values);setSaved(true)}
        catch(e){setError(e instanceof Error?e.message:'保存失败')}finally{setSaving(false)}
      }}>
        <Form.Item label="DSH 单文件下载上限（KiB）" name="maxKiB" rules={[{required:true,type:'integer',min:1,max:262144}]}>
          <InputNumber min={1} max={262144} precision={0}/>
        </Form.Item>
        <Button htmlType="submit" loading={saving} disabled={busy}>保存下载上限</Button>
        {saved && <span role="status">已保存</span>}
      </Form>
      <Table<CacheRow> rowKey="id" size="small" loading={busy} dataSource={cacheRows} scroll={{x:650}} columns={[
        {title:'工作空间',dataIndex:'name'},
        {title:'已用 / 额度',render:(_,row)=><span>{row.usedBytes<1048576?Math.ceil(row.usedBytes/1024)+' KiB':(row.usedBytes/1048576).toFixed(1)+' MiB'} / {row.quotaMiB} MiB</span>},
        {title:'缓存文件',dataIndex:'files'},
        {title:'有效期',render:(_,row)=>row.ttlHours+' 小时'},
        {title:'操作',render:(_,row)=><Button type="link" onClick={()=>{setEditing(row);setCacheError('');cacheForm.setFieldsValue(row)}}>配置</Button>},
      ]}/>
      <p>统计未过期的 Team 附件，每个文件最少占用 4 KiB 额度。</p>
      <Modal title={'文件缓存 · '+(editing?.name??'')} open={!!editing} forceRender confirmLoading={saving}
        onCancel={()=>{if(!saving)setEditing(undefined)}} onOk={()=>cacheForm.submit()} okText="保存" cancelText="取消">
        <Form form={cacheForm} layout="vertical" onFinish={async values=>{
          if(!editing||saving)return
          setSaving(true);setCacheError('')
          try {
            await api('system/settings/file-cache/'+editing.id,'PUT',values)
            setEditing(undefined);setRevision(n=>n+1)
          }catch(e){setCacheError(e instanceof Error?e.message:'保存失败')}finally{setSaving(false)}
        }}>
          <Form.Item label="工作空间额度（MiB）" name="quotaMiB" rules={[{required:true,type:'integer',min:1,max:65536}]}
            extra="额度低于当前用量时暂停接收新附件，已有文件按原有效期保留。"><InputNumber min={1} max={65536} precision={0}/></Form.Item>
          <Form.Item label="新附件有效期（小时）" name="ttlHours" rules={[{required:true,type:'integer',min:1,max:8760}]}>
            <InputNumber min={1} max={8760} precision={0}/>
          </Form.Item>
          {cacheError && <Alert type="error" title={cacheError}/>}
        </Form>
      </Modal>
    </>}
    {section==='system-roles' && <Table<Role> rowKey="id" size="small" loading={busy} dataSource={roles} scroll={{x:520}} columns={[
      {title:'角色',dataIndex:'name'}, {title:'作用域',dataIndex:'scope'}, {title:'权限范围',dataIndex:'description'}, {title:'用户数',dataIndex:'count'},
    ]} />}
    {section==='system-menus' && <>
      <Table<Menu> rowKey="id" size="small" className="console-directory-table" loading={busy} dataSource={filteredMenus} pagination={false}
        locale={{emptyText:query ? '没有匹配的功能，请更换关键词' : '暂无功能'}} columns={[
          {title:'功能',dataIndex:'name',render:(_,row)=>menuLink(row)},
          {title:'分组',dataIndex:'group'},
          {title:'可见范围',dataIndex:'access'},
        ]} />
      <p className="system-directory-help">工作空间内的操作权限由成员角色决定。<a href="#system-roles">查看角色权限 <ArrowRightOutlined /></a></p>
    </>}
  </Card>
}

function useGlobalSetting<T extends object>(api:Api, path:string, revision:number) {
  const [value, setValue] = useState<T>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    let active = true
    setValue(undefined)
    setError('')
    setSaved(false)
    api<T>(path).then(result => { if (active) setValue(result) })
      .catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '读取失败') })
    return () => { active = false }
  }, [api,path,revision])

  function clearFeedback() {
    setError('')
    setSaved(false)
  }

  async function save(change:T) {
    if (saving || !value) return
    setSaving(true)
    clearFeedback()
    try {
      setValue(await api<T>(path,'PUT',change))
      setSaved(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败')
    } finally { setSaving(false) }
  }

  const feedback = error ? <Alert type="error" title={error} showIcon /> :
    !value ? <Spin size="small" /> : saved ? <span role="status" className="system-save-feedback"><CheckCircleOutlined /> 已保存</span> : null
  return {value, saving, save, clearFeedback, feedback}
}

function GlobalSettings({api}:{api:Api}) {
  const [revision, refresh] = useState(0)
  const [savingDomains, setSavingDomains] = useState(false)
  const status = useGlobalSetting<Status>(api,'system/status',revision)
  const clients = useGlobalSetting<ClientLimits>(api,'system/settings/client-limits',revision)
  const updates = useGlobalSetting<{enabled:boolean}>(api,'system/settings/android-updates',revision)
  const team = useGlobalSetting<TeamRoomSettings>(api,'system/settings/team-rooms',revision)
  const relay = useGlobalSetting<FileRelay>(api,'system/settings/file-relay',revision)
  const saving = savingDomains || clients.saving || updates.saving || relay.saving || team.saving

  const access = <>
    <RegistrationDomains api={api} key={revision} onSaving={setSavingDomains} />
    <section className="system-setting" aria-labelledby="setting-clients">
      <div>
        <h2 id="setting-clients">客户端上限</h2>
        <p>每个账号在所有工作空间共享额度。退出或授权到期会释放名额，调低上限只影响新增接入。</p>
        <a href="#system-certificates">管理 DSH 配对证书 <ArrowRightOutlined /></a>
      </div>
      <div className="system-setting-controls">
        {clients.value && <Form<ClientLimits> layout="vertical" key={revision} initialValues={clients.value}
          disabled={clients.saving} onValuesChange={clients.clearFeedback} onFinish={clients.save}>
          <div className="system-setting-fields">
            <Form.Item name="dsh" label="每人 DSH Agent 接入数"
              rules={[{required:true,type:'integer',min:0,max:1000,message:'请输入 0 至 1000 的整数'}]}>
              <InputNumber min={0} max={1000} precision={0} />
            </Form.Item>
            <Form.Item name="apps" label="每人 App 登录数"
              rules={[{required:true,type:'integer',min:0,max:1000,message:'请输入 0 至 1000 的整数'}]}>
              <InputNumber min={0} max={1000} precision={0} />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={clients.saving}>保存客户端上限</Button>
          </div>
        </Form>}
        {clients.feedback}
      </div>
    </section>
    <section className="system-setting" aria-labelledby="setting-updates">
      <div>
        <h2 id="setting-updates">Android 更新</h2>
        <p>默认关闭。开启后，已配对的 App 每半小时最多检查一次，登录前也能获取正式签名的更新包。</p>
      </div>
      <div className="system-setting-controls">
        {updates.value && <div className="system-setting-actions">
          <Switch aria-label="启用 App 自动检查更新" checked={updates.value.enabled} loading={updates.saving}
            onChange={enabled => void updates.save({enabled})} />
          <span>启用 App 自动检查更新</span>
        </div>}
        {updates.feedback}
      </div>
    </section>
  </>

  const collaboration = <>
    <section className="system-setting" aria-labelledby="setting-team">
      <div>
        <h2 id="setting-team">Team 建群上限</h2>
        <p>设为 0 可暂停新建群聊。已有群聊仍可使用，私聊和受邀群聊不占额度。</p>
        <a href="#system-teams">管理 Team <ArrowRightOutlined /></a>
      </div>
      <div className="system-setting-controls">
        {team.value && <Form<TeamRoomSettings> layout="vertical" key={revision} initialValues={team.value}
          onFinish={team.save} onValuesChange={team.clearFeedback} disabled={team.saving}>
          <div className="system-setting-fields">
            <Form.Item label="每人在每个工作空间可创建的群聊数" name="maxGroupsPerMember"
              rules={[{required:true,type:'integer',min:0,max:1000,message:'请输入 0 至 1000 的整数'}]}>
              <InputNumber min={0} max={1000} />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={team.saving}>保存建群上限</Button>
          </div>
        </Form>}
        {team.feedback}
      </div>
    </section>
    <section className="system-setting" aria-labelledby="setting-relay">
      <div>
        <h2 id="setting-relay">DSH 附件中转</h2>
        <p>适用于所有工作空间的 DSH 续聊。并发按带附件的消息计数，达到上限后提示繁忙。</p>
        <a href="#system-file-cache">下载上限与文件缓存 <ArrowRightOutlined /></a>
      </div>
      <div className="system-setting-controls">
        {relay.value && <Form<FileRelay> layout="vertical" key={revision} initialValues={relay.value}
          disabled={relay.saving} onFinish={relay.save} onValuesChange={relay.clearFeedback}>
          <div className="system-setting-actions">
            <Form.Item noStyle name="enabled" valuePropName="checked"><Switch aria-label="启用附件中转" /></Form.Item>
            <span>启用附件中转</span>
          </div>
          <div className="system-setting-fields">
            <Form.Item label="单条消息文件数" name="maxFiles"
              rules={[{required:true,type:'integer',min:1,max:3,message:'请输入 1 至 3 的整数'}]}>
              <InputNumber min={1} max={3} precision={0} />
            </Form.Item>
            <Form.Item label="单条消息附件总大小（KiB）" name="maxTotalKiB"
              rules={[{required:true,type:'integer',min:1,max:20480,message:'请输入 1 至 20480 的整数'}]}>
              <InputNumber min={1} max={20480} precision={0} />
            </Form.Item>
            <Form.Item label="全局并发中转数" name="maxConcurrent"
              rules={[{required:true,type:'integer',min:1,max:16,message:'请输入 1 至 16 的整数'}]}>
              <InputNumber min={1} max={16} precision={0} />
            </Form.Item>
          </div>
          <Button type="primary" htmlType="submit" loading={relay.saving}>保存附件中转设置</Button>
        </Form>}
        {relay.feedback}
      </div>
    </section>
  </>

  return <div className="system-settings">
    <div className="system-health">
      {status.value ? <div className="system-health-stats">
        <span data-ready={status.value.database==='ready'}><DatabaseOutlined />
          数据库{status.value.database==='ready'?'就绪':'不可用'}</span>
        <a href="#system-users">用户 <strong>{status.value.users}</strong></a>
        <span>超管 <strong>{status.value.superAdmins}</strong></span>
        <a href="#system-workspaces">工作空间 <strong>{status.value.workspaces}</strong></a>
      </div> : status.feedback}
      <Button icon={<ReloadOutlined />} disabled={saving} onClick={() => refresh(n=>n+1)}>刷新</Button>
    </div>
    <Tabs className="system-settings-tabs" items={[
      {key:'access',label:'注册与接入',children:access},
      {key:'team',label:'团队与附件',children:collaboration},
    ]} />
  </div>
}
