import {MemberName} from './components/MemberName'
import { usePageVisible } from './usePageVisible'
import { usePolling } from './usePolling'
import { useEffect, useRef, useState } from 'react'
import {deviceLabel} from './components/device-label'
import {AgentChatSettings,type AgentChatTarget} from './AgentChatSettings'
import {AgentTagLabel,AgentTagManager} from './AgentTags'
import {AgentDeviceSummary,ConnectionStatus,DeviceSearch,LoginPicker,RecentActivity,date} from './AgentDeviceSummary'
import {filterDevices,groupDevices,loginDevices,loginKey,names,statuses,type DeviceGroup,type DeviceRow,type Plugin,type PluginLogin} from './agent-devices'
import { Alert, Button, Descriptions, Drawer, Empty, Popconfirm, Select, Space, Spin, Table, Typography } from 'antd'
import { FilterSwitch } from './components/FilterSwitch'
import { type Api } from './mobile/transport'

export {loginDevices,type PluginLogin} from './agent-devices'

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
  const [query,setQuery]=useState('')
  const [onlineOnly,setOnlineOnly]=useState(false)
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
  const groups=groupDevices(rows)
  const devices=filterDevices(groups,query,onlineOnly)
  const detail=rows.find(row=>loginKey(row)===detailKey)
  const selected=detail && groups.find(group=>group.records.includes(detail))
  useEffect(()=>{
    if(detailKey && !detail)setDetailKey(undefined)
  },[detailKey,detail])
  const empty=rows.length?'没有匹配的设备':view==='mine'?'暂无自己的插件登录设备。':'暂无可见的插件登录设备。'

  function edit(row:DeviceRow) {
    return row.canEditChat && <Button type="link" onClick={()=>setEditing({
      id:row.id,instanceId:row.instanceId,label:deviceLabel(row,row.device),
    })}>编辑 Chat</Button>
  }

  function revoke(row:DeviceRow) {
    return row.canManage && <Space wrap>{row.status==='active' && !row.inventoryOnly && <Popconfirm title="撤销此登录对当前工作空间的访问？"
      description={'登录 '+row.id.slice(0,8)+' 下的客户端实例会一起失去访问权限。'} onConfirm={()=>run(async()=>{
        await api(base+'/'+row.id,'DELETE')
        await refresh()
      })}><Button type="link" danger disabled={busy}>撤销访问</Button></Popconfirm>}
      <Popconfirm title={'关闭登录 '+row.id.slice(0,8)+' 的设备记录？'} description={closeDeviceDescription(row)} okText="关闭记录" cancelText="取消"
        onConfirm={()=>run(async()=>{await api(closeDevicePath(base,row),'DELETE');await refresh()})}>
        <Button type="link" danger disabled={busy}>关闭记录</Button>
      </Popconfirm></Space>
  }
  function summary(group:DeviceGroup,compact=false) {
    return <button type="button" className="agent-directory-open" onClick={()=>setDetailKey(loginKey(group.primary))}>
      <AgentDeviceSummary group={group} showOwner={view==='space'} compact={compact}/>
    </button>
  }
  function actions({primary,records}:DeviceGroup) {
    return <Space size={0} wrap>
      <Button type="link" onClick={()=>setDetailKey(loginKey(primary))}>{records.length>1?'查看登录':'详情'}</Button>
      {records.length===1 && edit(primary)}
    </Space>
  }

  return <>
    <div className="agent-directory-toolbar">
      <Space wrap>
        <AgentDeviceViewSwitch value={view} onChange={setView}/>
        <Select<Plugin> allowClear value={filter} onChange={setFilter} placeholder="所有插件" aria-label="筛选插件"
          style={{minWidth:148}} options={Object.entries(names).map(([value,label])=>({value,label}))}/>
        <DeviceSearch query={query} onQuery={setQuery} onlineOnly={onlineOnly} onOnlineOnly={setOnlineOnly}/>
      </Space>
      <Space wrap>
        <Button loading={busy} onClick={()=>void run(refresh)}>刷新</Button>
        {canManageTags && <Button onClick={()=>setManagingTags(true)}>管理标签</Button>}
        <Button href="#authorize">客户端授权</Button>
      </Space>
    </div>
    {error && <Alert type="error" title={error} showIcon />}
    <Table<DeviceGroup> className="agent-device-table" rowKey="key" size="small" loading={busy} dataSource={devices}
      locale={{emptyText:empty}} pagination={{hideOnSinglePage:true}}
      columns={[
        {title:'设备（'+devices.length+'）',render:(_,group)=>summary(group)},
        {title:'最近活跃',width:114,render:(_,group)=><RecentActivity row={group.primary}/>},
        {title:'操作',width:156,render:(_,group)=>actions(group)},
      ]} />
    <div className="agent-device-mobile">
      <Spin spinning={busy}>
        {devices.length ? <ul className="agent-device-list">{devices.map(group=>
          <li key={group.key}>
            {summary(group,true)}
            {actions(group)}
          </li>)}</ul> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={busy ? '正在加载设备' : empty} />}
      </Spin>
    </div>
    <Drawer title={detail && deviceLabel(detail,detail.device)} open={Boolean(detail)} onClose={()=>setDetailKey(undefined)}>
      {detail && selected && <>
        <LoginPicker records={selected.records} selected={detail} disabled={busy} onSelect={setDetailKey}/>
        <Descriptions column={1} size="small" items={[
          {label:'用户',children:<MemberName person={detail} showEmail/>},
          {label:'客户端',children:detail.device+' · '+detail.pluginVersion},
          {label:'插件',children:names[detail.plugin]},
          {label:'实例识别号',children:<Typography.Text copyable>{detail.instanceId}</Typography.Text>},
          {label:'登录编号',children:<Typography.Text code title={detail.id} copyable={{text:detail.id}}>{detail.id.slice(0,8)}</Typography.Text>},
          {label:'登录状态',children:statuses[detail.status]+(detail.currentLogin?' · 当前登录':'')},
          ...((detail.plugin==='dsh' || detail.plugin==='va-harness' && detail.online!==undefined) && detail.status==='active'?[{label:'设备连接',children:<ConnectionStatus row={detail}/>}]:[]),
          {label:'登录时间',children:date(detail.createdAt)},
          {label:'最近活跃',children:date(detail.lastSeen)},
          ...(detail.tags?.length?[{label:'标签',children:detail.tags.map(tag=><AgentTagLabel key={tag.id} tag={tag}/>)}]:[]),
        ]}/>
        <div key={loginKey(detail)} className="agent-login-actions">
          {edit(detail)}
          {revoke(detail)}
        </div>
        {error && <Alert type="error" title={error} showIcon/>}
      </>}
    </Drawer>
    {editing && <AgentChatSettings workspaceId={workspaceId} target={editing} api={api} onClose={()=>setEditing(undefined)}/>}
    {managingTags && <AgentTagManager base={base} api={api} onClose={()=>setManagingTags(false)} onChange={()=>void run(refresh)}/>}
  </>
}
