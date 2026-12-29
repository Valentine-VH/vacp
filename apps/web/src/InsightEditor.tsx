import { useLayoutEffect, useState } from 'react'
import { Alert, Button, Flex, Input, Popconfirm, Radio, Tag, Typography } from 'antd'
import { ArrowLeftOutlined, CopyOutlined, DownloadOutlined } from '@ant-design/icons'
import type { Api } from './mobile/transport'
import { insightMarkdown, shareDraft, type ExistingSkill, type ShareMode } from './insight-markdown'
import './insight-editor.css'

export type Insight = {
  id?:string; kind:'skill'|'experience'|'summary'; name:string; description:string; content:string
  reason:string; matchId?:string; updatedAt?:string
  sources:{title:string;session:string;scope:string;device:string;plugin:string;group:string;from:number;to:number;seqs?:number[]}[]
}
type Props = {
  api:Api; base:string; initial:Insight; canShare:boolean; onSaved:(value:Insight)=>void; onBack:()=>void
  dirtyRef:{current:boolean}; busyRef:{current:boolean}
}
const labels={skill:'技能草稿',experience:'项目经验',summary:'任务总结'}
const shareActions={new:'新建草稿',append:'追加到原稿',replace:'替换原稿'}

function ShareReview({note,old,busy,onCancel,onShare}:{
  note:Insight; old?:ExistingSkill; busy:boolean; onCancel:()=>void
  onShare:(data:ReturnType<typeof shareDraft>)=>void
}) {
  const [mode,setMode]=useState<ShareMode>('new')
  const data=shareDraft(note,mode,old)
  const problem=mode==='new' && old?.name===data.name ? '与原技能同名，请返回修改名称或选择更新原稿。'
    : mode==='append' && old?.content.includes(note.content.trim()) ? '原稿已包含这段内容，请勿重复追加。'
    : data.content.length>32000 || new TextEncoder().encode(data.content).length>64000
      ? '技能正文超过 32,000 字符或 64 KB，请返回精简。' : ''
  return <>
    <Alert type="warning" showIcon title="工作空间成员将能看到这份草稿"
      description="请检查正文中的凭据、个人信息和项目路径。仅写入下方的名称、描述与正文，不会自动发布或启用。"/>
    {old && <Radio.Group value={mode} disabled={busy} onChange={event=>setMode(event.target.value)} aria-label="入库方式">
      <Radio value="new">另存为新技能</Radio>
      <Radio value="append">追加正文</Radio>
      <Radio value="replace">替换描述和正文</Radio>
    </Radio.Group>}
    <div className="insight-compare">
      {old && <section>
        <Typography.Text type="secondary">仓库原稿</Typography.Text>
        <strong>{old.name}</strong><span>{old.description}</span>
        <pre tabIndex={0}>{old.content}</pre>
      </section>}
      <section>
        <Typography.Text type="secondary">确认后的草稿</Typography.Text>
        <strong>{data.name}</strong><span>{data.description}</span>
        <pre tabIndex={0}>{data.content}</pre>
      </section>
    </div>
    {problem && <Alert type="warning" title={problem}/>}
    <Flex wrap gap={8} justify="end">
      <Button disabled={busy} onClick={onCancel}>返回编辑</Button>
      <Button type="primary" danger={mode==='replace'} loading={busy} disabled={!!problem}
        onClick={()=>onShare(data)}>确认{shareActions[mode]}</Button>
    </Flex>
  </>
}

export function InsightEditor({api,base,initial,canShare,onSaved,onBack,dirtyRef,busyRef}:Props) {
  const [draft,setDraft]=useState(initial)
  const [dirty,setDirty]=useState(!initial.id)
  const [busy,setBusy]=useState('')
  useLayoutEffect(()=>{dirtyRef.current=dirty;busyRef.current=!!busy},[dirty,busy,dirtyRef,busyRef])
  const [error,setError]=useState<{action:string;message:string}>()
  const [notice,setNotice]=useState('')
  const [manualCopy,setManualCopy]=useState('')
  const [review,setReview]=useState<{old?:ExistingSkill}>()
  const skill=draft.kind==='skill'
  const filename=skill?'SKILL.md':labels[draft.kind]+'.md'
  const invalid=!draft.name.trim() || !draft.description.trim() || !draft.content.trim()
    ? '请填写名称、描述和正文。'
    : skill && /[\x00-\x1f\x7f/\\]/.test(draft.name) ? '技能名称不能包含路径分隔符或控制字符。'
    : /[\x00-\x1f\x7f]/.test(draft.name+draft.description) ? '名称和描述请使用单行文本。'
    : draft.name.length>52 || draft.description.length>250 || draft.content.length>32000
      ? '名称、描述和正文的长度上限分别为 52、250 和 32,000 个字符。' : ''

  function reset() { setError(undefined); setNotice(''); setManualCopy('') }
  function edit(key:'name'|'description'|'content',value:string) {
    reset()
    setDirty(true)
    setDraft({...draft,[key]:value})
  }
  async function run(action:string,task:()=>Promise<void>) {
    if(busy)return
    reset()
    setBusy(action)
    try { await task() }
    catch(cause) { setError({action,message:cause instanceof Error?cause.message:'操作失败，请重试'}) }
    finally { setBusy('') }
  }
  function save() {
    return run('save',async()=>{
      const saved=await api<Insight>(base+'/notes','POST',draft)
      setDraft(saved)
      setDirty(false)
      setNotice('已保存到我的提炼记录，仅自己可见。')
      onSaved(saved)
    })
  }
  function prepareShare(createOnly=false) {
    return run('preview',async()=>{
      if(!draft.matchId || createOnly)return setReview({})
      const old=await api<ExistingSkill>(base+'/skills/'+encodeURIComponent(draft.matchId))
      if(old.id!==draft.matchId || !old.revision)throw new Error('原技能版本不可用，请重试')
      setReview({old})
    })
  }
  function share(data:ReturnType<typeof shareDraft>) {
    return run('share',async()=>{
      const {id}=await api<{id:string}>(base+'/share','POST',data)
      setReview(undefined)
      setDraft({...draft,matchId:id})
      setNotice('已写入工作空间的技能仓库。可前往技能仓库提交扫描和审核。')
    })
  }
  async function copy() {
    reset()
    const text=insightMarkdown(draft)
    try { await navigator.clipboard.writeText(text); setNotice('已复制 '+filename+' 内容。') }
    catch { setManualCopy(text) }
  }
  function download() {
    reset()
    const text=insightMarkdown(draft)
    try {
      const url=URL.createObjectURL(new Blob([text],{type:'text/markdown;charset=utf-8'}))
      const link=document.createElement('a')
      link.href=url
      link.download=filename
      setTimeout(()=>URL.revokeObjectURL(url),30_000)
      link.click()
      setNotice('如当前应用不支持下载，请复制 Markdown 并另存为 '+filename+'。')
    } catch { setManualCopy(text) }
  }
  const disabled=!!busy || !!invalid
  return <div className="insight-editor">
    {review && canShare && skill
      ? <ShareReview note={draft} old={review.old} busy={!!busy}
          onCancel={()=>{reset();setReview(undefined)}} onShare={data=>void share(data)}/>
      : <>
        <Flex wrap align="center" gap={8}>
          <Popconfirm title="放弃未保存的修改？" okText="放弃" cancelText="继续编辑" disabled={!dirty} onConfirm={onBack}>
            <Button size="small" type="text" icon={<ArrowLeftOutlined/>} disabled={!!busy}
              onClick={()=>{if(!dirty)onBack()}}>返回</Button>
          </Popconfirm>
          <Tag>{labels[draft.kind]}</Tag>
          {draft.matchId && skill && <Tag color="blue">仓库有相似技能</Tag>}
        </Flex>
        <details className="insight-evidence">
          <summary>依据 · {draft.sources.length} 条会话</summary>
          {draft.reason && <p>{draft.reason}</p>}
          {draft.sources.map((source,i)=><div key={i}>
            <Tag>{source.plugin==='va-harness'?'VAH':source.plugin.toUpperCase()}</Tag>
            {source.title} · 消息 {source.seqs?'#'+source.seqs.join('、#'):'#'+source.from+'–'+source.to}
          </div>)}
        </details>
        <label>名称
          <Input value={draft.name} disabled={!!busy} maxLength={52} onChange={e=>edit('name',e.target.value)}/>
        </label>
        <label>描述
          <Input value={draft.description} disabled={!!busy} maxLength={250} onChange={e=>edit('description',e.target.value)}/>
        </label>
        <label>Markdown 正文
          <Input.TextArea rows={10} value={draft.content} disabled={!!busy} maxLength={32000}
            spellCheck={false} onChange={e=>edit('content',e.target.value)}/>
        </label>
        {invalid && <Alert type="warning" title={invalid}/>}
        <Flex gap={8} wrap justify="space-between">
          <Flex gap={8} wrap>
            <Button icon={<CopyOutlined/>} disabled={disabled} onClick={()=>void copy()}>复制 Markdown</Button>
            <Button icon={<DownloadOutlined/>} disabled={disabled} onClick={download}>导出 {filename}</Button>
          </Flex>
          <Flex gap={8} wrap>
            {skill && canShare && <Button disabled={disabled} loading={busy==='preview'} onClick={()=>void prepareShare()}>
              {draft.matchId?'比较并入库':'写入技能仓库'}
            </Button>}
            <Button type="primary" disabled={disabled || !dirty} loading={busy==='save'} onClick={()=>void save()}>保存为私有</Button>
          </Flex>
        </Flex>
        {manualCopy && <label>请手动复制 {filename} 内容
          <Input.TextArea autoFocus readOnly rows={4} value={manualCopy} onFocus={e=>e.target.select()}/>
        </label>}
        {notice && <Alert role="status" type="success" title={notice} showIcon/>}
      </>}
    {error && <Alert type="error" title={error.message} showIcon action={error.action==='preview' && canShare && skill && draft.matchId
      ? <Button size="small" onClick={()=>void prepareShare(true)}>仅新建草稿</Button> : undefined}/>}
  </div>
}
