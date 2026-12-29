import { useState } from 'react'
import { Alert, Button, Checkbox, Input, Radio, Space } from 'antd'

export type DshQuestion = {id:string;kind?:'approval'|'plan-review'|'question';ownerOnly?:boolean;items:{id:string;question:string;header?:string;detail?:string;
  fixed?:boolean;multiSelect?:boolean;options?:{label:string;description?:string}[]}[]}
export type Answer = {id:string; selected:string[]; custom:string}

export function DshQuestionCard({card,connected,submit,vah=false}:{card:DshQuestion;connected:boolean;vah?:boolean;
  submit:(answers:Answer[])=>Promise<unknown>}) {
  const [index,setIndex]=useState(0)
  const [answers,setAnswers]=useState<Answer[]>(()=>card.items.map(q=>({id:q.id,selected:[],custom:''})))
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const item=card.items[index], answer=answers[index]
  function update(value:Answer) {setAnswers(previous=>previous.map((a,i)=>i===index?value:a))}
  async function advance(skip=false) {
    const batch=answers.map((a,i)=>skip && i===index?{...a,selected:[],custom:''}:a)
    setAnswers(batch)
    if (index+1<batch.length) {setIndex(index+1);return}
    setBusy(true)
    setError('')
    try {await submit(batch)}
    catch (cause) {setError(cause instanceof Error?cause.message:'提交失败，请重试');setBusy(false)}
  }
  const label=card.kind==='approval'?'等待你审批':card.kind==='plan-review'?'等待审核计划':'等待你回答'
  return <section className="dsh-user-question" aria-label={label}>
    <small>{label} · {vah?'VAH · 仅本次 MCP 调用':(index+1)+'/'+card.items.length}</small>
    <strong>{item.question}</strong>
    {vah ? <pre className="vah-approval-detail" tabIndex={0} aria-label="MCP 调用详情">{item.detail}</pre>
      : item.detail && <p style={{whiteSpace:'pre-wrap'}}>{item.detail}</p>}
    <fieldset disabled={busy || !connected}>
      {item.options?.map(option=>{
        const Control=item.multiSelect?Checkbox:Radio
        return <Control key={option.label} checked={answer.selected.includes(option.label)} onChange={e=>{
          const selected=item.multiSelect ? [...answer.selected.filter(x=>x!==option.label),...(e.target.checked?[option.label]:[])] : [option.label]
          update({...answer,selected,custom:item.multiSelect?answer.custom:''})
        }}>{option.label}{option.description && <small>{option.description}</small>}</Control>
      })}
      {!item.fixed && <Input.TextArea aria-label="自定义回答" placeholder="输入你的答案" maxLength={2000} autoSize={{minRows:1,maxRows:3}}
        disabled={busy || !connected} value={answer.custom} onChange={e=>update({...answer,custom:e.target.value,selected:item.multiSelect?answer.selected:[]})}/>}
    </fieldset>
    {error && <Alert type="warning" title={error}/>}
    <Space wrap>
      {index>0 && <Button disabled={busy} onClick={()=>setIndex(index-1)}>上一题</Button>}
      {!item.fixed && <Button disabled={busy || !connected} onClick={()=>void advance(true)}>跳过此题</Button>}
      <Button type="primary" loading={busy} disabled={!connected || (!answer.selected.length && !answer.custom.trim())}
        onClick={()=>void advance()}>{index+1!==answers.length?'下一题':card.kind==='approval'?'提交审批决定':card.kind==='plan-review'?'提交审核决定':'提交回答'}</Button>
    </Space>
  </section>
}
