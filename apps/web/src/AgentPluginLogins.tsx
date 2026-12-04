import { usePageVisible } from './usePageVisible'
import { useEffect, useState } from 'react'
import {deviceLabel} from './components/device-label'
import {AgentChatSettings,type AgentChatTarget} from './AgentChatSettings'
import {AgentTagLabel,AgentTagManager,type AgentTag} from './AgentTags'
import { Alert, Button, Empty, Popconfirm, Segmented, Select, Space, Spin, Table, Tag, Typography } from 'antd'

type Plugin = 'dsh' | 'opencode'
const names:Record<Plugin,string> = {dsh:'DeepSeek Harness',opencode:'OpenCode'}
export const statuses:Record<string,string> = {active:'已登录',expired:'已过期',revoked:'已撤销'}
export type PluginLogin = {
  canManage:boolean; canEditChat?:boolean; closeScope:'workspace'|'all'; online?:boolean; id:string; userId:string; email:string; plugin:Plugin; device:string; pluginVersion:string
  createdAt:string; lastSeen:string; expiresAt:string; status:string
  instances?: {online?:boolean;canManage?:boolean;canEditChat?:boolean;inventoryOnly?:boolean;id:string;hostName:string;serviceAlias?:string;pluginVersion:string;lastSeen:string;tags?:AgentTag[]}[]
}
type DeviceRow = PluginLogin & { instanceId:string; hostName?:string; serviceAlias?:string; inventoryOnly?:boolean; tags?:AgentTag[] }
type Api = <T>(path:string,method?:string,body?:object)=>Promise<T>

const date = (value:string) => new Date(value).toLocaleString('zh-CN')

export function loginDevices(sessions:PluginLogin[]):DeviceRow[] {
  return sessions.flatMap(row =>
    row.instances?.length
      ? row.instances.map(instance => ({ ...row, online:instance.online,instanceId:instance.id, hostName:instance.hostName, serviceAlias:instance.serviceAlias,
        canManage:instance.canManage??row.canManage,canEditChat:instance.canEditChat,inventoryOnly:instance.inventoryOnly,
        pluginVersion:instance.pluginVersion, lastSeen:instance.lastSeen,tags:instance.tags }))
      : [{ ...row, instanceId:row.id }],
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

export function AgentDeviceViewSwitch({value,onChange,mineLabel='个人',size,ariaLabel='设备查看范围'}:{
  value:AgentDeviceView;onChange:(value:AgentDeviceView)=>void;mineLabel?:string;size?:'small'|'middle';ariaLabel?:string
}) {
  return <Segmented<AgentDeviceView> aria-label={ariaLabel} value={value} onChange={onChange} size={size}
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

  async function refresh() { setSessions(await api<PluginLogin[]>(base+'?inventory=members')) }
  async function run(action:()=>Promise<void>) {
    setError('')
    setBusy(true)
    try { await action() }
    catch(cause){setError(cause instanceof Error?cause.message:'操作失败')}
    finally{setBusy(false)}
  }

  const visible=usePageVisible()
  useEffect(()=>{
    if(!visible)return
    let active=true,timer:ReturnType<typeof setTimeout>
    async function poll(){
      try{const next=await api<PluginLogin[]>(base+'?inventory=members');if(active){setSessions(next);setError('')}}
      catch(e){if(active)setError(e instanceof Error?e.message:'设备状态刷新失败')}
      finally{if(active)timer=setTimeout(poll,15000)}
    }
    void poll()
    return ()=>{active=false;clearTimeout(timer)}
  },[base,api,visible])
  const rows = loginDevices(sessions.filter(row=>(view==='space' || row.userId===userId) && (!filter || row.plugin===filter)))
  const empty = view==='mine'?'暂无自己的插件登录设备。':'暂无可见的插件登录设备。'

  function instance(row:DeviceRow) {
    return <Typography.Text code title={row.instanceId}
      copyable={{text:row.instanceId,tooltips:['复制完整识别号','已复制']}}>{row.instanceId.slice(0,8)}</Typography.Text>
  }

  function status(row:DeviceRow) {
    if(row.inventoryOnly && row.status==='active')return <Tag>未接入此空间</Tag>
    if(row.status==='active' && row.plugin==='dsh')return <Tag color={row.online?'green':undefined}>{row.online?'在线':'离线'}</Tag>
    return <Tag>{statuses[row.status]}</Tag>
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
    </Space>
    {error && <Alert type="error" title={error} showIcon />}
    <Table<DeviceRow> className="agent-device-table" rowKey={row=>row.id+'/'+row.instanceId} size="small" loading={busy} dataSource={rows} scroll={{x:1160}}
      locale={{emptyText:empty}}
      columns={[
        {title:'用户',dataIndex:'email'},
        {title:'插件',dataIndex:'plugin',render:(value:Plugin)=><Tag color={value==='dsh'?'blue':'purple'}>{names[value]}</Tag>},
        {title:'客户端 / 版本',render:(_,row)=>row.device+' · '+row.pluginVersion},
        {title:'服务商 / 设备名',render:(_,row)=>deviceLabel(row,'未上报')},
        {title:'实例识别号',render:(_,row)=>instance(row)},
        {title:'状态',render:(_,row)=>status(row)},
        {title:'标签',render:(_,row)=>row.tags?.length ? <Space wrap>{row.tags.map(tag=><AgentTagLabel key={tag.id} tag={tag}/>)}</Space> : '—'},
        {title:'登录时间',dataIndex:'createdAt',render:date},
        {title:'最近活跃',dataIndex:'lastSeen',render:date},
        {title:'操作',render:(_,row)=>actions(row)},
      ]} />
    <div className="agent-device-mobile">
      <Spin spinning={busy}>
        {rows.length ? <ul className="agent-device-list">{rows.map(row=>
          <li key={row.id+'/'+row.instanceId}>
            <div className="agent-device-heading"><strong>{deviceLabel(row,row.device)}</strong>{status(row)}</div>
            <div className="agent-device-subtitle">{names[row.plugin]} · {row.device} · {row.pluginVersion}</div>
            {Boolean(row.tags?.length) && <Space wrap>{row.tags?.map(tag=><AgentTagLabel key={tag.id} tag={tag}/>)}</Space>}
            <dl>
              <dt>账号</dt><dd>{row.email}</dd>
              <dt>实例识别号</dt><dd>{instance(row)}</dd>
              <dt>最近活跃</dt><dd>{date(row.lastSeen)}</dd>
            </dl>
            {actions(row)}
          </li>)}</ul> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={busy ? '正在加载设备' : empty} />}
      </Spin>
    </div>
    {editing && <AgentChatSettings workspaceId={workspaceId} target={editing} api={api} onClose={()=>setEditing(undefined)}/>}
    {managingTags && <AgentTagManager base={base} api={api} onClose={()=>setManagingTags(false)} onChange={()=>void run(refresh)}/>}
  </>
}
