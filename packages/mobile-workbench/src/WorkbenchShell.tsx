import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Alert, Button, Form, Input, Segmented, Typography, theme } from 'antd'
import { LinkOutlined, LockOutlined, MailOutlined } from '@ant-design/icons'
import zhCN from 'antd/locale/zh_CN'
import { XProvider } from '@ant-design/x'
import xZhCN from '@ant-design/x/locale/zh_CN'
import { useAppearance, useNativeBack, useServiceRecovering } from '@vacp/mobile-ui'
import { ServerLinkContext, type ServerLink, type WorkbenchTransport } from './transport'
import { createWorkbenchSession, type LoginForm, type WorkbenchSession } from './session'
import '@vacp/mobile-ui/style.css'
import './shell.css'

export type { WorkbenchSession } from './session'

export type WorkbenchClient = {
  transport: WorkbenchTransport
  serverLink?: ServerLink
  service?: string
  manage?: () => void
  updateSettings?: ReactNode
  passwordAutofill?: (enabled: boolean) => void
}

const workbenchLocale = {...zhCN,...xZhCN}

function AuthorizationCodeFields({challenge, busy, open}: LoginForm) {
  const request='android:'+challenge
  return <>
    <Button block htmlType="button" disabled={!challenge || !!busy} onClick={()=>void open()}>打开授权页 ↗</Button>
    {challenge && <div className="mw-auth-request">
      <p>核对识别码 <Typography.Text code>{challenge.slice(0,8).toUpperCase()}</Typography.Text>，授权后返回这里。</p>
      <details><summary>在其他设备授权</summary><p>在同一服务的网页打开「Agent → 客户端授权」，粘贴此请求。</p>
        <Typography.Paragraph copyable={{text:request}}>{request}</Typography.Paragraph></details>
    </div>}
    <Form.Item name="code" label="一次性授权码" rules={[{required:true,message:'请粘贴授权页生成的授权码'},
      {pattern:/^(?:[a-f\d]{4}[ -]?){4}[a-f\d]{4}$/i,message:'请检查授权码是否完整'}]}>
      <Input autoComplete="one-time-code" autoCapitalize="characters" maxLength={30} placeholder="粘贴授权码" />
    </Form.Item>
    <Button block type="primary" htmlType="submit" disabled={!challenge || busy==='request'} loading={busy==='login'}>使用授权码登录</Button>
  </>
}

export function WorkbenchShell({ transport, service, manage, updateSettings, serverLink, passwordAutofill,
  clearDrafts, children, httpAccepted=false }: WorkbenchClient & {
  httpAccepted?: boolean
  clearDrafts: (origin: string, userId: string) => void
  children: (session: WorkbenchSession) => ReactNode
}) {
  const {mode} = useAppearance()
  const shell = useRef<HTMLDivElement>(null)
  useLayoutEffect(()=>{
    const viewport = window.visualViewport
    const element = shell.current
    if (!viewport || !element) return
    // Some mobile browsers resize only the visual viewport when the keyboard opens.
    const resize = ()=>{
      if (viewport.scale === 1) element.style.setProperty('--mw-visible-height',viewport.height+'px')
      else element.style.removeProperty('--mw-visible-height')
    }
    resize()
    viewport.addEventListener('resize',resize)
    return ()=>viewport.removeEventListener('resize',resize)
  },[])
  const recovering=useServiceRecovering()
  const insecureWeb = transport.platform !== 'android' && !window.isSecureContext && !(httpAccepted && window.location.protocol==='http:')
  const [view,setView] = useState<LoginForm | WorkbenchSession>()
  const forget=useRef(clearDrafts)
  useLayoutEffect(()=>{forget.current=clearDrafts},[clearDrafts])
  const origin=serverLink?.origin??window.location.origin
  useLayoutEffect(()=>{
    if(insecureWeb) return
    setView(undefined)
    const session=createWorkbenchSession(transport,setView,id=>forget.current(origin,id))
    const restore=()=>void session.restore()
    queueMicrotask(restore)
    window.addEventListener('vacp-reconnected',restore)
    return ()=>{
      session.close()
      window.removeEventListener('vacp-reconnected',restore)
    }
  },[transport,insecureWeb,origin])
  const form=view && 'mode' in view ? view : undefined
  const showPasswordForm=!insecureWeb && form?.mode==='password'
  useEffect(()=>{
    if (!passwordAutofill || !showPasswordForm) return
    passwordAutofill(true)
    return ()=>passwordAutofill(false)
  },[passwordAutofill,showPasswordForm])
  useNativeBack('detail',form?.mode==='code',()=>form?.switchMode('password'))
  const night=mode==='night'
  return <ServerLinkContext.Provider value={serverLink}><XProvider locale={workbenchLocale}
    modal={{centered:true,className:'mw-dialog'}}
    theme={{algorithm:night?theme.darkAlgorithm:theme.defaultAlgorithm,
    components:night?{Button:{primaryColor:'#102920'}}:undefined,
    token:{colorPrimary:night?'#77edbf':'#254ad6',borderRadius:12,controlHeight:44,
      fontFamily:'Inter, "Microsoft YaHei UI", system-ui, sans-serif',
      colorText:night?'#eff8f5':'#162238',colorTextSecondary:night?'#a9bfbe':'#56667e',
      colorError:night?'#ff9898':'#b93440',colorErrorText:night?'#ff9898':'#b93440',
      colorBorder:night?'#3b5359':'#d8e0eb',colorBorderSecondary:night?'#30454a':'#e6ebf2',
      colorTextPlaceholder:night?'#9eb2b3':'#64738b',
      ...(night&&{colorBgBase:'#0c151a',colorBgContainer:'#132329',colorBgElevated:'#1a2a30'})}}}>
    <div ref={shell} className="mobile-workbench" data-mode={mode}>
      {insecureWeb ? <div className="mw-auth" role="alert">
        请先在<a href="/m/">移动工作台入口</a>核对服务地址并选择连接方式。
      </div> :
        !view ? <div className="mw-auth" role="status">正在连接工作台…</div> :
        'user' in view ? children(view) :
        <div className="mw-auth"><span className="mw-brand"><span className="vacp-whale" aria-hidden="true"/>VACP</span><div className="mw-auth-form">
          <h1>登录工作台</h1>{service && <p>{service}</p>}
          {httpAccepted && <Alert type="warning" title="HTTP 连接未加密，请核对服务地址" description={window.location.host}/>}
          {view.error && !recovering && <Alert type="error" role="alert" title={view.error} action={view.retry &&
            <Button type="text" onClick={view.retry}>{view.mode==='code'?'重试':'重试连接'}</Button>} />}
          {transport.authorization && <Segmented block aria-label="登录方式" value={view.mode} disabled={!!view.busy} onChange={view.switchMode}
            options={[{value:'password',label:'账号密码'},{value:'code',label:'授权码登录'}]}/>}
          <Form layout="vertical" onFinish={view.submit} onValuesChange={view.edit} requiredMark={false} preserve>
            {view.mode==='code' ? <AuthorizationCodeFields {...view}/> : <>
              <Form.Item label="邮箱" name="email" rules={[{required:true,type:'email',message:'请填写有效邮箱'}]}>
                <Input prefix={<MailOutlined aria-hidden/>} autoComplete="username" inputMode="email" autoCapitalize="none" placeholder="输入邮箱地址"/>
              </Form.Item>
              <Form.Item label="密码" name="password" rules={[{required:true,message:'请填写密码'}]}>
                <Input.Password prefix={<LockOutlined aria-hidden/>} autoComplete="current-password" placeholder="输入密码"/>
              </Form.Item>
              <Button type="primary" block htmlType="submit" autoInsertSpace={false} loading={view.busy==='login'}>登录</Button>
            </>}
          </Form>
          {manage ? <Button block type="text" icon={<LinkOutlined/>} onClick={manage} disabled={!!view.busy}>管理服务连接</Button>
            : <Button block type="link" href="#workspace">注册或管理账号</Button>}
          {updateSettings}
        </div></div>}
    </div>
  </XProvider></ServerLinkContext.Provider>
}
