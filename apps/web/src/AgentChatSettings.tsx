import {useEffect,useState} from 'react'
import {Alert,Drawer,Empty,List,Modal,Switch} from 'antd'
import {useNativeBack} from '@vacp/mobile-ui'
import {useWorkbench,type Api} from './mobile/transport'

export type AgentChatTarget={id:string;instanceId:string;label:string}
type Group={id:string;name:string;enabled:boolean}

export function AgentChatSettings({workspaceId,target,api,onClose,onSave}:{
  workspaceId:string;target:AgentChatTarget;api:Api;onClose:()=>void;onSave?:()=>void
}) {
  const route=target.instanceId===target.id ? target.id : target.id+'~'+target.instanceId
  const path='workspaces/'+workspaceId+'/dsh-conversations/'+encodeURIComponent(route)+'/chat-settings'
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
  async function save(group:Group,enabled:boolean) {
    setSaving(group.id);setError('')
    try {
      setGroups(await api<Group[]>(path,'PUT',{group:group.id,enabled}))
      onSave?.()
    } catch(cause) {setError(cause instanceof Error?cause.message:'DSH 未确认更改')}
    finally {setSaving('')}
  }
  const body=<>
    {error && <Alert role="alert" type="warning" title={error}/>}
    <List dataSource={groups} loading={loading}
      locale={{emptyText:error ? '当前无法读取工作区' : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="此设备暂无已共享的 DSH 工作区"/>}}
      renderItem={group=><List.Item actions={[<Switch key="enabled" aria-label={'启用 Chat · '+group.name}
        checkedChildren="启用" unCheckedChildren="停用" checked={group.enabled} loading={saving===group.id}
        disabled={!!saving || loading} onChange={enabled=>void save(group,enabled)}/>]}>{group.name}</List.Item>}/>
  </>
  // 手机端与 App 中，编辑面板从左侧滑出，与标签管理等二级面板保持一致。
  if (compact) return <Drawer title={'Chat 工作区 · '+target.label} open placement="left" size="min(360px, 88%)"
    onClose={saving?undefined:onClose} destroyOnHidden>{body}</Drawer>
  return <Modal open title={'Chat 工作区 · '+target.label} footer={null} onCancel={saving?undefined:onClose}
    closable={!saving} mask={{closable:!saving}} keyboard={!saving}>{body}</Modal>
}
