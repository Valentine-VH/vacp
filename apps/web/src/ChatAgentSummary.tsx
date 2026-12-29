import {MemberName} from './components/MemberName'
import {useRef,useState,type ComponentRef} from 'react'
import {Button,Input,Modal} from 'antd'
import {CheckOutlined,CopyOutlined,EyeOutlined,InfoCircleOutlined} from '@ant-design/icons'
import {useNativeBack} from '@vacp/mobile-ui'
import {AgentSource,DeviceIdentity} from './AgentDeviceSummary'
import {names} from './agent-devices'
import {matchedWorkspaces,type ChatAgentOption} from './chat-agents'
import {useWorkbench} from './mobile/transport'

function ChatAvailability({option}:{option:ChatAgentOption}) {
  if(option.readOnly)return <span className="agent-connection" data-readonly="true"><EyeOutlined aria-hidden/>{option.status}</span>
  return <span className="agent-connection" data-online={option.ready} data-restricted={option.disabled}>{option.status}</span>
}

export function ChatAgentSummary({option,showOwner,query='',marker}:{option:ChatAgentOption;showOwner:boolean;query?:string;marker?:string}) {
  const {agent,displayName,instance,instanceLabel,login,local,ready,loginCount}=option
  const workspaceNames=matchedWorkspaces(option,query)
  const workspaceLabel=workspaceNames.length
    ? workspaceNames.slice(0,2).join('、')+(workspaceNames.length>2?' 等 '+workspaceNames.length+' 个工作区':'')
    : agent.groups.length+' 个工作区'
  return <DeviceIdentity plugin={agent.plugin??'dsh'} title={displayName} hostName={agent.hostName} instance={instance} instanceLabel={instanceLabel} local={local} tags={agent.tags}
    status={<><ChatAvailability option={option}/>{marker && <span className="dsh-agent-marker">{marker}</span>}</>}>
    {showOwner && <MemberName person={agent}/>}
    {login ? <b title={agent.id}>{agent.currentInstance?'控制台登录':'登录'} {login}</b> : loginCount>1 && <span>{loginCount} 条登录</span>}
    {ready && <span className="dsh-agent-workspaces" title={agent.groups.map(group=>group.name).join('、')}>{workspaceLabel}</span>}
  </DeviceIdentity>
}

export function ChatAgentHint({option}:{option:ChatAgentOption}) {
  return <small className="dsh-agent-hint"><AgentSource plugin={option.agent.plugin} compact/>{option.local && <b>本机</b>}<code title={option.label}>{option.shortId}</code><ChatAvailability option={option}/></small>
}

export function unavailableReason(option:ChatAgentOption) {
  if(option.ready)return
  if(option.agent.plugin==='va-harness')return '请保持 VAH 在线，在「VACP 账号 → 对话同步」选择要同步的工作区。'
  if(option.agent.online===false)return '此设备的 Chat 通道未连接。请在设备上确认 DSH 正在运行，等待通道重新连接。'
  if(!option.agent.supportsGroups)return '请更新此设备的 VACP 插件，启用 DSH 工作区共享。'
  return '请在此设备的 DSH「VACP → Chat / Team 授权」中共享工作区。'
}

function InstanceId({value}:{value:string}) {
  const field=useRef<ComponentRef<typeof Input.TextArea>>(null)
  const [notice,setNotice]=useState('')
  async function copy(){
    try {
      if(navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value)
        setNotice('已复制')
        return
      }
    } catch { /* Clipboard permission may be denied even on a secure origin. */ }
    const input=field.current
    if(!input)return
    input.focus({cursor:'all',preventScroll:true})
    try {
      if(document.execCommand?.('copy')){setNotice('已复制');return}
    } catch { /* Keep the full ID selected for manual copy. */ }
    setNotice('已选中，请手动复制')
  }
  return <>
    <div className="dsh-agent-copy">
      <Input.TextArea ref={field} value={value} aria-label="完整实例 ID" variant="borderless" autoSize readOnly
        onFocus={e=>e.target.select()}/>
      <Button type="text" aria-label="复制实例 ID" icon={notice==='已复制'?<CheckOutlined/>:<CopyOutlined/>} onClick={()=>void copy()}/>
    </div>
    {notice && <small role="status">{notice}</small>}
  </>
}

export function ChatAgentDetails({option,onClose}:{option:ChatAgentOption;onClose:()=>void}) {
  const {compact}=useWorkbench()
  useNativeBack('popup',compact,onClose)
  const {agent,instance}=option
  const reason=agent.plugin==='va-harness' && option.readOnly
    ? '如需发送消息，请在 VAH 的「VACP 账号 → 对话同步」将工作区设为「可续聊」。新建对话还需选择默认空间模型。'
    : unavailableReason(option)
  return <Modal open title="Agent 详情" width={480} footer={null} onCancel={onClose} className="dsh-agent-detail">
    <ChatAgentSummary option={option} showOwner/>
    {reason && <p className="dsh-agent-help">{reason}</p>}
    <dl>
      <dt>来源</dt><dd>{names[agent.plugin??'dsh']}</dd>
      <dt>实例 ID</dt><dd><InstanceId value={instance}/></dd>
      {agent.id!==instance && <><dt>登录记录</dt><dd><code>{agent.id.split('~')[0]}</code></dd></>}
      {!!agent.groups.length && <><dt>{option.ready?'已共享工作区':'上次可用工作区'}</dt>
        <dd>{agent.groups.map(group=>group.name).join('、')}</dd></>}
    </dl>
  </Modal>
}

export function ChatAgentOrigin({option,groupName}:{option:ChatAgentOption;groupName?:string}) {
  const [open,setOpen]=useState(false)
  const origin=option.label+(groupName?' · '+groupName:'')
  return <>
    <button type="button" className="dsh-agent-origin" aria-label={'查看当前 Agent，'+origin}
      title={origin} onClick={()=>setOpen(true)}>
      <AgentSource plugin={option.agent.plugin} compact/>
      <span className="dsh-agent-origin-text">
        <span className="dsh-agent-origin-device">
          <span>{option.displayName}</span>
          {option.distinguish && <b>{option.shortId}</b>}
        </span>
        {groupName && <span>· {groupName}</span>}
      </span>
      <InfoCircleOutlined aria-hidden/>
    </button>
    {open && <ChatAgentDetails option={option} onClose={()=>setOpen(false)}/>}
  </>
}
