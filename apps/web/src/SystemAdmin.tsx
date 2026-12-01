import { useEffect, useState } from 'react'
import { Alert, Button, Card, Divider, Form, InputNumber, Modal, Popconfirm, Space, Spin, Statistic, Switch, Table, Tag } from 'antd'

export type PlatformRole = 'super_admin' | 'user'
export const platformRoleLabel = (role: PlatformRole) => role === 'super_admin' ? '超管' : '默认用户'

export const systemSections = [
  { key:'system-workspaces', label:'工作空间' },
  { key:'system-users', label:'用户' },
  { key:'system-roles', label:'角色' },
  { key:'system-menus', label:'菜单' },
  { key:'system-status', label:'系统' },
  { key:'system-file-cache', label:'文件缓存' },
  { key:'system-certificates', label:'证书管理' },
] as const

type CacheRow={id:string;name:string;quotaMiB:number;ttlHours:number;usedBytes:number;files:number}
type Section = typeof systemSections[number]['key']
type Api = <T>(path:string,method?:string,body?:object) => Promise<T>
type User = {id:string;email:string;platformRole:PlatformRole;workspaceCount:number}
type Workspace = {id:string;name:string;ownerEmail:string|null;memberCount:number}
type Role = {id:PlatformRole;name:string;description:string;count:number}
type Menu = {id:string;name:string;group:string;access:string}
type Status = {database:string;users:number;workspaces:number;superAdmins:number}
type FileRelay = {enabled:boolean;maxFiles:number;maxTotalKiB:number;maxConcurrent:number}

export function SystemAdmin({ section, api, userId, onSelfChanged }: {
  section: Section; api:Api; userId:string; onSelfChanged:() => Promise<void>
}) {
  const [cacheRows,setCacheRows]=useState<CacheRow[]>([])
  const [editing,setEditing]=useState<CacheRow>()
  const [cacheError,setCacheError]=useState('')
  const [cacheForm]=Form.useForm<Pick<CacheRow,'quotaMiB'|'ttlHours'>>()
  const [users,setUsers] = useState<User[]>([])
  const [spaces,setSpaces] = useState<Workspace[]>([])
  const [roles,setRoles] = useState<Role[]>([])
  const [menus,setMenus] = useState<Menu[]>([])
  const [status,setStatus] = useState<Status>()
  const [fileRelay,setFileRelay] = useState<FileRelay>()
  const [androidUpdates,setAndroidUpdates] = useState<boolean>()
  const [savingUpdates,setSavingUpdates] = useState(false)
  const [saving,setSaving] = useState(false)
  const [saved,setSaved] = useState(false)
  const [fileForm] = Form.useForm<FileRelay>()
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
        case 'system-file-cache': { const rows=await api<CacheRow[]>('system/settings/file-cache'); if(active)setCacheRows(rows); break }
        case 'system-users': { const rows = await api<User[]>('system/users'); if (active) setUsers(rows); break }
        case 'system-workspaces': { const rows = await api<Workspace[]>('system/workspaces'); if (active) setSpaces(rows); break }
        case 'system-roles': { const rows = await api<Role[]>('system/roles'); if (active) setRoles(rows); break }
        case 'system-menus': { const rows = await api<Menu[]>('system/menus'); if (active) setMenus(rows); break }
        case 'system-status': {
          const [row, settings, updates] = await Promise.all([
            api<Status>('system/status'), api<FileRelay>('system/settings/file-relay'),
            api<{enabled:boolean}>('system/settings/android-updates'),
          ])
          if (active) {
            setStatus(row)
            setFileRelay(settings)
            setAndroidUpdates(updates.enabled)
            fileForm.setFieldsValue(settings)
          }
          break
        }
      }
    }
    void load().catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '读取失败') })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [api,section,revision,fileForm])

  async function saveFileRelay(values: FileRelay) {
    setSaving(true)
    setError('')
    setSaved(false)
    try {
      const settings = await api<FileRelay>('system/settings/file-relay','PUT',values)
      setFileRelay(settings)
      fileForm.setFieldsValue(settings)
      setSaved(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '附件中转设置保存失败')
    } finally { setSaving(false) }
  }

  async function changeAndroidUpdates(enabled:boolean) {
    setSavingUpdates(true)
    setError('')
    try {
      const settings = await api<{enabled:boolean}>('system/settings/android-updates','PUT',{enabled})
      setAndroidUpdates(settings.enabled)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'App 更新设置保存失败')
    } finally { setSavingUpdates(false) }
  }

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

  return <Card title={systemSections.find(item => item.key===section)?.label}
    extra={<Button disabled={busy || saving || savingUpdates} onClick={() => setRevision(value => value+1)}>刷新</Button>}>
    {error && <Alert type="error" title={error} showIcon style={{marginBottom:12}} />}
    {section==='system-workspaces' && <Table<Workspace> rowKey="id" size="small" scroll={{x:500}} loading={busy} dataSource={spaces} columns={[
      {title:'工作空间',dataIndex:'name'},
      {title:'所有者',dataIndex:'ownerEmail',render:(value:string|null)=>value ?? '—'},
      {title:'成员数',dataIndex:'memberCount'},
    ]} />}
    {section==='system-users' && <Table<User> rowKey="id" size="small" scroll={{x:550}} loading={busy} dataSource={users} columns={[
      {title:'邮箱',dataIndex:'email'},
      {title:'平台角色',dataIndex:'platformRole',render:(role:PlatformRole)=><Tag color={role==='super_admin'?'purple':undefined}>{platformRoleLabel(role)}</Tag>},
      {title:'工作空间数',dataIndex:'workspaceCount'},
      {title:'操作',render:(_,row)=>{
        const next = row.platformRole==='super_admin'?'user':'super_admin'
        return <Popconfirm title={'将平台角色改为' + platformRoleLabel(next) + '？'} description={row.email}
          onConfirm={()=>changeRole(row,next)}>
          <Button type="link" disabled={busy}>{next==='super_admin'?'设为超管':'设为默认用户'}</Button>
        </Popconfirm>
      }},
    ]} />}
    {section==='system-file-cache' && <>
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
    {section==='system-roles' && <Table<Role> rowKey="id" size="small" loading={busy} dataSource={roles} columns={[
      {title:'角色',dataIndex:'name'}, {title:'权限范围',dataIndex:'description'}, {title:'用户数',dataIndex:'count'},
    ]} />}
    {section==='system-menus' && <Table<Menu> rowKey="id" size="small" loading={busy} dataSource={menus} columns={[
      {title:'菜单',dataIndex:'name'}, {title:'分组',dataIndex:'group'}, {title:'可见范围',dataIndex:'access'},
    ]} />}
    {section==='system-status' && <>
      {busy && <Spin />}
      {status && <Space wrap size="large">
        <Statistic title="数据库" value={status.database==='ready'?'就绪':'不可用'} />
        <Statistic title="用户" value={status.users} />
        <Statistic title="超管" value={status.superAdmins} />
        <Statistic title="工作空间" value={status.workspaces} />
      </Space>}
      <Divider />
      <Button href="#system-certificates">管理 DSH 配对证书</Button>
      <Divider />
      <Card size="small" title="全局设置 · Android 更新" style={{marginBottom:16}}>
        <Space>
          <Switch aria-label="启用 App 自动检查更新" checked={androidUpdates ?? false}
            disabled={busy || androidUpdates === undefined} loading={savingUpdates}
            onChange={value => void changeAndroidUpdates(value)} />
          启用 App 自动检查更新
        </Space>
        <p>默认关闭。开启后，已配对的 App 每半小时最多检查一次，可在登录前获取正式签名的更新包。</p>
      </Card>
      <Card size="small" title="全局设置 · DSH 附件中转">
        {saved && <Alert type="success" title="设置已保存" showIcon style={{marginBottom:12}} />}
        <Form form={fileForm} layout="vertical" disabled={busy || saving || !fileRelay}
          onFinish={values => void saveFileRelay(values)} onValuesChange={() => setSaved(false)} style={{maxWidth:460}}>
          <Form.Item label="启用附件中转" name="enabled" valuePropName="checked" extra="应用于所有工作空间的 DSH 续聊。">
            <Switch />
          </Form.Item>
          <Form.Item label="单条消息文件数" name="maxFiles" rules={[{required:true,type:'integer',min:1,max:3}]}>
            <InputNumber min={1} max={3} precision={0} />
          </Form.Item>
          <Form.Item label="单条消息附件总大小（KiB）" name="maxTotalKiB"
            rules={[{required:true,type:'integer',min:1,max:256}]}>
            <InputNumber min={1} max={256} precision={0} />
          </Form.Item>
          <Form.Item label="全局并发中转数" name="maxConcurrent" rules={[{required:true,type:'integer',min:1,max:16}]}
            extra="按带附件的消息计数。达到上限时，后续中转返回繁忙提示。">
            <InputNumber min={1} max={16} precision={0} />
          </Form.Item>
          <Button type="primary" htmlType="submit" loading={saving}>保存全局设置</Button>
        </Form>
      </Card>
    </>}
  </Card>
}
