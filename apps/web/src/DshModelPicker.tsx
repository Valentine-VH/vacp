import { useLayoutEffect, useRef, useState } from 'react'
import { Alert, Button, Flex, Input, Switch, Typography } from 'antd'
import { CheckOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons'
import { describeModel, modelGroups, type ModelCatalogue, type ModelSelection } from './dsh-models'

type Props = {
  catalogue?:ModelCatalogue
  selection?:ModelSelection|null
  loading:boolean
  disabled:boolean
  error:string
  onRefresh:()=>void
  onSelect:(selection:ModelSelection)=>void
  onTeamwork:(enabled:boolean)=>void
}

export function DshModelPicker({catalogue,selection,loading,disabled,error,onRefresh,onSelect,onTeamwork}:Props) {
  const [search,setSearch]=useState('')
  const groups=modelGroups(catalogue?.groups??[],search)
  const {current,model,unsupportedEffort,warning:selectionWarning}=describeModel(catalogue,selection)
  const options=useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    const list=options.current
    if (!list || loading) return
    const active=list.querySelector('[aria-pressed="true"]')
    if (search.trim() || !active) {list.scrollTop=0;return}
    const reveal=()=>{
      const bounds=list.getBoundingClientRect()
      const item=active.getBoundingClientRect()
      if (item.bottom>bounds.bottom) list.scrollTop+=item.bottom-bounds.bottom
      else if (item.top<bounds.top) list.scrollTop+=item.top-bounds.top
    }
    reveal()
    const observer=new ResizeObserver(reveal)
    observer.observe(list)
    return ()=>observer.disconnect()
  },[current?.provider,current?.model,loading,search])
  const reasoning=model?.reasoning
  const defaultName=reasoning?.efforts.find(item=>item.id===reasoning.defaultEffort)?.name
  const issue=catalogue?.modelIssue
  const warning=error || (!loading && (issue==='catalogue-unavailable' ? '无法读取 DSH 模型列表，请刷新重试。'
    : issue==='gateway-unavailable' ? (catalogue?.groups.some(group=>group.id.startsWith('vacp-'))
      ? '部分网关信息暂未同步，切换时将重新核验模型。' : 'VACP 模型同步失败，请刷新重试。')
    : selectionWarning))
  const blocked=disabled || loading
  return <section className="dsh-model-picker" aria-label="会话模型设置" aria-busy={loading}>
    <Flex gap={6} align="center">
      <Input allowClear prefix={<SearchOutlined aria-hidden/>} value={search}
        aria-label="搜索模型或服务商" placeholder="搜索模型或服务商" onChange={event=>setSearch(event.target.value)}/>
      <Button type="text" icon={<ReloadOutlined/>} title="刷新模型" aria-label="刷新模型"
        loading={loading} disabled={blocked} onClick={onRefresh}/>
    </Flex>
    {warning && <Alert type="warning" showIcon title={warning}/>}
    <div className="dsh-model-options" ref={options}>
      {groups.map(group=><div key={group.id} role="group" aria-label={group.name}>
        <div className="dsh-model-provider">{group.name}</div>
        {group.models.map(item=>{
          const selected=current?.provider===group.id && current.model===item.id
          return <button type="button" key={item.id} className="dsh-model-option" aria-pressed={selected}
            title={item.id} disabled={blocked} onClick={()=>{
              if (!selected) onSelect({provider:group.id,model:item.id})
            }}>
            <span>{item.name}</span>
            {item.supportsImage!==undefined && <small>{item.supportsImage?'支持图片':'纯文本'}</small>}
            {selected && <CheckOutlined aria-label="当前模型"/>}
          </button>
        })}
      </div>)}
      {!groups.length && !warning && <div className="dsh-model-empty" role="status">
        {loading?'正在读取模型…':search.trim()?'没有匹配的模型':
          current?.model?<><strong>当前模型 · {current.model}</strong><br/>设备未提供可切换的模型</>:'暂无可用模型'}
      </div>}
      {!loading && issue==='gateway-empty' && !search.trim() &&
        <Typography.Text type="secondary">如需使用 VACP 模型，请在 Web「模型网关」启用线路后刷新。</Typography.Text>}
    </div>
    {current && (reasoning || unsupportedEffort) && <div role="group" aria-label="思考等级" className="dsh-model-settings">
      <strong>思考等级</strong>
      <Flex gap={6} wrap>
        {[{id:'',name:defaultName?'默认 · '+defaultName:'默认'},...(reasoning?.efforts??[])].map(option=>{
          const active=(current.reasoningEffort??'')===option.id
          return <Button key={option.id} size="small" autoInsertSpace={false} type={active?'primary':'default'} aria-pressed={active}
            disabled={blocked} onClick={()=>{
              if (!active) onSelect({provider:current.provider,model:current.model,...(option.id?{reasoningEffort:option.id}:{})})
            }}>{option.name}</Button>
        })}
      </Flex>
    </div>}
    {typeof catalogue?.teamwork==='boolean' && <Flex align="center" justify="space-between" className="dsh-model-settings">
      <strong>智能体团队协作</strong>
      <Switch aria-label="智能体团队协作" checked={catalogue.teamwork} disabled={blocked} onChange={onTeamwork}/>
    </Flex>}
  </section>
}
