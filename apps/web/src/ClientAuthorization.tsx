import {MemberName} from './components/MemberName'
import { useEffect, useState } from 'react'
import { Alert, Button, Card, Checkbox, Form, Input, Spin, Typography } from 'antd'
import { ArrowLeftOutlined, CheckOutlined, CopyOutlined } from '@ant-design/icons'
import type { User } from '@vacp/mobile-workbench/transport'
import { webApi } from './webTransport'

const names = { android: 'VACP 安卓 App', dsh: 'DeepSeek Harness 插件' } as const
function readRequest(value: string) {
  const match = /^(android|dsh):([a-f0-9]{64})$/.exec(value.replace(/\s/g,''))
  return match ? {client: match[1] as keyof typeof names, challenge: match[2]} : undefined
}

export default function ClientAuthorization({hash}: {hash: string}) {
  const input = new URLSearchParams(hash.split('?')[1]).get('request') ?? ''
  return <AuthorizationRequest key={input} input={input}/>
}

function AuthorizationRequest({input}: {input:string}) {
  const request = readRequest(input)
  const [user,setUser] = useState<User>()
  const [sessionCheck,setSessionCheck] = useState(0)
  const [busy,setBusy] = useState(true)
  const [error,setError] = useState('')
  const [grant,setGrant] = useState<{code: string; expiresAt: string}>()
  const [expired,setExpired] = useState(false)
  const [confirmed,setConfirmed] = useState(false)
  const secure = window.isSecureContext
  useEffect(()=>{
    if (!request) return
    let active = true
    setBusy(true)
    setError('')
    void webApi<User>('auth/me').then(result=>{if(active)setUser(result)}).catch(cause=>{
      if (!active) return
      if (cause.status!==401) setError('无法读取网页登录状态，请刷新重试。')
      else if (sessionCheck) setError('尚未检测到登录，请确认在同一浏览器登录了当前服务。')
    }).finally(()=>{if(active)setBusy(false)})
    return ()=>{active=false}
  },[input,sessionCheck])
  useEffect(()=>{
    if (!request || user || busy || secure) return
    const check=()=>setSessionCheck(value=>value+1)
    window.addEventListener('focus',check)
    return ()=>window.removeEventListener('focus',check)
  },[input,user,busy,secure])
  useEffect(()=>{
    if (!grant) return
    const timer=window.setTimeout(()=>setExpired(true),Math.max(0,Date.parse(grant.expiresAt)-Date.now()))
    return ()=>window.clearTimeout(timer)
  },[grant])

  async function act(action: ()=>Promise<void>) {
    setBusy(true);setError('')
    try { await action() }
    catch(cause) {
      if ((cause as {status?: number}).status===401) {setUser(undefined);setConfirmed(false)}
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
    {!request ? <Form layout="vertical" onValuesChange={()=>setError('')} onFinish={({value}: {value:string})=>{
      const parsed=readRequest(value)
      if (!parsed) {
        setError(/^[a-f0-9]{20}$/i.test(value.replace(/[\s-]/g,''))
          ? '这是一次性授权码，请粘贴回发起授权的客户端。'
          : '请复制完整的授权请求，保留开头的 dsh: 或 android:。')
        return
      }
      location.hash='authorize?'+new URLSearchParams({request:parsed.client+':'+parsed.challenge})
    }}>
      <p>在 DSH 或安卓 App 选择「授权码登录」，将客户端的完整授权请求粘贴到这里。</p>
      <Form.Item name="value" label="客户端授权请求" rules={[{required:true,message:'请粘贴授权请求'}]}>
        <Input.TextArea autoSize={{minRows:2,maxRows:4}} autoComplete="off" spellCheck={false}
          placeholder="以 dsh: 或 android: 开头" />
      </Form.Item>
      <Button type="primary" htmlType="submit">继续核对</Button>
    </Form> : <>
      {!code && <p>已收到 <strong>{names[request.client]}</strong> 的授权请求。请核对客户端显示的识别码 <Typography.Text code>{request.challenge.slice(0,8).toUpperCase()}</Typography.Text>。</p>}
      {busy && !user ? <Spin aria-label="正在读取账号" /> : !user && !secure ? <>
        <Alert type="info" showIcon title="尚未生成一次性授权码" description="当前浏览器尚未登录此服务。请在同一浏览器的 Web 控制台登录后返回本页，再确认授权。"/>
        <div className="client-authorization-actions">
          <Button href="#agent" target="_blank" rel="noopener noreferrer">打开 Web 控制台 ↗</Button>
          <Button type="primary" onClick={()=>setSessionCheck(value=>value+1)}>我已登录，继续</Button>
        </div>
        <Typography.Paragraph type="secondary">本页使用 HTTP。如果已在同一服务的 HTTPS 控制台登录，请在「Agent → 客户端授权」粘贴从{request.client==='dsh'?' DSH ':'安卓 App '}复制的授权请求。</Typography.Paragraph>
      </> : !user ? <Form layout="vertical" onFinish={values=>act(async()=>{
        setUser(await webApi<User>('auth/login','POST',values))
      })}>
        <Form.Item name="email" label="VACP 邮箱" rules={[{required:true,type:'email',message:'请填写有效邮箱'}]}>
          <Input autoComplete="username" type="email" /></Form.Item>
        <Form.Item name="password" label="密码" rules={[{required:true,message:'请填写密码'}]}>
          <Input.Password autoComplete="current-password" /></Form.Item>
        <Button type="primary" htmlType="submit" loading={busy}>登录后继续</Button>
      </Form> : code ? <section aria-live="polite">
        <Typography.Title level={4}>一次性授权码已生成</Typography.Title>
        <p>请将下方 5 组授权码复制回发起请求的 <strong>{names[request.client]}</strong>，粘贴到「一次性授权码」输入框。</p>
        <Typography.Paragraph className="client-authorization-code" copyable={{
          text:code, tooltips:['复制一次性授权码','已复制'],
          icon:[<span key="copy"><CopyOutlined/> 复制授权码</span>,<span key="done"><CheckOutlined/> 已复制</span>],
        }}><span>{code}</span></Typography.Paragraph>
        <p>授权码仅限使用一次，有效至 {new Date(grant!.expiresAt).toLocaleTimeString('zh-CN')}。请勿分享给他人。</p>
      </section> : <>
        {expired && <Alert type="warning" title="授权码已过期，可以重新生成。" />}
        <p>授权账号 <MemberName person={user} showEmail/></p>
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
