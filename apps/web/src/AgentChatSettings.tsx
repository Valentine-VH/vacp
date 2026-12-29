import {useEffect,useState} from 'react'
import {Alert,Drawer,Empty,List,Modal,Switch,Segmented,Flex,Typography} from 'antd'
import {useNativeBack} from '@vacp/mobile-ui'
import {useWorkbench,type Api} from './mobile/transport'

export type AgentChatTarget={id:string;instanceId:string;label:string}
type Access='off'|'read'|'operate'
type Group={id:string;name:string;enabled:boolean;memberAccess?:Access;membersCanChangePermissions?:boolean;canCreate?:boolean}
type Change={enabled:boolean}|{memberAccess:Access}|{membersCanChangePermissions:boolean}|{canCreate:boolean}

export function AgentChatSettings({workspaceId,target,api,onClose,onSave}:{
  workspaceId:string;target:AgentChatTarget;api:Api;onClose:()=>void;onSave?:()=>void
}) {
  const route=target.instanceId===target.id ? target.id : target.id+'~'+target.instanceId
  const path='workspaces/'+workspaceId+'/agent-conversations/'+encodeURIComponent(route)+'/chat-settings'
  const [groups,setGroups]=useState<Group[]>([])
  const [loading,setLoading]=useState(true)
  const [saving,setSaving]=useState('')
  const [error,setError]=useState('')
  const {compact}=useWorkbench()
  useNativeBack('popup',true,()=>{if(!saving)onClose()})
  useEffect(()=>{
    let active=true
    void api<Group[]>(path).then(groups=>{if(active)setGroups(groups)})
      .catch(cause=>{if(active)setError(cause instanceof Error?cause.message:'无法读取设置')})
      .finally(()=>{if(active)setLoading(false)})
    return ()=>{active=false}
  },[api,path])
  const [confirm,setConfirm]=useState<{group:Group;change:Change;detail:string}>()
  useNativeBack('popup',!!confirm,()=>setConfirm(undefined))
  function update(group:Group,change:Change,detail?:string){
    if(detail)setConfirm({group,change,detail})
    else void save(group,change)
  }
  async function save(group:Group,change:Change) {
    setConfirm(undefined)
    setSaving(group.id);setError('')
    try {
      setGroups(await api<Group[]>(path,'PUT',{group:group.id,...change}))
      onSave?.()
    } catch(cause) {setError(cause instanceof Error?cause.message:'DSH 未确认更改')}
    finally {setSaving('')}
  }
  const body=<>
    {error && <Alert role="alert" type="warning" title={error}/>}
    <List dataSource={groups} loading={loading}
      locale={{emptyText:error ? '当前无法读取工作区' : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="此设备暂无已共享的 DSH 工作区"/>}}
      renderItem={group=>{
        const disabled=!!saving || loading
        const operate=group.memberAccess==='operate'
        const row=(label:string,checked:boolean,change:(on:boolean)=>void,locked=false)=>
          <Flex align="center" justify="space-between" gap={8}>
            <span>{label}</span>
            <Switch aria-label={label+' · '+group.name} checked={checked} disabled={disabled||!group.enabled||locked} onChange={change}/>
          </Flex>
        return <List.Item>
          <Flex vertical gap={12} style={{width:'100%',minWidth:0}}>
            <Flex justify="space-between" align="center" gap={8}>
              <Typography.Text strong style={{overflowWrap:'anywhere'}}>{group.name}</Typography.Text>
              <Switch aria-label={'启用 Chat · '+group.name} checkedChildren="启用" unCheckedChildren="停用"
                checked={group.enabled} loading={saving===group.id} disabled={disabled}
                onChange={enabled=>update(group,{enabled},enabled && group.memberAccess && group.memberAccess!=='off'?'恢复该工作区已有的成员共享权限。':undefined)}/>
            </Flex>
            {!group.enabled && <Typography.Text type="secondary">Chat 已停用，重新启用后可修改以下设置。</Typography.Text>}
            {group.memberAccess ? <>
              <Flex vertical gap={5}>
                <span>共享给工作空间成员</span>
                <Segmented<Access> block aria-label={'共享给工作空间成员 · '+group.name} disabled={disabled||!group.enabled} value={group.memberAccess}
                  options={[{value:'off',label:'关闭'},{value:'read',label:'只读'},{value:'operate',label:'可操作'}]}
                  onChange={memberAccess=>update(group,{memberAccess},memberAccess==='operate'
                    ?'成员可查看并继续已有及新增会话，访问消息与附件。'+(group.canCreate?'成员还可新建对话。':'')
                    :memberAccess==='read' && group.memberAccess==='off'?'成员可查看已有及新增会话的消息与附件。':undefined)}/>
              </Flex>
              {row('允许成员切换会话权限',operate && !!group.membersCanChangePermissions,
                on=>update(group,{membersCanChangePermissions:on},on?'成员可修改会话审批权限，包括确认后启用完全权限。':undefined),!operate)}
              {row('允许 VACP 创建新对话',!!group.canCreate,on=>update(group,{canCreate:on},on && operate?'可操作的工作空间成员也能创建新对话。':undefined))}
            </>:<Typography.Text type="secondary">更新 DSH 插件后可配置成员共享及新建对话。</Typography.Text>}
          </Flex>
        </List.Item>
      }}/>
    {confirm && <Modal open title={'确认更改 · '+confirm.group.name} okText="确认开启" cancelText="取消"
      onCancel={()=>setConfirm(undefined)} onOk={()=>void save(confirm.group,confirm.change)}>{confirm.detail}</Modal>}
  </>
  // 手机端与 App 中，编辑面板从左侧滑出，与标签管理等二级面板保持一致。
  if (compact) return <Drawer title={'Chat 工作区 · '+target.label} open placement="left" size="min(360px, 88%)"
    onClose={saving?undefined:onClose} destroyOnHidden>{body}</Drawer>
  return <Modal open title={'Chat 工作区 · '+target.label} footer={null} onCancel={saving?undefined:onClose}
    closable={!saving} mask={{closable:!saving}} keyboard={!saving}>{body}</Modal>
}
