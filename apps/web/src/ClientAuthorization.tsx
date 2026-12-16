import { useEffect, useState } from 'react'
import { Alert, Button, Card, Checkbox, Form, Input, Spin, Typography } from 'antd'
import { ArrowLeftOutlined } from '@ant-design/icons'
import type { User } from '@vacp/mobile-workbench/transport'
import { webApi } from './webTransport'

const names = { android: 'VACP 安卓 App', dsh: 'DeepSeek Harness 插件' } as const
function readRequest(value: string) {
  const match = /^(android|dsh):([a-f0-9]{64})$/.exec(value.trim())
  return match ? {client: match[1] as keyof typeof names, challenge: match[2]} : undefined
}

export default function ClientAuthorization({hash}: {hash: string}) {
  const input = new URLSearchParams(hash.split('?')[1]).get('request') ?? ''
  return <AuthorizationRequest key={input} input={input}/>
}

function AuthorizationRequest({input}: {input:string}) {
  const request = readRequest(input)
  const [user,setUser] = useState<User>()
  const [busy,setBusy] = useState(true)
  const [error,setError] = useState('')
  const [grant,setGrant] = useState<{code: string; expiresAt: string}>()
  const [expired,setExpired] = useState(false)
  const [confirmed,setConfirmed] = useState(false)
  const secure = window.isSecureContext
  useEffect(()=>{
    if (!request) return
    let active = true
    void webApi<User>('auth/me').then(result=>{if(active)setUser(result)}).catch(cause=>{
      if(active && cause.status!==401)setError('无法读取网页登录状态，请刷新重试。')
    }).finally(()=>{if(active)setBusy(false)})
    return ()=>{active=false}
  },[input])
  useEffect(()=>{
    if (!grant) return
    const timer=window.setTimeout(()=>setExpired(true),Math.max(0,Date.parse(grant.expiresAt)-Date.now()))
    return ()=>window.clearTimeout(timer)
  },[grant])

  async function act(action: ()=>Promise<void>) {
    setBusy(true);setError('')
    try { await action() }
    catch(cause) {
      if ((cause as {status?: number}).status===401) setUser(undefined)
      setError(cause instanceof Error ? cause.message : '请求失败，请重试。')
    } finally { setBusy(false) }
  }
  async function approve() {
    if (!request || !user || (!secure && !confirmed)) return
    const result = await webApi<{code:string;expiresAt:string}>('auth/client-codes','POST',{...request,userId:user.id,console:request.client==='dsh'})
    setExpired(false);setGrant(result)
  }
  const code = grant && !expired ? grant.code : undefined
  return <main className="client-authorization"><Card
    title={<span className="client-authorization-brand"><span className="vacp-whale" aria-hidden="true"/> VACP</span>}
    extra={<Button type="link" href="#agent" icon={<ArrowLeftOutlined/>}>返回 Agent 设备</Button>}>
    <Typography.Title level={2}>客户端授权</Typography.Title>
    {!request ? <Form layout="vertical" onFinish={({value}: {value:string})=>{
      if (!readRequest(value)) {setError('请复制客户端显示的完整授权请求。');return}
      location.hash='authorize?'+new URLSearchParams({request:value.trim()})
    }}>
      <Form.Item name="value" label="客户端授权请求" rules={[{required:true,message:'请粘贴授权请求'}]}
        extra="在 DSH 或安卓 App 选择「授权码登录」，复制授权请求到这里。"><Input autoComplete="off" /></Form.Item>
      <Button type="primary" htmlType="submit">继续</Button>
    </Form> : <>
      <p>正在为 <strong>{names[request.client]}</strong> 授权。请与客户端核对识别码 <Typography.Text code>{request.challenge.slice(0,8).toUpperCase()}</Typography.Text>。</p>
      {busy && !user ? <Spin aria-label="正在读取账号" /> : !user && !secure ? <>
        <Alert type="info" title="此浏览器尚未登录当前服务" description="请在已登录同一服务的浏览器中打开本页，或在 HTTPS 控制台的「Agent → 客户端授权」粘贴下方请求。"/>
        <Typography.Paragraph copyable={{text:input}} code>{input}</Typography.Paragraph>
      </> : !user ? <Form layout="vertical" onFinish={values=>act(async()=>{
        setUser(await webApi<User>('auth/login','POST',values))
      })}>
        <Form.Item name="email" label="VACP 邮箱" rules={[{required:true,type:'email',message:'请填写有效邮箱'}]}>
          <Input autoComplete="username" type="email" /></Form.Item>
        <Form.Item name="password" label="密码" rules={[{required:true,message:'请填写密码'}]}>
          <Input.Password autoComplete="current-password" /></Form.Item>
        <Button type="primary" htmlType="submit" loading={busy}>登录后继续</Button>
      </Form> : code ? <section aria-live="polite">
        <Typography.Title level={4}>返回客户端，粘贴授权码</Typography.Title>
        <Typography.Paragraph className="client-authorization-code" copyable={{text:code}}>{code}</Typography.Paragraph>
        <p>授权码限用一次，有效至 {new Date(grant!.expiresAt).toLocaleTimeString('zh-CN')}。</p>
      </section> : <>
        {expired && <Alert type="warning" title="授权码已过期，可以重新生成。" />}
        <p>授权账号 <strong>{user.email}</strong></p>
        <p>{request.client==='android' ? '允许该 App 以你的身份使用 Chat、Team 和 Agent。' : '允许此 DSH 插件访问工作空间、模型和工具，并以你的账号免登录打开 VACP-Console，包含你拥有的管理权限。'}</p>
        {!secure && <Alert type="warning" title="当前网页通过 HTTP 连接" description={<>
          请在可信网络中操作，网页授权信息可能被截获或篡改。<br/>
          <Checkbox checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}>我已核对客户端识别码，并信任当前网络</Checkbox>
        </>}/>}
        <Button type="primary" loading={busy} disabled={!secure && !confirmed} onClick={()=>void act(approve)}>同意授权并生成授权码</Button>
      </>}
    </>}
    {error && <Alert role="alert" type="error" title={error} />}
  </Card></main>
}
