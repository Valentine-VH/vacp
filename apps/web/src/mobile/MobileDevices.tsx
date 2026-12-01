import {usePageVisible} from '../usePageVisible'
import { useNativeBack } from '@vacp/mobile-ui'
import { useEffect, useState } from 'react'
import { Alert, Button, Empty, Popconfirm, Tag, Typography } from 'antd'
import { LaptopOutlined, RightOutlined } from '@ant-design/icons'
import { loginDevices, statuses, type PluginLogin } from '../AgentPluginLogins'
import type { Api } from './transport'

type Device={id:string; groups:{id:string;name:string}[]; scopes:{id:string}[]}
const date=(value:string)=>new Date(value).toLocaleString('zh-CN')

export function AgentDevices({api,workspaceId,open,webAuthorization}:{api:Api;workspaceId:string;open:(device:string)=>void;webAuthorization?:boolean}) {
  const visible=usePageVisible()
  const [online,setOnline]=useState<Device[]>([])
  const [sessions,setSessions]=useState<PluginLogin[]>([])
  const [error,setError]=useState('')
  const [actionError,setActionError]=useState('')
  const [busy,setBusy]=useState(false)
  const [detail,setDetail]=useState<string>()
  const [loaded,setLoaded]=useState(false)
  const [revision,refresh]=useState(0)
  const base='workspaces/'+workspaceId+'/agent-plugin-sessions'
  useEffect(()=>{
    if(!workspaceId || !visible)return
    let live=true,timer:ReturnType<typeof setTimeout>
    async function poll(){
      const [grants,devices]=await Promise.allSettled([api<PluginLogin[]>(base),api<Device[]>('dsh-conversations/devices')])
      if(!live)return
      if(grants.status==='fulfilled'){setSessions(grants.value);setLoaded(true)}
      setOnline(devices.status==='fulfilled'?devices.value:[])
      setError(grants.status==='rejected'?'无法刷新登录设备':devices.status==='rejected'?'无法刷新 Chat 连接':'')
      timer=setTimeout(poll,15000)
    }
    void poll()
    return ()=>{live=false;clearTimeout(timer)}
  },[api,base,workspaceId,revision,visible])

  const rows=loginDevices(sessions).map(row=>{
    const routeId=row.instanceId===row.id?row.id:row.id+'~'+row.instanceId
    const device=row.status==='active' && row.plugin==='dsh' ? online.find(d=>d.id===routeId) : undefined
    const connected=device?.scopes.some(scope=>scope.id===workspaceId)?device:undefined
    return {...row,key:row.id+'/'+row.instanceId,connected}
  })
  const selected=rows.find(row=>row.key===detail)
  useNativeBack('detail',Boolean(selected),()=>setDetail(undefined))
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

  return <><div className="mw-title"><h1>{selected?'设备详情':'Agent 设备'}</h1></div>
    {webAuthorization && !selected && <Button href="#authorize">客户端授权</Button>}
    {error&&<Alert type="warning" title={error}/>}
    {selected ? <section className="mw-block"><Button type="text" onClick={()=>setDetail(undefined)}>‹ 设备列表</Button>
      <h2>{selected.hostName || selected.device}</h2>
      <dl className="dsh-stat-details">
        <div><dt>账号</dt><dd>{selected.email}</dd></div>
        <div><dt>客户端</dt><dd>{selected.device} · {selected.pluginVersion}</dd></div>
        <div><dt>登录状态</dt><dd>{statuses[selected.status]}</dd></div>
        <div><dt>实例识别号</dt><dd style={{overflowWrap:'anywhere'}}><Typography.Text code copyable>{selected.instanceId}</Typography.Text></dd></div>
        <div><dt>登录时间</dt><dd>{date(selected.createdAt)}</dd></div>
        <div><dt>最近活跃</dt><dd>{date(selected.lastSeen)}</dd></div>
        {selected.plugin==='dsh' && <div><dt>当前空间 Chat</dt><dd>{selected.connected?'在线 · 已授权':'暂无可用连接'}</dd></div>}
      </dl>
      {selected.connected && <p><Button onClick={()=>open(selected.connected!.id)}>查看设备会话</Button></p>}
      {actionError && <Alert type="error" title={actionError}/>}
      {selected.status==='active' && <Popconfirm title="退出当前工作空间？" description="同一登录下的所有实例都将失去此工作空间的访问权限。"
        okText="确认退出" cancelText="取消" onConfirm={revoke}><Button danger loading={busy}>退出此工作空间</Button></Popconfirm>}
    </section> : <>
      <div className="mw-section"><h2>已登录设备</h2><small>{rows.filter(row=>row.connected).length} 台 Chat 可用</small></div>
      {rows.map(row=><button type="button" className="mw-row" key={row.key} onClick={()=>{setDetail(row.key);setActionError('')}}>
        <LaptopOutlined/><span><strong>{row.hostName || row.device}</strong><small>{row.email}</small><small>{row.device} · {row.instanceId.slice(0,8)}{row.connected?' · Chat 在线':''}</small></span>
        <Tag color={row.status==='active'?'green':undefined}>{statuses[row.status]}</Tag><RightOutlined/></button>)}
      {loaded&&!rows.length&&<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无可见的 Agent 登录设备"/>}</>}
  </>
}
