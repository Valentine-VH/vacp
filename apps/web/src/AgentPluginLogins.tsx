import { usePageVisible } from './usePageVisible'
import { usePolling } from './usePolling'
import { useRef, useState } from 'react'
import {deviceLabel} from './components/device-label'
import {AgentChatSettings,type AgentChatTarget} from './AgentChatSettings'
import {AgentTagLabel,AgentTagManager,type AgentTag} from './AgentTags'
import {agentOption,IdentityOptionRow} from './components/IdentitySelect'
import { Alert, Button, Descriptions, Drawer, Empty, Popconfirm, Select, Space, Spin, Table, Typography } from 'antd'
import { FilterSwitch } from './components/FilterSwitch'
import { type Api } from './mobile/transport'

type Plugin = 'dsh' | 'opencode'
const names:Record<Plugin,string> = {dsh:'DeepSeek Harness',opencode:'OpenCode'}
export const statuses:Record<string,string> = {active:'已登录',expired:'已过期',revoked:'已撤销'}
export type PluginLogin = {
  canManage:boolean; canEditChat?:boolean; closeScope:'workspace'|'all'; online?:boolean; id:string; userId:string; email:string; nickname?:string|null; plugin:Plugin; device:string; pluginVersion:string
  createdAt:string; lastSeen:string; expiresAt:string; status:string
  instances?: {online?:boolean;canManage?:boolean;canEditChat?:boolean;inventoryOnly?:boolean;id:string;hostName:string;serviceAlias?:string;pluginVersion:string;lastSeen:string;joinedAt?:string|null;tags?:AgentTag[]}[]
}
type DeviceRow = PluginLogin & { instanceId:string; hostName?:string; serviceAlias?:string; inventoryOnly?:boolean; joinedAt?:string|null; tags?:AgentTag[] }

export function deviceIdentity(row:DeviceRow) {
  const connected=row.status==='active' && row.plugin==='dsh' && !row.inventoryOnly
  return agentOption({...row,name:row.device,memberName:row.nickname,client:row.device || names[row.plugin],
    online:connected ? Boolean(row.online) : undefined,
    status:row.status==='active' && row.inventoryOnly?'未接入此空间':connected?undefined:statuses[row.status]})
}

const date = (value:string) => new Date(value).toLocaleString('zh-CN')

export function loginDevices(sessions:PluginLogin[]):DeviceRow[] {
  return sessions.flatMap(row =>
    row.instances?.length
      ? row.instances.map(instance => ({ ...row, online:instance.online,instanceId:instance.id, hostName:instance.hostName, serviceAlias:instance.serviceAlias,
        canManage:instance.canManage??row.canManage,canEditChat:instance.canEditChat,inventoryOnly:instance.inventoryOnly,
        pluginVersion:instance.pluginVersion, lastSeen:instance.lastSeen,joinedAt:instance.joinedAt??row.createdAt,tags:instance.tags }))
      : [{ ...row, instanceId:row.id,joinedAt:row.createdAt }],
  ).sort((left,right)=>left.email.localeCompare(right.email) ||
    Number(Boolean(right.online))-Number(Boolean(left.online)) ||
    Date.parse(right.createdAt)-Date.parse(left.createdAt) ||
    left.id.localeCompare(right.id) || left.instanceId.localeCompare(right.instanceId))
}

export const closeDevicePath=(base:string,row:DeviceRow)=>base+'/'+row.id+'/instances/'+row.instanceId
export function closeDeviceDescription(row:DeviceRow) {
  const scope=row.closeScope==='all'?'所有工作空间':'当前工作空间'
  return '将断开「'+deviceLabel(row,row.device)+'」在'+scope+'的连接，并移除该实例记录。重新登录可再次接入。'
}

export type AgentDeviceView = 'mine'|'space'

export function AgentDeviceViewSwitch({value,onChange,mineLabel='我的',size,ariaLabel='设备查看范围'}:{
  value:AgentDeviceView;onChange:(value:AgentDeviceView)=>void;mineLabel?:string;size?:'small'|'middle';ariaLabel?:string
}) {
  return <FilterSwitch<AgentDeviceView> aria-label={ariaLabel} value={value} onChange={onChange} size={size}
    options={[{label:mineLabel,value:'mine'},{label:'空间',value:'space'}]}/>
}

export function AgentPluginLogins({workspaceId,userId,api,canManageTags}:{
  workspaceId:string;userId:string;api:Api;canManageTags?:boolean
}) {
  const base='workspaces/'+workspaceId+'/agent-plugin-sessions'
  const [sessions,setSessions]=useState<PluginLogin[]>([])
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const [filter,setFilter]=useState<Plugin>()
  const [view,setView]=useState<AgentDeviceView>('space')
  const [editing,setEditing]=useState<AgentChatTarget>()
  const [managingTags,setManagingTags]=useState(false)
  const [detailKey,setDetailKey]=useState<string>()

  const refreshId=useRef(0)
  async function refresh(signal?:AbortSignal) {
    const id=++refreshId.current
    const next=await api<PluginLogin[]>(base+'?inventory=members')
    if(signal?.aborted || id!==refreshId.current)return
    setSessions(next);setError('')
  }
  async function run(action:()=>Promise<void>) {
    setError('')
    setBusy(true)
    try { await action() }
    catch(cause){setError(cause instanceof Error?cause.message:'操作失败')}
    finally{setBusy(false)}
  }

  const visible=usePageVisible()
  usePolling(async signal => {
    if(!busy)await refresh(signal)
  },{interval:15000,enabled:visible,backoff:2,onError:e=>setError(e instanceof Error?e.message:'设备状态刷新失败')})
  const rows = loginDevices(sessions.filter(row=>(view==='space' || row.userId===userId) && (!filter || row.plugin===filter)))
  const detail=rows.find(row=>row.id+'/'+row.instanceId===detailKey)
  const empty = view==='mine'?'暂无自己的插件登录设备。':'暂无可见的插件登录设备。'

  function instance(row:DeviceRow) {
    return <Typography.Text code title={row.instanceId}
      copyable={{text:row.instanceId,tooltips:['复制完整识别号','已复制']}}>{row.instanceId.slice(0,8)}</Typography.Text>
  }

  function revoke(row:DeviceRow) {
    return row.canManage && <Space wrap>{row.status==='active' && !row.inventoryOnly && <Popconfirm title="撤销此登录对当前工作空间的访问？"
      description="同一登录下的客户端实例会一起失去访问权限。" onConfirm={()=>run(async()=>{
        await api(base+'/'+row.id,'DELETE')
        await refresh()
      })}><Button type="link" danger disabled={busy}>撤销访问</Button></Popconfirm>}
      <Popconfirm title="关闭 Agent 记录？" description={closeDeviceDescription(row)} okText="关闭记录" cancelText="取消"
        onConfirm={()=>run(async()=>{await api(closeDevicePath(base,row),'DELETE');await refresh()})}>
        <Button type="link" danger disabled={busy}>关闭记录</Button>
      </Popconfirm></Space>
  }
  function actions(row:DeviceRow) {
    return <Space wrap>
      <Button type="link" onClick={()=>setDetailKey(row.id+'/'+row.instanceId)}>详情</Button>
      {row.canEditChat && <Button type="link" onClick={()=>setEditing({
        id:row.id,instanceId:row.instanceId,label:deviceLabel(row,row.device),
      })}>编辑</Button>}
      {revoke(row)}
    </Space>
  }

  return <>
    <Space wrap style={{marginBottom:12}}>
      <AgentDeviceViewSwitch value={view} onChange={setView}/>
      <Select<Plugin> allowClear value={filter} onChange={setFilter} placeholder="所有插件" aria-label="筛选插件"
        style={{minWidth:170}} options={[{value:'dsh',label:names.dsh},{value:'opencode',label:names.opencode}]} />
      <Button loading={busy} onClick={()=>void run(refresh)}>刷新</Button>
      {canManageTags && <Button onClick={()=>setManagingTags(true)}>管理标签</Button>}
      <Button href="#authorize">客户端授权</Button>
    </Space>
    {error && <Alert type="error" title={error} showIcon />}
    <Table<DeviceRow> className="agent-device-table" rowKey={row=>row.id+'/'+row.instanceId} size="small" loading={busy} dataSource={rows}
      locale={{emptyText:empty}}
      columns={[
        {title:'设备',render:(_,row)=><IdentityOptionRow option={deviceIdentity(row)} statusAtEnd/>},
        {title:'操作',width:300,render:(_,row)=>actions(row)},
      ]} />
    <div className="agent-device-mobile">
      <Spin spinning={busy}>
        {rows.length ? <ul className="agent-device-list">{rows.map(row=>
          <li key={row.id+'/'+row.instanceId}>
            <IdentityOptionRow option={deviceIdentity(row)} statusAtEnd/>
            {actions(row)}
          </li>)}</ul> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={busy ? '正在加载设备' : empty} />}
      </Spin>
    </div>
    <Drawer title={detail && deviceLabel(detail,detail.device)} open={Boolean(detail)} onClose={()=>setDetailKey(undefined)}>
      {detail && <Descriptions column={1} size="small" items={[
        {label:'用户',children:[detail.nickname,detail.email].filter(Boolean).join(' · ')},
        {label:'插件',children:names[detail.plugin]},
        {label:'客户端版本',children:detail.pluginVersion},
        {label:'实例识别号',children:instance(detail)},
        {label:'登录状态',children:statuses[detail.status]},
        {label:'登录时间',children:date(detail.createdAt)},
        {label:'最近活跃',children:date(detail.lastSeen)},
        {label:'标签',children:detail.tags?.map(tag=><AgentTagLabel key={tag.id} tag={tag}/>)},
      ]}/>}
    </Drawer>
    {editing && <AgentChatSettings workspaceId={workspaceId} target={editing} api={api} onClose={()=>setEditing(undefined)}/>}
    {managingTags && <AgentTagManager base={base} api={api} onClose={()=>setManagingTags(false)} onChange={()=>void run(refresh)}/>}
  </>
}
