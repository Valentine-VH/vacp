import { useEffect, useState } from 'react'
import { Alert, Button, Empty, Tag, Typography } from 'antd'
import { LaptopOutlined, RightOutlined } from '@ant-design/icons'
import { PetCompanion } from '@vacp/mobile-ui'
import type { Api } from './transport'
type Device={id:string; name:string; hostName?:string; instanceId?:string; pluginVersion?:string; lastSeen?:string; groups:{id:string;name:string}[]; scopes:{id:string}[]}
type Session={id:string;plugin:'dsh'|'opencode';device:string;pluginVersion:string;status:string;lastSeen:string;instances?:{id:string;hostName:string;lastSeen:string;pluginVersion:string}[]}
export function AgentDevices({api,workspaceId,open,webAuthorization}:{api:Api;workspaceId:string;open:(device:string)=>void;webAuthorization?:boolean}) {
  const [online,setOnline]=useState<Device[]>([])
  const [sessions,setSessions]=useState<Session[]>([])
  const [error,setError]=useState('')
  const [detail,setDetail]=useState<string>()
  const [loaded,setLoaded]=useState(false)
  useEffect(()=>{
    let live=true,timer:ReturnType<typeof setTimeout>
    async function refresh(){
      try {
        const [devices,grants]=await Promise.all([api<Device[]>('dsh-conversations/devices'),workspaceId?api<Session[]>('workspaces/'+workspaceId+'/agent-plugin-sessions'):Promise.resolve([])])
        if(live){setOnline(devices);setSessions(grants);setError('');setLoaded(true)}
      } catch(e){if(live)setError(e instanceof Error?e.message:'无法读取设备')}
      if(live)timer=setTimeout(refresh,3000)
    }
    void refresh()
    return ()=>{live=false;clearTimeout(timer)}
  },[api,workspaceId])
  const isAuthorized=(device:Device)=>device.scopes.some(scope=>scope.id===(workspaceId||'default'))
  const available=online.filter(isAuthorized)
  const rows=sessions.flatMap(s=>(s.instances?.length?s.instances:[{id:s.id,hostName:s.device,pluginVersion:s.pluginVersion,lastSeen:s.lastSeen}]).map(instance=>{
    const device=s.status==='active' ? online.find(d=>d.id===s.id+'~'+instance.id || d.id===s.id) : undefined
    const connected=device && isAuthorized(device) ? device : undefined
    return {id:s.id+'/'+instance.id,instance:instance.id,name:instance.hostName||s.device,version:connected?.pluginVersion??instance.pluginVersion,lastSeen:connected?.lastSeen??instance.lastSeen,
      agent:s.plugin==='dsh'?'DSH Desktop':'OpenCode',grant:s.status,known:s.plugin==='dsh',connected,unauthorized:!!device&&!connected}
  }))
  for(const d of available)if(!rows.some(r=>r.connected?.id===d.id))rows.push({id:d.id,instance:d.instanceId??d.id,
    name:d.hostName||d.name,version:d.pluginVersion??'',lastSeen:d.lastSeen??'',agent:d.name,grant:'active',known:true,connected:d,unauthorized:false})
  const selected=rows.find(r=>r.id===detail)
  const status=(row:typeof rows[number])=>row.grant==='revoked'?'已撤销':row.grant==='expired'?'已过期':
    row.connected?'在线':row.unauthorized?'当前空间未授权':row.known?'离线':'未上报实时连接'
  return <><div className="mw-title"><h1>{selected?'设备详情':'我的设备'}</h1><PetCompanion/></div>
    {webAuthorization && !selected && <Button href="#authorize">客户端授权</Button>}
    {error&&<Alert type="warning" title={error}/>}
    {selected ? <section className="mw-block"><Button type="text" onClick={()=>setDetail(undefined)}>‹ 设备列表</Button>
      <h2>{selected.name}</h2><p>{selected.agent} · {status(selected)}</p><p>实例识别号 <Typography.Text code copyable={{text:selected.instance}}>{selected.instance}</Typography.Text></p>
      {selected.version&&<p>插件版本 {selected.version}</p>}{selected.lastSeen&&<p>最近活跃 {new Date(selected.lastSeen).toLocaleString('zh-CN')}</p>}
      {selected.unauthorized && <Alert type="warning" title="请在 DSH 插件的「Chat 授权」中授权当前工作空间。"/>}
      {!selected.connected && !selected.unauthorized && selected.known && selected.grant==='active' &&
        <Alert type="info" title="请启动 DSH，检查 VACP 登录和服务连接。如果刚换证，请在插件中核对证书指纹。"/>}
      <p>{selected.connected?.groups.map(g=>g.name).join('、')}</p><Button type="primary" disabled={!selected.connected}
        onClick={()=>selected.connected&&open(selected.connected.id)}>查看设备会话</Button></section> :
      <><div className="mw-section"><h2>已登录设备</h2><small>{available.length} 台已授权在线</small></div>
      {rows.map(row=><button type="button" className="mw-row" key={row.id} onClick={()=>setDetail(row.id)}>
        <LaptopOutlined/><span><strong>{row.name}</strong><small>{row.agent} · {row.instance.slice(0,8)} · {row.grant==='active'?'已登录':row.grant==='revoked'?'已撤销':'已过期'}</small></span>
        <Tag color={row.connected?'green':undefined}>{status(row)}</Tag><RightOutlined/></button>)}
      {loaded&&!rows.length&&<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无已登录的 Agent 客户端"/>}</>}
  </>
}
