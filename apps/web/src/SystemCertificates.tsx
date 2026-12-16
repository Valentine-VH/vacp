import { useEffect, useRef, useState } from 'react'
import { serviceOrigin } from './service-origin'
import { Alert, Button, Card, Checkbox, Descriptions, Form, Input, Modal, Radio, Space, Spin, Tag, Typography } from 'antd'
import type { Api } from './mobile/transport'

type Certificate = {fingerprint:string;validFrom:string;validTo:string}
type Status = {state:'missing'|'invalid'|'expired'|'not_yet_valid'|'valid'; certificate:Certificate|null; storageIssue?:'changed'|'missing'|'invalid'|null;
  revision:string;origin:string|null;configuredOrigin:string|null;canImport:boolean;source:'system'|'deployment'}
type Preview = {id:string;origin:string;certificate:Certificate;expiresAt:string}
const path='system/certificates'
const labels={missing:'缺少证书',invalid:'证书或私钥无效',expired:'证书已过期',not_yet_valid:'证书尚未生效',valid:'有效'}
const storageLabels={missing:'持久化证书或私钥文件缺失',invalid:'持久化证书或私钥无效',changed:'磁盘证书与当前握手证书不同'}
const time=(s:string)=>new Date(s).toLocaleString('zh-CN')
const reason=(e:unknown)=>e instanceof Error ? e.message : '无法读取证书状态'

export function CertificateLoginNotice({api,managing=false}:{api:Api;managing?:boolean}) {
  const [status,setStatus]=useState<Status>()
  const [prompt,setPrompt]=useState(false)
  const [error,setError]=useState('')
  const prompted=useRef(false)
  useEffect(()=>{
    if (managing) {setPrompt(false);return}
    let live=true
    void api<Status>(path).then(value=>{
      if (!live) return
      setStatus(value);setError('')
      if ((value.state!=='valid' || value.storageIssue) && !prompted.current) {prompted.current=true;setPrompt(true)}
    }).catch(e=>{if(live)setError(reason(e))})
    return ()=>{live=false}
  },[api,managing])
  if (managing || (!error && (!status || (status.state==='valid' && !status.storageIssue)))) return null
  const title=error || (status?.storageIssue ? storageLabels[status.storageIssue] :
    status?.state==='missing' ? '尚未配置 DSH 配对证书' : 'DSH 配对'+labels[status!.state])
  const action=status?.state==='missing'?'前往创建证书':'打开证书管理'
  return <>
    <Alert type="warning" showIcon title={title} action={<Button href="#system-certificates" size="small">{action}</Button>}/>
    <Modal open={prompt && !error} title={title} okText={action} cancelText="稍后处理"
      onOk={()=>{setPrompt(false);window.location.hash='system-certificates'}} onCancel={()=>setPrompt(false)}>
      <p>{status?.storageIssue ? '当前握手仍使用已加载的证书。请在重启 API 前检查并确认持久化证书。' :
        '客户端的加密配对需要一张有效的服务证书。请确认公开地址并签发证书。'}</p>
    </Modal>
  </>
}

const fingerprint=(cert:Certificate)=><Typography.Text code style={{overflowWrap:'anywhere'}}
  copyable={{text:cert.fingerprint,tooltips:['复制证书指纹','已复制']}}>{cert.fingerprint}</Typography.Text>

export function SystemCertificates({api}:{api:Api}) {
  const [status,setStatus]=useState<Status>()
  const [refresh,setRefresh]=useState(0)
  const [error,setError]=useState('')
  const [saved,setSaved]=useState(false)
  const [editing,setEditing]=useState(false)
  const [origin,setOrigin]=useState('')
  const [source,setSource]=useState('generate')
  const [draft,setDraft]=useState<Preview>()
  const [inheritTrust,setInheritTrust]=useState(true)
  const [busy,setBusy]=useState(false)
  const [formError,setFormError]=useState('')
  useEffect(()=>{
    let live=true
    void api<Status>(path).then(value=>{if(live){setStatus(value);setError('')}})
      .catch(e=>{if(live)setError(reason(e))})
    return ()=>{live=false}
  },[api,refresh])
  const create=status?.state==='missing'
  const action=create?'创建证书':'更换证书'
  function edit() {
    setOrigin(status?.configuredOrigin ?? status?.origin ?? serviceOrigin())
    setSource('generate');setDraft(undefined);setInheritTrust(true);setFormError('');setSaved(false);setEditing(true)
  }
  async function submit() {
    if (busy || !status) return
    setBusy(true);setFormError('')
    try {
      if (!draft) {
        const preview=await api<Preview>(path+'/preview','POST',{origin:origin.trim(),source,revision:status.revision})
        setDraft(preview)
      } else {
        const next=await api<Status>(path+'/active','PUT',{id:draft.id,inheritTrust})
        setStatus(next);setSaved(true);setEditing(false);setDraft(undefined)
      }
    } catch(e) {
      setFormError(reason(e))
      if ([404,409].includes((e as {status?:number}).status ?? 0)) {setDraft(undefined);setRefresh(n=>n+1)}
    } finally {setBusy(false)}
  }
  return <Card title="DSH 配对证书" extra={<Button disabled={busy} onClick={()=>setRefresh(n=>n+1)}>刷新</Button>}>
    <Space orientation="vertical" size="middle" style={{width:'100%'}}>
      {error && <Alert type="error" title={error} showIcon/>}
      {saved && <Alert type="success" title="新证书已启用，DSH 安装包已同步发布" showIcon/>}
      {!status && !error && <Spin aria-label="正在读取证书"/>}
      {status && <>
        {status.storageIssue && <Alert type="warning" title={storageLabels[status.storageIssue]}
          description="当前握手继续使用已加载的证书。重启 API 前请修复存储或更换证书。" showIcon/>}
        <Descriptions column={1} size="small" items={[
          {key:'state',label:'证书状态',children:<Tag color={status.state==='valid'?'green':'orange'}>{labels[status.state]}</Tag>},
          {key:'origin',label:'公开下载地址',children:status.origin ?? '创建时设置'},
          ...(status.certificate ? [
            {key:'source',label:'来源',children:status.source==='system'?'超管已启用':'部署配置'},
            {key:'fingerprint',label:'SHA-256 指纹',children:fingerprint(status.certificate)},
            {key:'dates',label:'有效期',children:time(status.certificate.validFrom)+' 至 '+time(status.certificate.validTo)},
          ]:[]),
        ]}/>
        <Space wrap><Button type="primary" onClick={edit}>{action}</Button>
          {status.state==='valid' && <Button href="/api/v1/pairing/dsh/certificate.pem">下载公钥证书</Button>}</Space>
      </>}
    </Space>
    <Modal open={editing} title={action} onCancel={()=>{if(!busy)setEditing(false)}} cancelButtonProps={{disabled:busy}}
      okText={draft?(create?'确认创建并启用':'确认更换并启用'):'预览新证书'} confirmLoading={busy} onOk={()=>void submit()}>
      <Space orientation="vertical" size="middle" style={{width:'100%'}}>
        {formError && <Alert type="error" title={formError} showIcon/>}
        {draft ? <>
          <Descriptions column={1} size="small" items={[
            {key:'origin',label:'服务地址',children:draft.origin},
            {key:'fingerprint',label:'新证书指纹',children:fingerprint(draft.certificate)},
            {key:'validTo',label:'证书有效至',children:time(draft.certificate.validTo)},
          ]}/>
          <Typography.Text type="secondary">请在 {time(draft.expiresAt)} 前确认启用。</Typography.Text>
          {!create && draft.certificate.fingerprint!==status?.certificate?.fingerprint && <>
            <Alert type="warning" showIcon title="现有加密连接将重新握手"
              description="共用此证书的 Android 客户端需要核对新指纹。"/>
            {status?.state==='valid' && draft.origin===status.origin && <Checkbox checked={inheritTrust}
              disabled={busy} onChange={event=>setInheritTrust(event.target.checked)}>
              允许 DSH 插件通过旧证书验证并迁移指纹。旧密钥疑似泄露时取消勾选。
            </Checkbox>}
          </>}
        </>:<Form layout="vertical" disabled={busy}>
          <Form.Item label="公开下载地址" htmlFor="pairing-origin" extra="DSH 安装包会预置这个地址和对应的证书指纹。">
            <Input id="pairing-origin" type="url" value={origin} disabled={!!status?.configuredOrigin} onChange={e=>setOrigin(e.target.value)}/>
          </Form.Item>
          <Form.Item label="证书来源"><Radio.Group value={source} onChange={e=>setSource(e.target.value)} options={[
            {value:'generate',label:'在服务端生成（有效期一年）'},
            ...(status?.canImport?[{value:'configured',label:'使用部署配置的证书'}]:[]),
          ]}/></Form.Item>
        </Form>}
      </Space>
    </Modal>
  </Card>
}
