import { LaptopOutlined, UserOutlined } from '@ant-design/icons'
import { Select, type SelectProps } from 'antd'
import { deviceLabel } from './device-label'
import {AgentTagLabel,type AgentTag} from '../AgentTags'
import './identity-select.css'

export type IdentityOption = {
  value:string
  label:string
  kind:'human'|'agent'
  name?:string
  instance?:string
  owner?:string
  detail?:string
  device?:string
  online?:boolean
  status?:string
  disabled?:boolean
  tags?:AgentTag[]
}

type AgentIdentity = {
  id:string; name:string; hostName?:string|null; serviceAlias?:string|null
  instanceId?:string|null; email?:string|null; memberName?:string|null;nickname?:string|null
  client:string; online?:boolean; status?:string; tags?:AgentTag[]
}

export function agentOption(agent:AgentIdentity):IdentityOption {
  const name = deviceLabel(agent,agent.name)
  const instance = agent.instanceId || undefined
  return {
    value:agent.id,kind:'agent',name,instance,online:agent.online,status:agent.status,tags:agent.tags,
    label:[name,instance?.slice(0,8)].filter(Boolean).join(' · '),
    owner:agent.nickname?.trim() || agent.memberName || agent.email || undefined,
    detail:[agent.nickname?.trim() || agent.memberName || agent.email,agent.client].filter(Boolean).join(' · '),
  }
}

export function IdentityOptionRow({option,prefix,suffix,statusAtEnd=false}:{
  option:IdentityOption;prefix?:string;suffix?:string;statusAtEnd?:boolean
}) {
  const {name,label,instance,device,detail,online}=option
  const status=option.status ?? (online===undefined ? undefined : online?'在线':'离线')
  const statusLabel=status && <span className="identity-option-status" data-online={online}>{status}</span>
  return <span className="identity-option" title={[prefix,name??label,device,instance,detail,status,suffix].filter(Boolean).join(' · ')}>
    {option.kind==='agent'?<LaptopOutlined aria-hidden/>:<UserOutlined aria-hidden/>}
    <span className="identity-option-content">
      <span className="identity-option-heading"><strong>{prefix}{name??label}</strong>{instance && <code>{instance.slice(0,8)}</code>}</span>
      {device && <span className="identity-option-detail">{device}</span>}
      <span className="identity-option-meta">
        {detail && <span className="identity-option-detail">{option.owner && <UserOutlined aria-hidden/>} {detail}</span>}
        {!statusAtEnd && statusLabel}
        {suffix && <span className="identity-option-detail">{suffix}</span>}
      </span>
      {!!option.tags?.length && <span className="identity-option-meta">{option.tags.map(tag=><AgentTagLabel key={tag.id} tag={tag}/>)}</span>}
    </span>
    {statusAtEnd && statusLabel}
  </span>
}

export function IdentitySelect<Value=string>({searchable=true,...props}:SelectProps<Value,IdentityOption> & {searchable?:boolean}) {
  return <Select<Value,IdentityOption> classNames={{popup:{root:'identity-select-popup'}}} {...props}
    autoComplete="off"
    showSearch={searchable && {filterOption:(query,option)=>[option?.name,option?.label,option?.detail,option?.device,option?.instance,...(option?.tags??[]).map(tag=>tag.name)]
      .some(text=>text?.toLowerCase().includes(query.trim().toLowerCase()))}}
    optionRender={({data})=><IdentityOptionRow option={data}/>}/>
}
