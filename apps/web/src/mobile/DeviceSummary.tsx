import { DesktopOutlined, MessageOutlined } from '@ant-design/icons'
import { AgentTagLabel } from '../AgentTags'
import type { IdentityOption } from '../components/IdentitySelect'

export function DeviceSummary({option, chat=false}:{option:IdentityOption; chat?:boolean}) {
  const {name,label,detail,owner,instance,online,tags}=option
  const status=option.status ?? (online===undefined ? undefined : online?'在线':'离线')
  const Icon=chat ? MessageOutlined : DesktopOutlined
  return <span className="mw-device-summary" title={[name,instance,detail,status].filter(Boolean).join(' · ')}>
    <span className="mw-conversation-icon"><Icon aria-hidden/></span>
    <span className="mw-device-name">
      <strong>{name || label}</strong>
      {instance && <code>{instance.slice(0,8)}</code>}
    </span>
    <small>
      <span>{owner || detail}</span>
      {status && <span className="mw-device-status" data-state={online?'online':option.disabled?'restricted':'neutral'}>{status}</span>}
    </small>
    {!!tags?.length && <span className="mw-device-tags">{tags.map(tag=><AgentTagLabel key={tag.id} tag={tag}/>)}</span>}
  </span>
}
