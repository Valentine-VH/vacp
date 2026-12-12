import { useEffect, useState } from 'react'
import { Alert, Button, Card, Divider, Form, Input, InputNumber, Modal, Popconfirm, Space, Spin, Statistic, Switch, Table, Tag } from 'antd'
import { type Api } from './mobile/transport'

export type PlatformRole = 'super_admin' | 'admin' | 'user'
const platformRoles = ['super_admin','admin','user'] as const
export const platformRoleLabel = (role: PlatformRole) => ({super_admin:'超管',admin:'管理员',user:'默认用户'})[role]

export const systemSections = [
  { key:'system-workspaces', label:'工作空间' },
  { key:'system-teams', label:'Team 管理' },
  { key:'system-users', label:'用户' },
  { key:'system-roles', label:'角色' },
  { key:'system-menus', label:'菜单' },
  { key:'system-status', label:'系统' },
  { key:'system-file-cache', label:'文件缓存' },
  { key:'system-certificates', label:'证书管理' },
] as const

type CacheRow={id:string;name:string;quotaMiB:number;ttlHours:number;usedBytes:number;files:number}
type Section = typeof systemSections[number]['key']
type User = {id:string;email:string;nickname:string|null;platformRole:PlatformRole;workspaceCount:number}
type Workspace = {id:string;name:string;ownerEmail:string|null;memberCount:number}
type Role = {id:string;scope:string;name:string;description:string;count:number}
type Menu = {id:string;name:string;group:string;access:string}
type Status = {database:string;users:number;workspaces:number;superAdmins:number}
type FileRelay = {enabled:boolean;maxFiles:number;maxTotalKiB:number;maxConcurrent:number}
type ClientLimits = {dsh:number;apps:number}
type TeamRow = {id:string;name:string;workspace:string;creator:string|null;people:number;agents:number;activeTasks:number;updatedAt:string}
type TeamRoomSettings = {maxGroupsPerMember:number}

export function SystemAdmin({ section, api, userId, onSelfChanged }: {
  section: Section; api:Api; userId:string; onSelfChanged:() => Promise<void>
}) {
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
  const [status,setStatus] = useState<Status>()
  const [fileRelay,setFileRelay] = useState<FileRelay>()
  const [page,setPage]=useState(1)
  const [teams,setTeams]=useState<{items:TeamRow[];total:number}>({items:[],total:0})
  const [clientLimits,setClientLimits]=useState<ClientLimits>()
  const [clientForm]=Form.useForm<ClientLimits>()
  const [clientSaved,setClientSaved]=useState(false)
  const [teamLimit,setTeamLimit] = useState<number>()
  const [teamForm] = Form.useForm<TeamRoomSettings>()
  const [savingTeam,setSavingTeam] = useState(false)
  const [teamSaved,setTeamSaved] = useState(false)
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
    setTeamSaved(false)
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
        case 'system-status': {
          const [row, settings, updates, team, clients] = await Promise.all([
            api<Status>('system/status'), api<FileRelay>('system/settings/file-relay'),
            api<{enabled:boolean}>('system/settings/android-updates'),
            api<TeamRoomSettings>('system/settings/team-rooms'),
            api<ClientLimits>('system/settings/client-limits'),
          ])
          if (active) {
            setStatus(row)
            setFileRelay(settings)
            setAndroidUpdates(updates.enabled)
            setClientLimits(clients)
            clientForm.setFieldsValue(clients)
            setTeamLimit(team.maxGroupsPerMember)
            teamForm.setFieldsValue(team)
            fileForm.setFieldsValue(settings)
          }
          break
        }
      }
    }
    void load().catch(cause => { if (active) setError(cause instanceof Error ? cause.message : '读取失败') })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [api,section,revision,page,fileForm,teamForm,clientForm])

  async function saveTeamLimit(values:TeamRoomSettings) {
    setSavingTeam(true)
    setTeamSaved(false)
    setError('')
    try {
      const result=await api<TeamRoomSettings>('system/settings/team-rooms','PUT',values)
      setTeamLimit(result.maxGroupsPerMember)
      teamForm.setFieldsValue(result)
      setTeamSaved(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '建群上限保存失败')
    } finally { setSavingTeam(false) }
  }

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
    extra={<Button disabled={busy || saving || savingUpdates || savingTeam} onClick={() => setRevision(value => value+1)}>刷新</Button>}>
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
      {title:'所有者',dataIndex:'ownerEmail',render:(value:string|null)=>value ?? '—'},
      {title:'成员数',dataIndex:'memberCount'},
    ]} />}
    {section==='system-users' && <Table<User> rowKey="id" size="small" scroll={{x:700}} loading={busy} dataSource={users} columns={[
      {title:'邮箱',dataIndex:'email'},
      {title:'昵称',dataIndex:'nickname',render:(value:string|null)=>value||'—'},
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
    {section==='system-roles' && <Table<Role> rowKey="id" size="small" loading={busy} dataSource={roles} columns={[
      {title:'角色',dataIndex:'name'}, {title:'作用域',dataIndex:'scope'}, {title:'权限范围',dataIndex:'description'}, {title:'用户数',dataIndex:'count'},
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
      <Card size="small" title="全局设置 · 客户端上限" style={{marginBottom:16}}>
        <p>同一用户在所有工作空间共用额度。退出登录或授权过期会释放名额。调低上限后限制新增接入。</p>
        <Form form={clientForm} layout="vertical" disabled={busy || saving || !clientLimits}
          onValuesChange={()=>setClientSaved(false)} onFinish={async values=>{
            setSaving(true);setError('');setClientSaved(false)
            try {
              const result=await api<ClientLimits>('system/settings/client-limits','PUT',values)
              setClientLimits(result);clientForm.setFieldsValue(result);setClientSaved(true)
            } catch(cause){setError(cause instanceof Error?cause.message:'客户端上限保存失败')}
            finally {setSaving(false)}
          }}>
          <Space wrap align="start">
            <Form.Item name="dsh" label="每人 DSH Agent 接入数" rules={[{required:true,type:'integer',min:0,max:1000}]}>
              <InputNumber min={0} max={1000} precision={0}/>
            </Form.Item>
            <Form.Item name="apps" label="每人 App 登录数" rules={[{required:true,type:'integer',min:0,max:1000}]}>
              <InputNumber min={0} max={1000} precision={0}/>
            </Form.Item>
          </Space>
          <div><Button type="primary" htmlType="submit" loading={saving}>保存客户端上限</Button></div>
          {clientSaved && <Alert type="success" title="客户端上限已保存" showIcon/>}
        </Form>
      </Card>
      <Card size="small" title="Team 聊天室" style={{marginBottom:16}}>
        {teamSaved && <Alert type="success" title="建群上限已保存" showIcon style={{marginBottom:12}} />}
        <Form form={teamForm} layout="vertical" onFinish={saveTeamLimit} onValuesChange={()=>setTeamSaved(false)}
          disabled={busy || savingTeam || teamLimit===undefined}>
          <Form.Item label="每人在每个工作空间可创建的群聊数" name="maxGroupsPerMember"
            extra="设为 0 可暂停新建群聊。已有群聊仍可使用，私聊和受邀加入的群聊不占额度。"
            rules={[{required:true,type:'integer',min:0,max:1000,message:'请输入 0 至 1000 的整数'}]}>
            <InputNumber min={0} max={1000} />
          </Form.Item>
          <Button type="primary" htmlType="submit" loading={savingTeam}>保存建群上限</Button>
        </Form>
      </Card>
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
