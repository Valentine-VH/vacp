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
  detail?:string
  device?:string
  online?:boolean
  disabled?:boolean
  tags?:AgentTag[]
}

type AgentIdentity = {
  id:string; name:string; hostName?:string|null; serviceAlias?:string|null
  instanceId?:string|null; email?:string|null; memberName?:string|null
  client:string; online?:boolean; tags?:AgentTag[]
}

export function agentOption(agent:AgentIdentity):IdentityOption {
  const device = deviceLabel(agent,agent.name)
  const name = agent.memberName || device
  const instance = agent.instanceId || undefined
  return {
    value:agent.id,kind:'agent',name,instance,online:agent.online,tags:agent.tags,
    label:[name,instance?.slice(0,8)].filter(Boolean).join(' · '),
    device:device!==name ? device : undefined,
    detail:[agent.email,agent.client].filter(Boolean).join(' · '),
  }
}

export function IdentityOptionRow({option,prefix,suffix}:{option:IdentityOption;prefix?:string;suffix?:string}) {
  const {name,label,instance,device,detail,online}=option
  const status=online===undefined ? undefined : online?'在线':'离线'
  return <span className="identity-option" title={[prefix,name??label,device,instance,detail,status,suffix].filter(Boolean).join(' · ')}>
    {option.kind==='agent'?<LaptopOutlined aria-hidden/>:<UserOutlined aria-hidden/>}
    <span className="identity-option-content">
      <span className="identity-option-heading"><strong>{prefix}{name??label}</strong>{instance && <code>{instance.slice(0,8)}</code>}</span>
      {device && <span className="identity-option-detail">{device}</span>}
      <span className="identity-option-meta">
        {detail && <span className="identity-option-detail">{detail}</span>}
        {status && <span className="identity-option-status" data-online={online}>{status}</span>}
        {suffix && <span className="identity-option-detail">{suffix}</span>}
      </span>
      {!!option.tags?.length && <span className="identity-option-meta">{option.tags.map(tag=><AgentTagLabel key={tag.id} tag={tag}/>)}</span>}
    </span>
  </span>
}

export function IdentitySelect<Value=string>({searchable=true,...props}:SelectProps<Value,IdentityOption> & {searchable?:boolean}) {
  return <Select<Value,IdentityOption> classNames={{popup:{root:'identity-select-popup'}}} {...props}
    autoComplete="off"
    showSearch={searchable && {filterOption:(query,option)=>[option?.name,option?.label,option?.detail,option?.device,option?.instance,...(option?.tags??[]).map(tag=>tag.name)]
      .some(text=>text?.toLowerCase().includes(query.trim().toLowerCase()))}}
    optionRender={({data})=><IdentityOptionRow option={data}/>}/>
}
