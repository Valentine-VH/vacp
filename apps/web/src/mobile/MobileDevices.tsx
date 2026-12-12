import {deviceLabel} from '../components/device-label'
import {usePageVisible} from '../usePageVisible'
import {usePolling} from '../usePolling'
import { useNativeBack } from '@vacp/mobile-ui'
import { useEffect, useState } from 'react'
import { Alert, Button, Empty, Popconfirm, Space, Typography } from 'antd'
import { ArrowLeftOutlined, EditOutlined, RightOutlined } from '@ant-design/icons'
import { IdentityOptionRow } from '../components/IdentitySelect'
import { SwipeActions } from '../components/SwipeActions'
import { AgentDeviceViewSwitch, deviceIdentity, loginDevices, statuses, closeDevicePath, closeDeviceDescription,
  type AgentDeviceView, type PluginLogin } from '../AgentPluginLogins'
import type { Api } from './transport'
import {AgentChatSettings,type AgentChatTarget} from '../AgentChatSettings'
import {AgentTagLabel,AgentTagManager} from '../AgentTags'

type Device={id:string; groups:{id:string;name:string}[]; scopes:{id:string}[]}
const date=(value:string)=>new Date(value).toLocaleString('zh-CN')

export function AgentDevices({api,workspaceId,userId,open,webAuthorization,canManageTags}:{
  api:Api;workspaceId:string;userId:string;open:(device:string,view:AgentDeviceView)=>void;webAuthorization?:boolean;canManageTags?:boolean
}) {
  const visible=usePageVisible()
  const [online,setOnline]=useState<Device[]>([])
  const [sessions,setSessions]=useState<PluginLogin[]>([])
  const [error,setError]=useState('')
  const [actionError,setActionError]=useState('')
  const [busy,setBusy]=useState(false)
  const [detail,setDetail]=useState<string>()
  const [openActions,setOpenActions]=useState<string>()
  const [view,setView]=useState<AgentDeviceView>('space')
  const [loaded,setLoaded]=useState(false)
  const [revision,refresh]=useState(0)
  const [editing,setEditing]=useState<AgentChatTarget>()
  const [managingTags,setManagingTags]=useState(false)
  const base='workspaces/'+workspaceId+'/agent-plugin-sessions'
  useEffect(()=>{setEditing(undefined);setDetail(undefined);setOpenActions(undefined);setManagingTags(false)},[workspaceId])
  useNativeBack('popup',managingTags,()=>setManagingTags(false))
  useNativeBack('popup',Boolean(openActions),()=>setOpenActions(undefined))
  usePolling(async signal => {
    const [grants,devices]=await Promise.allSettled([api<PluginLogin[]>(base+'?inventory=members'),api<Device[]>('dsh-conversations/devices')])
    if(signal.aborted)return
    if(grants.status==='fulfilled'){setSessions(grants.value);setLoaded(true)}
    if(devices.status==='fulfilled')setOnline(devices.value)
    setError(grants.status==='rejected'?'无法刷新登录设备':devices.status==='rejected'?'无法刷新 Chat 连接':'')
  },{interval:15000,enabled:Boolean(workspaceId)&&visible,restartKey:revision})

  const rows=loginDevices(sessions.filter(row=>view==='space' || row.userId===userId)).map(row=>{
    const routeId=row.instanceId===row.id?row.id:row.id+'~'+row.instanceId
    const device=row.status==='active' && row.plugin==='dsh' ? online.find(d=>d.id===routeId) : undefined
    const connected=device?.scopes.some(scope=>scope.id===workspaceId)?device:undefined
    return {...row,key:row.id+'/'+row.instanceId,connected}
  })
  const selected=rows.find(row=>row.key===detail)
  function editChat(row:typeof rows[number]) {
    setEditing({id:row.id,instanceId:row.instanceId,label:deviceLabel(row,row.device)})
  }
  useNativeBack('detail',Boolean(selected),()=>setDetail(undefined))
  async function closeDevice(){
    if(!selected || !selected.canManage || busy)return
    setBusy(true);setActionError('')
    try {
      await api(closeDevicePath(base,selected),'DELETE')
      setDetail(undefined);refresh(n=>n+1)
    }catch(e){setActionError(e instanceof Error?e.message:'关闭记录失败')}
    finally{setBusy(false)}
  }
  async function revoke(){
    if(!selected || busy)return
    setBusy(true);setActionError('')
    try {
      await api(base+'/'+selected.id,'DELETE')
      setSessions(current=>current.map(s=>s.id===selected.id?{...s,status:'revoked'}:s))
      refresh(n=>n+1)
    }catch(e){setActionError(e instanceof Error?e.message:'撤销访问失败')}
    finally{setBusy(false)}
  }

  return <>{selected ? <header className="dsh-mobile-agent-heading">
    <Button type="text" size="large" icon={<ArrowLeftOutlined/>} aria-label="返回设备列表" onClick={()=>setDetail(undefined)}/>
    <div><h1>{deviceLabel(selected,selected.device)}</h1><small>{selected.device} · {selected.instanceId.slice(0,8)}</small></div>
  </header> : <div className="mw-title"><h1>Agent 设备</h1></div>}
    {webAuthorization && !selected && <Space wrap><Button href="#authorize">客户端授权</Button>
      {canManageTags && <Button onClick={()=>setManagingTags(true)}>管理标签</Button>}
    </Space>}
    {error&&<Alert type="warning" title={error}/>}
    {selected ? <section className="mw-block">
      {(selected.connected || selected.canEditChat) && <Space wrap className="mw-device-actions">
        {selected.connected && <Button type="primary" onClick={()=>open(selected.connected!.id,selected.userId===userId?'mine':'space')}>查看设备会话</Button>}
        {selected.canEditChat && <Button onClick={()=>editChat(selected)}>编辑 Chat 工作区</Button>}
      </Space>}
      <dl className="dsh-stat-details">
        <div><dt>用户</dt><dd>{[selected.nickname,selected.email].filter(Boolean).join(' · ')}</dd></div>
        <div><dt>客户端</dt><dd>{selected.device} · {selected.pluginVersion}</dd></div>
        {selected.plugin==='dsh' && <div><dt>设备连接</dt><dd>{selected.inventoryOnly?'未接入此空间':selected.online?'在线':'离线'}</dd></div>}
        <div><dt>登录状态</dt><dd>{statuses[selected.status]}</dd></div>
        <div><dt>实例识别号</dt><dd style={{overflowWrap:'anywhere'}}><Typography.Text code copyable>{selected.instanceId}</Typography.Text></dd></div>
        <div><dt>登录时间</dt><dd>{date(selected.createdAt)}</dd></div>
        <div><dt>最近活跃</dt><dd>{date(selected.lastSeen)}</dd></div>
        {selected.plugin==='dsh' && <div><dt>当前空间 Chat</dt><dd>{selected.connected?'可用':'暂不可用'}</dd></div>}
        {!!selected.tags?.length && <div><dt>标签</dt><dd><Space wrap>{selected.tags.map(tag=><AgentTagLabel key={tag.id} tag={tag}/>)}</Space></dd></div>}
      </dl>
      {actionError && <Alert type="error" title={actionError}/>}
      {selected.canManage && !selected.inventoryOnly && selected.status==='active' && <Popconfirm title="退出当前工作空间？" description="同一登录下的所有实例都将失去此工作空间的访问权限。"
        okText="确认退出" cancelText="取消" onConfirm={revoke}><Button danger loading={busy}>退出此工作空间</Button></Popconfirm>}
      {selected.canManage && <Popconfirm title="关闭 Agent 记录？" description={closeDeviceDescription(selected)}
        okText="关闭记录" cancelText="取消" onConfirm={closeDevice}><Button danger loading={busy}>关闭记录</Button></Popconfirm>}
    </section> : <>
      <AgentDeviceViewSwitch value={view} onChange={value=>{setDetail(undefined);setOpenActions(undefined);setView(value)}}/>
      {rows.map(row=>{
        const label=deviceLabel(row,row.device)
        const device=<button type="button" className="mw-row" onClick={()=>{setOpenActions(undefined);setDetail(row.key);setActionError('')}}>
          <IdentityOptionRow option={deviceIdentity(row)} statusAtEnd/>
          <RightOutlined aria-hidden/>
        </button>
        return <div className="mw-device-row" key={row.key}>{row.canEditChat
          ? <SwipeActions open={openActions===row.key} onToggle={open=>setOpenActions(current=>open?row.key:current===row.key?undefined:current)}
              actions={[{kind:'edit',label:'编辑 '+label+' 的 Chat 工作区',icon:EditOutlined,onSelect:()=>editChat(row)}]}>
              {device}
            </SwipeActions>
          : device}</div>
      })}
      {loaded&&!rows.length&&<Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={view==='mine'?'暂无自己的 Agent 登录设备':'暂无可见的 Agent 登录设备'}/>}</>}
    {editing && <AgentChatSettings key={base+'/'+editing.instanceId} workspaceId={workspaceId} target={editing}
      api={api} onClose={()=>setEditing(undefined)} onSave={()=>refresh(n=>n+1)}/>}
    {managingTags && canManageTags && <AgentTagManager base={base} api={api} onClose={()=>setManagingTags(false)} onChange={()=>refresh(n=>n+1)}/>}
  </>
}
