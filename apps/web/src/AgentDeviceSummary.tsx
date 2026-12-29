import {MemberName} from './components/MemberName'
import { Checkbox, Input, Tag } from 'antd'
import type { ReactNode } from 'react'
import { CodeSandboxOutlined, SearchOutlined } from '@ant-design/icons'
import {AgentLogo} from './AgentLogo'
import { deviceStatus, isOnline, loginKey, names, type DeviceGroup, type DeviceRow, type Plugin } from './agent-devices'
import {chatSource} from './chat-agents'
import {deviceLabel} from './components/device-label'
import './agent-devices.css'

export const date=(value:string)=>new Date(value).toLocaleString('zh-CN')

export function RecentActivity({row}:{row:DeviceRow}) {
  const time=new Date(row.lastSeen)
  const minutes=Math.floor((Date.now()-time.getTime())/60000)
  const label=minutes<1?'刚刚':minutes<60?minutes+' 分钟前':minutes<1440?Math.floor(minutes/60)+' 小时前':
    time.toLocaleDateString('zh-CN',{year:time.getFullYear()===new Date().getFullYear()?undefined:'numeric',month:'short',day:'numeric'})
  return <time title={date(row.lastSeen)} dateTime={row.lastSeen}>{label}</time>
}

export function DeviceSearch({query,onQuery,onlineOnly,onOnlineOnly}:{
  query:string;onQuery:(value:string)=>void;onlineOnly:boolean;onOnlineOnly:(value:boolean)=>void
}) {
  return <div className="agent-directory-search">
    <Input aria-label="搜索设备" placeholder="来源、别名、主机、标签或 ID" prefix={<SearchOutlined/>}
      value={query} allowClear onChange={event=>onQuery(event.target.value)}/>
    <Checkbox checked={onlineOnly} onChange={event=>onOnlineOnly(event.target.checked)}>仅在线</Checkbox>
  </div>
}

export function ConnectionStatus({row}:{row:DeviceRow}) {
  return <span className="agent-connection" data-online={isOnline(row)}>{deviceStatus(row)}</span>
}

export function AgentSource({plugin='dsh',compact=false}:{plugin?:Plugin;compact?:boolean}) {
  const label=plugin==='opencode'?'OpenCode':chatSource(plugin)
  return <span className="agent-source" data-plugin={plugin} data-compact={compact}
    title={names[plugin]} role="img" aria-label={'来源 '+label}>
    {plugin==='opencode' ? !compact && <CodeSandboxOutlined aria-hidden/> : <AgentLogo plugin={plugin} size={compact?16:24}/>}
    <span>{label}</span>
  </span>
}

export function AgentDeviceSummary({group,showOwner,compact=false}:{
  group:DeviceGroup;showOwner:boolean;compact?:boolean
}) {
  const {primary:row,records,local}=group
  const title=row.serviceAlias || row.hostName || row.device
  return <DeviceIdentity plugin={row.plugin} title={title} hostName={row.hostName} instance={row.instanceId} tags={row.tags}
    local={local} status={<ConnectionStatus row={row}/>}>
    {showOwner && <MemberName person={row}/>}
    {records.length>1 && <b>{records.length} 条登录</b>}
    {compact && <RecentActivity row={row}/>}
  </DeviceIdentity>
}

export function DeviceIdentity({plugin,title,hostName,instance,instanceLabel,tags,local,status,children}:{
  plugin:Plugin;title:string;hostName?:string;instance:string;instanceLabel?:string;tags?:DeviceRow['tags'];local:boolean;status:ReactNode;children:ReactNode
}) {
  return <span className="agent-directory-summary" data-local={local}>
    <AgentSource plugin={plugin}/>
    <span className="agent-directory-body">
      <span className="agent-directory-name">
        <strong>{title}</strong>
        {local && <Tag color="blue">本机</Tag>}
        {status}
        {tags?.map(tag=><span key={tag.id} className="agent-directory-tag" style={{borderInlineStartColor:tag.color}}>{tag.name}</span>)}
      </span>
      <span className="agent-directory-meta">
        {hostName && hostName!==title && <span>{hostName}</span>}
        <code title={instance}>#{instanceLabel??instance.slice(0,8)}</code>
        {children}
      </span>
    </span>
  </span>
}

export function LoginPicker({records,selected,onSelect,disabled}:{
  records:DeviceRow[];selected:DeviceRow;onSelect:(key:string)=>void;disabled:boolean
}) {
  if(records.length<2)return null
  return <div className="agent-login-picker" role="group" aria-label="登录记录">
    <strong>登录记录（{records.length}）</strong>
    {records.map(row=><button type="button" key={loginKey(row)} disabled={disabled}
      aria-pressed={loginKey(row)===loginKey(selected)} onClick={()=>onSelect(loginKey(row))}>
      <span><ConnectionStatus row={row}/>{row.currentLogin && <Tag color="blue">当前登录</Tag>}<code>{row.id.slice(0,8)}</code></span>
      {deviceLabel(row,row.device)!==deviceLabel(selected,selected.device) && <span>{deviceLabel(row,row.device)}</span>}
      <span>最近活跃 {date(row.lastSeen)}</span>
    </button>)}
  </div>
}
