import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Badge, Button, Checkbox, Dropdown, Empty, Flex, Input, Modal, Popconfirm, Radio, Select, Spin, Tag, Tooltip } from 'antd'
import { BookOutlined, BulbOutlined, DeleteOutlined, RightOutlined } from '@ant-design/icons'
import { sha256 } from 'js-sha256'
import { useNativeBack } from '@vacp/mobile-ui'
import { ServerLinkContext, useWorkbench, useWorkbenchSelection, type Api } from './mobile/transport'
import { usePageVisible } from './usePageVisible'
import { InsightEditor, type Insight } from './InsightEditor'
import { analysisRequest, insightPath, projectSources, recentSources, type ChatSource, type InsightMode,
  type InsightTarget, type SourceMessage } from './insight-selection'
import './conversation-insights.css'

type Settings={canShare:boolean;workspaceName:string;model:{id:string;alias:string}|null}
type Brief=Pick<Insight,'name'|'kind'|'description'|'updatedAt'> & {id:string;sourceTitle:string}
type Result={candidates:Insight[];truncated:boolean}
type Core={api:Api;workspace?:string}
type Project={target:InsightTarget;current:ChatSource;rows:ChatSource[];messages:SourceMessage[]
  groupName?:string;auto:boolean;setAuto:(enabled:boolean)=>void;dismiss:()=>void}
const labels={skill:'提炼为 Skill',experience:'保存为项目经验',summary:'总结本次任务',discover:'发现重复经验',notes:'我的提炼记录'}
const types={skill:'技能草稿',experience:'项目经验',summary:'任务总结'}
const failure=(cause:unknown)=>cause instanceof Error?cause.message:'读取失败，请稍后重试'

export function InsightLibrary({api,workspace}:Core) {
  const [open,setOpen]=useState(false)
  const {compact}=useWorkbench()
  return <>
    <Tooltip title="我的提炼记录">
      <Button size="small" className="insight-library" icon={<BookOutlined/>} type="text" aria-label="我的提炼记录"
        onClick={()=>setOpen(true)}>{!compact && '我的提炼记录'}</Button>
    </Tooltip>
    {open && <InsightModal key={workspace} api={api} workspace={workspace} mode="notes" close={()=>setOpen(false)}/>}
  </>
}

export function InsightActions({api,workspace,user,device,current,catalogue,groupName,messages,own,online}:Core & {
  user:string;device:string;current:ChatSource;catalogue:ChatSource[];groupName?:string;messages:SourceMessage[];own:boolean;online:boolean
}) {
  const {compact}=useWorkbench()
  const base=insightPath(workspace)
  const visible=usePageVisible()
  const cache=useWorkbenchSelection(user,workspace)
  const origin=useContext(ServerLinkContext)?.origin??window.location.origin
  const target={scope:current.scope,device,group:current.group??''}
  const key='insight-auto/'+sha256(JSON.stringify([origin,user,workspace,target]))
  const [auto,toggle]=useState(()=>cache.get(key)==='yes')
  const [mode,setMode]=useState<InsightMode|'notes'>()
  const rows=useMemo(()=>projectSources(current,catalogue,own),[current,catalogue,own])
  const recent=recentSources(rows)
  const signature=sha256(JSON.stringify(recent.map(s=>[s.id,s.lastSeq,s.updatedAt])))
  const [suggestion,setSuggestion]=useState<{signature:string;result:Result}>()
  const [autoError,setAutoError]=useState('')
  const [scanning,setScanning]=useState(false)
  const checked=useRef('')
  const allowed=online && (own || current.writable!==false)
  const scan=auto && allowed && visible && recent.length>=2 && !mode && !current.running
  const ready=suggestion?.signature===signature?suggestion.result:undefined
  const scanBody=scan?JSON.stringify(analysisRequest(target,'discover',recent.map(s=>s.id))):''
  useEffect(()=>{
    if(!scan || checked.current===signature || cache.get(key+'/dismiss')===signature) return
    let stale=false
    const timer=setTimeout(()=>{
      setScanning(true)
      setAutoError('')
      void api<Result>(base+'/analyze','POST',JSON.parse(scanBody)).then(result=>{
        if(!stale) {checked.current=signature;setSuggestion({signature,result})}
      }).catch(cause=>{if(!stale)setAutoError(failure(cause))})
        .finally(()=>{if(!stale)setScanning(false)})
    },2500)
    return ()=>{stale=true;clearTimeout(timer);setScanning(false)}
  },[scan,base,api,signature,cache,key,scanBody])
  function setAuto(value:boolean) {
    if(value) cache.set(key,'yes')
    else {cache.remove(key);setSuggestion(undefined);setAutoError('')}
    checked.current=''
    toggle(value)
  }
  function dismiss() {
    cache.set(key+'/dismiss',signature)
    setSuggestion(undefined)
  }
  const count=ready?.candidates.length??0
  return <>
    <Dropdown trigger={['click']} menu={{items:[
      ...(['skill','experience','summary','discover'] as const).map(action=>({key:action,disabled:!allowed,
        label:labels[action]+(action==='discover' && count?' · '+count+' 条建议':'')})),
      {type:'divider'},{key:'notes',label:labels.notes}
    ],onClick:({key})=>setMode(key as typeof mode)}}>
      <Badge dot={count>0} offset={[-2,2]}>
        <Button type="text" size="small" aria-label="提炼会话" title={count?'发现 '+count+' 条重复经验':'提炼会话'}
          loading={scanning} icon={<BulbOutlined/>}>{!compact && '提炼'}</Button>
      </Badge>
    </Dropdown>
    {mode && <InsightModal api={api} workspace={workspace} mode={mode} close={()=>setMode(undefined)}
      project={{target,current,rows,messages,groupName,auto,setAuto,dismiss}} autoError={autoError}
      initial={mode==='discover' && count?ready:undefined}/>}
  </>
}

function InsightModal({api,workspace,mode,close,project,initial,autoError}:Core & {
  mode:InsightMode|'notes';close:()=>void;project?:Project;initial?:Result;autoError?:string
}) {
  const {compact}=useWorkbench()
  const base=insightPath(workspace)
  const [settings,setSettings]=useState<Settings>()
  const [error,setError]=useState('')
  const [waiting,setWaiting]=useState(false)
  const [query,setQuery]=useState('')
  const [attempt,setAttempt]=useState(0)
  const [notes,setNotes]=useState<Brief[]>()
  const [result,setResult]=useState<Result|undefined>(initial)
  const [edited,setEdited]=useState<Insight>()
  const [gateway,setGateway]=useState(false)
  const [range,setRange]=useState<'recent'|'pick'>('recent')
  const [sessions,setSessions]=useState<string[]>(()=>!project?[]:mode==='discover'?
    recentSources(project.rows).map(s=>s.id):[project.current.id])
  const [seqs,setSeqs]=useState<number[]>([])
  const [shown,setShown]=useState(48)
  const [modal,context]=Modal.useModal()
  const editorDirty=useRef(false)
  const editorBusy=useRef(false)
  function leave() {
    if(editorBusy.current)return
    if(edited && editorDirty.current)modal.confirm({title:'放弃未保存的修改？',okText:'放弃',cancelText:'继续编辑',onOk:close})
    else close()
  }
  useNativeBack('popup',compact,leave)
  useEffect(()=>{
    let stale=false
    setError('')
    void Promise.all([api<Settings>(base),mode==='notes'?api<Brief[]>(base+'/notes'):undefined])
      .then(([config,rows])=>{if(!stale){setSettings(config);setNotes(rows)}})
      .catch(cause=>{if(!stale)setError(failure(cause))})
    return ()=>{stale=true}
  },[api,base,mode,attempt])
  function edit(note?:Insight) {
    editorDirty.current=!!note && !note.id
    setEdited(note)
    setError('')
  }
  async function request(run:()=>Promise<void>) {
    setWaiting(true)
    setError('')
    try {await run()} catch(cause) {setError(failure(cause))} finally {setWaiting(false)}
  }
  function analyze() {
    if(!project || !settings || mode==='notes')return
    void request(async()=>{
      const body=analysisRequest(project.target,mode,range==='pick'?[project.current.id]:sessions,
        range==='pick'?seqs:undefined,gateway?settings.model?.id:undefined)
      const next=await api<Result>(base+'/analyze','POST',body)
      setResult(next)
      if(mode!=='discover' && next.candidates.length===1)edit(next.candidates[0])
    })
  }
  function saved(note:Insight) {
    if(mode==='notes')setAttempt(n=>n+1)
    if(result)setResult({...result,candidates:result.candidates.map(item=>item===edited?note:item)})
    setEdited(note)
  }
  const messages=project?.messages.filter(m=>m.text.trim())??[]
  const filtered=notes?.filter(n=>[n.name,n.description,n.sourceTitle].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
  const discover=mode==='discover'
  return <Modal open width={720} title={<Flex align="center" wrap gap={8}>
    {labels[mode]}{settings && <Tag>{settings.workspaceName}</Tag>}</Flex>}
    className="insight-modal" onCancel={leave} footer={null} mask={{closable:false}}>
    {context}
    <Flex vertical gap={12}>
      {error && <Alert type="error" showIcon title={error} action={!settings?<Button onClick={()=>setAttempt(n=>n+1)}>重试</Button>:undefined}/>}
      {!settings && !error && <Spin/>}
      {result?.truncated && <Alert type="warning" title="受长度限制，仅使用部分历史。请核对依据，也可缩小范围重新提炼。"/>}
      {settings && (edited ?
        <InsightEditor api={api} base={base} initial={edited} canShare={settings.canShare} onBack={()=>edit()}
          onSaved={saved} dirtyRef={editorDirty} busyRef={editorBusy}/>
        : mode==='notes'?<>
          <Input type="search" placeholder="搜索我的记录或来源会话" value={query} allowClear onChange={e=>setQuery(e.target.value)}/>
          <div className="insight-rows">
            {!filtered?.length && <Empty description={query?'没有匹配的记录':'还没有私有记录。打开会话，点击「提炼」即可开始。'}/>}
            {filtered?.map(n=><div className="insight-saved" key={n.id}>
              <button disabled={waiting} type="button" className="insight-row"
                onClick={()=>void request(async()=>edit(await api<Insight>(base+'/notes/'+n.id)))}>
                <span><Tag>{types[n.kind]}</Tag><strong>{n.name}</strong></span>
                <small>{n.sourceTitle} · {new Date(n.updatedAt!).toLocaleString('zh-CN')}</small>
              </button>
              <Popconfirm title="删除这份私有记录？" description="已写入技能仓库的草稿会保留。" okText="删除" cancelText="取消"
                onConfirm={()=>request(async()=>{await api(base+'/notes/'+n.id,'DELETE');setNotes(rows=>rows?.filter(r=>r.id!==n.id))})}>
                <Button type="text" disabled={waiting} aria-label={'删除 '+n.name} icon={<DeleteOutlined/>}/>
              </Popconfirm>
            </div>)}
          </div>
        </>: result?<>
          {result.candidates.length===0 && <Empty description="未发现有两条以上会话支持的重复任务或故障。"/>}
          {result.candidates.map((item,i)=><button type="button" key={i} className="insight-row" onClick={()=>edit(item)}>
            <span><Tag color={item.matchId?'blue':undefined}>{item.matchId?'建议更新':types[item.kind]}</Tag>
              <strong>{item.name}</strong> · {item.sources.length} 条会话 <RightOutlined/></span>
            <small>{item.description}</small>
          </button>)}
          <Flex gap={8} wrap justify="end">
            {initial===result && project && <Button type="text" onClick={()=>{project.dismiss();close()}}>忽略本批建议</Button>}
            <Button onClick={()=>setResult(undefined)}>重新选择范围</Button>
          </Flex>
        </>:project && <>
          <Flex wrap gap={8} align="center">
            <strong>{project.groupName??'当前项目'}</strong>
            {!discover && <Radio.Group size="small" optionType="button" value={range} disabled={waiting}
              options={[{value:'recent',label:'按会话'},{value:'pick',label:'勾选当前消息'}]}
              onChange={e=>setRange(e.target.value)}/>}
          </Flex>
          {range==='pick'?<>
            <span>已选 {seqs.length} 条，最多 192 条。这里只显示已加载的文本，需要更早内容时可在对话中向上翻页。</span>
            <div className="insight-rows">
              {messages.length>shown && <Button type="link" onClick={()=>setShown(n=>n+48)}>显示更早的消息</Button>}
              {messages.slice(-shown).map(m=><Checkbox key={m.seq} disabled={waiting || (seqs.length>=192 && !seqs.includes(m.seq))} checked={seqs.includes(m.seq)}
                onChange={e=>setSeqs(e.target.checked?[...seqs,m.seq]:seqs.filter(s=>s!==m.seq))}>
                <b>#{m.seq} {m.role==='user'?'提问':'回复'}</b>　{m.text.slice(0,200)}{m.text.length>200?'…':''}
              </Checkbox>)}
            </div>
          </>:<>
            <Select mode="multiple" aria-label="选择会话" maxCount={8} allowClear optionFilterProp="label"
              disabled={waiting} value={sessions} onChange={setSessions} placeholder="选择同一项目的会话"
              options={project.rows.map(item=>({value:item.id,label:item.title+(item.id===project.current.id?'（当前）':'')}))}/>
            <small>{discover?'选择 2 至 8 条会话，合并反复出现的流程与故障，检查相似的自有技能。':'可合并最多 8 条会话。'}每条从最近的问答开始，最多读取 4 页，总计约 60 KB。</small>
          </>}
          {discover && <>
            <Checkbox disabled={waiting} checked={project.auto} onChange={e=>project.setAuto(e.target.checked)}>在此设备上自动发现本项目的重复经验</Checkbox>
            <small>打开项目会话后，VACP 会用规则分析最近 8 条非运行中的会话。有建议时「提炼」显示红点。不会调用模型或自动保存。</small>
            {autoError && <Alert type="warning" title={'自动发现未完成，'+autoError}/>}
          </>}
          <Radio.Group value={gateway} disabled={waiting} onChange={e=>setGateway(e.target.value)}>
            <Radio value={false}>服务端规则整理</Radio>
            <Radio value={true} disabled={!settings.model}>{settings.model?'模型 · '+settings.model.alias:'无可用空间模型'}</Radio>
          </Radio.Group>
          <Alert type={gateway?'warning':'info'} showIcon
            title={gateway?'所选问答、标题和相关技能名称将发给空间模型并消耗额度':'只在 VACP 服务端整理，不调用模型'}
            description="只提取文本，尝试遮盖常见凭据。结果需自行核实，保存前请检查隐私。"/>
          <Flex justify="end"><Button type="primary" loading={waiting} disabled={range==='pick'?!seqs.length:sessions.length<(discover?2:1)}
            onClick={analyze}>{discover?'查找重复经验':'生成预览'}</Button></Flex>
        </>)}
    </Flex>
  </Modal>
}
