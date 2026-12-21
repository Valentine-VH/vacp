import {useState} from 'react'
import {Alert,Button,Input,Modal,Select,Space,Tooltip} from 'antd'
import {BranchesOutlined} from '@ant-design/icons'

type Agent={id:string;name:string;nodeId?:string;canParallel?:boolean;canInvoke?:boolean;hostName?:string}
export type ParallelPlan={agentId:string;instruction:string}[]

export function TeamParallel({agents,target,text,blocked,busy,error,onSend}:{
  agents:Agent[];target?:string;text:string;blocked:boolean;busy:boolean;error:string
  onSend:(plan:ParallelPlan,done:()=>void)=>void
}) {
  const [open,setOpen]=useState(false)
  const [ids,setIds]=useState<string[]>([])
  const [tasks,setTasks]=useState<Record<string,string>>({})
  const workers=agents.filter(a=>a.canParallel && a.canInvoke!==false && a.nodeId)
  const eligible=workers.filter(a=>workers.some(b=>b.id!==a.id && b.nodeId===a.nodeId))
  const primary=eligible.find(a=>a.id===ids[0])
  const peers=eligible.filter(a=>a.nodeId===primary?.nodeId && a.id!==primary?.id)
  const plan=ids.map(agentId=>({agentId,instruction:tasks[agentId]?.trim()??''}))
  const tooLong=plan.some(p=>(text.trim()+'\n\n你的分工\n'+p.instruction).length>2000)
  const valid=primary && !blocked && text.trim() && !tooLong && ids.length>=2 &&
    ids.slice(1).every(id=>peers.some(a=>a.id===id)) && plan.every(p=>p.instruction)
  if (!eligible.length && !open) return null
  const options=(items:Agent[])=>items.map(a=>({value:a.id,label:a.name+(a.hostName?' · '+a.hostName:'')}))
  return <>
    <Tooltip title="并行开发"><Button type="text" aria-label="并行开发" icon={<BranchesOutlined/>} disabled={busy}
      onClick={()=>{
        const first=eligible.find(a=>a.id===target)??eligible[0]
        setIds([first.id,eligible.find(a=>a.nodeId===first.nodeId && a.id!==first.id)!.id])
        setOpen(true)
      }}/></Tooltip>
    <Modal styles={{body:{maxHeight:'60dvh',overflowY:'auto'}}} title="并行开发" open={open} onCancel={()=>!busy && setOpen(false)} confirmLoading={busy}
      okText="发送并行任务" okButtonProps={{disabled:!valid}} onOk={()=>valid && onSend(plan,()=>{setOpen(false);setTasks({})})}>
      <Space orientation="vertical" style={{width:'100%'}}>
        <div>同一台自有设备上的 2 至 4 名成员分别使用独立工作树，由主执行者汇总。</div>
        {blocked || !text.trim() ? <Alert type="warning" title="请先在输入框填写任务，并移除引用和附件"/> :
          <Input.TextArea readOnly value={text} autoSize={{maxRows:4}} aria-label="任务内容"/>}
        <Select style={{width:'100%'}} aria-label="主执行者" prefix="主执行者" disabled={busy} value={primary?.id}
          options={options(eligible)} onChange={id=>setIds([id])}/>
        <Select style={{width:'100%'}} aria-label="并行成员" mode="multiple" maxCount={3} placeholder="选择 1 至 3 名并行成员"
          disabled={busy} value={ids.slice(1)} options={options(peers)} onChange={values=>setIds([ids[0],...values])}/>
        {ids.map(id=><label key={id}>{eligible.find(a=>a.id===id)?.name??'成员已不可用'} · 分工
          <Input.TextArea disabled={busy} maxLength={500} value={tasks[id]??''} autoSize={{minRows:2,maxRows:4}}
            onChange={e=>setTasks({...tasks,[id]:e.target.value})}/></label>)}
        {tooLong && <Alert type="warning" title="任务内容和每人分工合计不能超过 2000 字符（含分隔文字）"/>}
        {error && <Alert type="error" title={error}/>}
      </Space>
    </Modal>
  </>
}
