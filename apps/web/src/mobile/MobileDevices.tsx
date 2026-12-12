import {deviceLabel} from '../components/device-label'
import {usePageVisible} from '../usePageVisible'
import {usePolling} from '../usePolling'
import { useNativeBack } from '@vacp/mobile-ui'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Alert, Button, Empty, Modal, Space, Typography } from 'antd'
import { ArrowLeftOutlined, ControlOutlined, EditOutlined, ReloadOutlined, RightOutlined } from '@ant-design/icons'
import { DeviceSummary } from './DeviceSummary'
import { MobileSheet } from './MobileSheet'
import { TeamHostSettings } from '../TeamHostSettings'
import { SwipeActions } from '../components/SwipeActions'
import { AgentDeviceViewSwitch, deviceIdentity, loginDevices, statuses, closeDevicePath, closeDeviceDescription,
  type AgentDeviceView, type PluginLogin } from '../AgentPluginLogins'
import { useWorkbench, type Api } from './transport'
import { ListSkeleton } from './RecentChats'
import { isAccessDenied } from './access-denied'
import {AgentChatSettings,type AgentChatTarget} from '../AgentChatSettings'
import {AgentTagLabel,AgentTagManager} from '../AgentTags'

type Device={id:string; groups:{id:string;name:string}[]; scopes:{id:string}[]}
const date=(value:string)=>new Date(value).toLocaleString('zh-CN')

export function AgentDevices({api,workspaceId,userId,open,webAuthorization,canManageTags,teamWorkspace}:{
  api:Api;workspaceId:string;userId:string;open:(device:string,view:AgentDeviceView)=>void;webAuthorization?:boolean;canManageTags?:boolean
  teamWorkspace?:string
}) {
  const visible=usePageVisible()
  const {pullRefresh}=useWorkbench()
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
  const [teamOpen,setTeamOpen]=useState(false)
  const [confirm,setConfirm]=useState<'revoke'|'close'>()
  const base='workspaces/'+workspaceId+'/agent-plugin-sessions'
  // React Activity reconnects effects on every tab return. Keep the selected
  // device when revisiting this workspace, including after opening its chats.
  const space=useRef(workspaceId)
  useEffect(()=>{
    if(space.current===workspaceId)return
    space.current=workspaceId
    setEditing(undefined);setDetail(undefined);setOpenActions(undefined);setManagingTags(false);setTeamOpen(false)
    setSessions([]);setOnline([]);setLoaded(false);setError('');setActionError('')
  },[workspaceId])
  useNativeBack('overlay',teamOpen,()=>setTeamOpen(false))
  useNativeBack('popup',managingTags,()=>setManagingTags(false))
  useNativeBack('popup',Boolean(openActions),()=>setOpenActions(undefined))
  usePolling(async signal => {
    const [grants,devices]=await Promise.allSettled([api<PluginLogin[]>(base+'?inventory=members'),api<Device[]>('dsh-conversations/devices')])
    if(signal.aborted)return
    if(grants.status==='fulfilled'){setSessions(grants.value);setLoaded(true)}
    else if(isAccessDenied(grants.reason)){
      setSessions([]);setLoaded(false);setDetail(undefined);setOpenActions(undefined)
      setEditing(undefined);setManagingTags(false);setConfirm(undefined);setActionError('')
    }
    if(devices.status==='fulfilled')setOnline(devices.value)
    else if(isAccessDenied(devices.reason))setOnline([])
    setError(grants.status==='rejected'?'无法刷新登录设备':devices.status==='rejected'?'无法刷新 Chat 连接':'')
  },{interval:15000,enabled:Boolean(workspaceId)&&visible,restartKey:revision+':'+pullRefresh})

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
  // A successful inventory refresh may also drop one device or its permissions.
  const canEdit=!editing || rows.some(row=>row.canEditChat && row.id===editing.id && row.instanceId===editing.instanceId)
  const canAct=!openActions || rows.some(row=>row.canEditChat && row.key===openActions)
  useLayoutEffect(()=>{
    if(detail && !selected)setDetail(undefined)
    if(!canEdit)setEditing(undefined)
    if(!canAct)setOpenActions(undefined)
  },[detail,selected?.key,canEdit,canAct])
  useEffect(()=>setConfirm(undefined),[selected?.key,selected?.canManage,selected?.status])
  useNativeBack('popup',!!confirm,()=>{if(!busy)setConfirm(undefined)})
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
    if(!selected?.canManage || selected.inventoryOnly || selected.status!=='active' || busy)return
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
  </header> : <>
    <div className="mw-heading">
      <h1>Agent 设备</h1>
      {teamWorkspace!==undefined && <Button type="text" icon={<ControlOutlined/>} onClick={()=>{setOpenActions(undefined);setTeamOpen(true)}}>Team 执行</Button>}
    </div>
    <div className="mw-toolbar">
      <AgentDeviceViewSwitch value={view} onChange={value=>{setDetail(undefined);setOpenActions(undefined);setView(value)}}/>
      <Button type="text" icon={<ReloadOutlined/>} aria-label="刷新设备" disabled={!workspaceId} onClick={()=>refresh(n=>n+1)}>刷新</Button>
    </div>
    {webAuthorization && <Space wrap className="mw-inline-actions">
      <Button type="text" href="#authorize">客户端授权</Button>
      {canManageTags && <Button type="text" onClick={()=>setManagingTags(true)}>管理标签</Button>}
    </Space>}
  </>}
    {error&&<Alert type="warning" title={error}/>}
    {selected ? <section className="mw-block mw-device-detail">
      {(selected.connected || selected.canEditChat) && <Space wrap className="mw-device-actions">
        {selected.connected && <Button type="primary" onClick={()=>open(selected.connected!.id,selected.userId===userId?'mine':'space')}>查看设备会话</Button>}
        {selected.canEditChat && <Button onClick={()=>editChat(selected)}>编辑 Chat 工作区</Button>}
      </Space>}
      <dl className="mw-device-info">
        <div><dt>用户</dt><dd>{[selected.nickname,selected.email].filter(Boolean).join(' · ')}</dd></div>
        <div><dt>客户端</dt><dd>{selected.device} · {selected.pluginVersion}</dd></div>
        {selected.plugin==='dsh' && <div><dt>设备连接</dt><dd>{selected.inventoryOnly?'未接入此空间':selected.online?'在线':'离线'}</dd></div>}
        <div><dt>登录状态</dt><dd>{statuses[selected.status]}</dd></div>
        <div className="mw-instance"><dt>实例识别号</dt><dd><Typography.Text copyable>{selected.instanceId}</Typography.Text></dd></div>
        <div><dt>登录时间</dt><dd>{date(selected.createdAt)}</dd></div>
        <div><dt>最近活跃</dt><dd>{date(selected.lastSeen)}</dd></div>
        {selected.plugin==='dsh' && <div><dt>当前空间 Chat</dt><dd>{selected.connected?'可用':'暂不可用'}</dd></div>}
        {!!selected.tags?.length && <div><dt>标签</dt><dd><Space wrap>{selected.tags.map(tag=><AgentTagLabel key={tag.id} tag={tag}/>)}</Space></dd></div>}
      </dl>
      {actionError && <Alert type="error" title={actionError}/>}
      {selected.canManage && <div className="mw-device-risk">
        {!selected.inventoryOnly && selected.status==='active' &&
          <Button type="text" danger disabled={busy} onClick={()=>setConfirm('revoke')}>退出此工作空间</Button>}
        <Button type="text" danger disabled={busy} onClick={()=>setConfirm('close')}>关闭记录</Button>
        <Modal open={!!confirm} title={confirm==='revoke'?'退出当前工作空间？':'关闭 Agent 记录？'}
          okText={confirm==='revoke'?'确认退出':'关闭记录'} okButtonProps={{danger:true}} cancelText="取消" confirmLoading={busy}
          onCancel={()=>{if(!busy)setConfirm(undefined)}} onOk={async()=>{
            if(!confirm || busy)return
            await (confirm==='revoke'?revoke():closeDevice())
            setConfirm(undefined)
          }}>
          {confirm==='revoke' && <strong>{deviceLabel(selected,selected.device)}</strong>}
          <p>{confirm==='revoke'?'同一登录下的所有实例都将失去此工作空间的访问权限。':closeDeviceDescription(selected)}</p>
        </Modal>
      </div>}
    </section> : <>
      {!!rows.length && <div className="mw-device-list">{rows.map(row=>{
        const label=deviceLabel(row,row.device)
        const device=<button type="button" className="mw-row" onClick={()=>{setOpenActions(undefined);setDetail(row.key);setActionError('')}}>
          <DeviceSummary option={deviceIdentity(row)}/>
          <RightOutlined aria-hidden/>
        </button>
        return <div className="mw-device-row" key={row.key}>{row.canEditChat
          ? <SwipeActions open={openActions===row.key} onToggle={open=>setOpenActions(current=>open?row.key:current===row.key?undefined:current)}
              actions={[{kind:'edit',label:'编辑 '+label+' 的 Chat 工作区',icon:EditOutlined,onSelect:()=>editChat(row)}]}>
              {device}
            </SwipeActions>
          : device}</div>
      })}</div>}
      {!workspaceId && <div className="mw-empty">加入工作空间后可查看 Agent 设备。</div>}
      {!!workspaceId && !loaded && !error && <ListSkeleton/>}
      {loaded&&!rows.length&&<Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={view==='mine'?'暂无自己的 Agent 登录设备':'暂无可见的 Agent 登录设备'}/>}</>}
    {editing && <AgentChatSettings key={base+'/'+editing.instanceId} workspaceId={workspaceId} target={editing}
      api={api} onClose={()=>setEditing(undefined)} onSave={()=>refresh(n=>n+1)}/>}
    {managingTags && canManageTags && <AgentTagManager base={base} api={api} onClose={()=>setManagingTags(false)} onChange={()=>refresh(n=>n+1)}/>}
    {teamWorkspace!==undefined && <MobileSheet title="Team 执行" open={teamOpen} onClose={()=>setTeamOpen(false)}>
      <TeamHostSettings compact workspaceId={workspaceId} workspaceName={teamWorkspace} api={api}/>
    </MobileSheet>}
  </>
}
