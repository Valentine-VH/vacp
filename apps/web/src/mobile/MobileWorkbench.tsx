import { useServiceRecovering } from '@vacp/mobile-ui'
import { Activity, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Flex, Form, Input, Segmented, Typography, theme } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { XProvider } from '@ant-design/x'
import xZhCN from '@ant-design/x/locale/zh_CN'
import { AppstoreOutlined, DownOutlined, FolderOutlined, MessageOutlined, RobotOutlined, TeamOutlined } from '@ant-design/icons'
import { AppearanceSettings, useAppearance, useNativeBack } from '@vacp/mobile-ui'
import ChatWorkbench from '../ChatWorkbench'
import { CertificateLoginNotice } from '../SystemCertificates'
import { AgentTeams } from '../AgentTeams'
import { ProjectBoard, type PendingChat } from '../ProjectBoard'
import { AgentDevices } from './MobileDevices'
import { TeamHostSettings } from '../TeamHostSettings'
import { useTeamCompletionNotifications, type TeamCompletion } from './TeamCompletionNotifications'
import { teamFeed } from './team-refresh'
import { openChatDrafts, forgetChatDrafts } from './chat-drafts'
import { ServerLinkContext, type ServerLink, WorkbenchContext, type Api, type User, type WorkbenchTransport } from './transport'
import { mobileBackgroundGraceMs, watch } from './watch'
import { createChatCompletionStream } from './chat-completion-stream'
import '@vacp/mobile-ui/style.css'
import './workbench.css'
import './chat-thread.css'

type Space = { id: string; name: string; role: string; permissions: string[] }
const tabs = [
  {id:'chat',label:'Chat',Icon:MessageOutlined}, {id:'agent-teams',label:'Team',Icon:TeamOutlined},
  {id:'projects',label:'项目',Icon:FolderOutlined},
  {id:'agent',label:'Agent',Icon:RobotOutlined}, {id:'more',label:'更多',Icon:AppstoreOutlined},
] as const
type Page = typeof tabs[number]['id']
const reason = (e: unknown) => e instanceof Error ? e.message : '连接失败，请重试'
const readPage = (): Page => tabs.find(tab=>tab.id===window.location.hash.slice(1))?.id ?? 'chat'
const workbenchLocale = {...zhCN,...xZhCN}

function AuthorizationCodeLogin({authorization,onLogin}: {
  authorization: NonNullable<WorkbenchTransport['authorization']>; onLogin: (user:User)=>void
}) {
  const [challenge,setChallenge]=useState('')
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const [attempt,setAttempt]=useState(0)
  useEffect(()=>{
    let active=true
    void authorization.request().then(value=>{if(active)setChallenge(value)}).catch(e=>{if(active)setError(reason(e))})
    return ()=>{active=false}
  },[authorization,attempt])
  async function open() {
    setBusy(true);setError('')
    try {
      const fresh=await authorization.request()
      setChallenge(fresh)
      await authorization.open(fresh)
    } catch(e) {setError(reason(e))}
    finally {setBusy(false)}
  }
  async function redeem({code}: {code:string}) {
    setBusy(true);setError('')
    try {onLogin(await authorization.redeem(code.trim(),challenge))}
    catch(e){setError((e as {status?:number}).status===401 ? '授权码无效、已使用或已过期，请重新打开授权页。' : reason(e))}
    finally {setBusy(false)}
  }
  const request='android:'+challenge
  return <Form layout="vertical" onFinish={redeem} requiredMark={false}>
    <Button block htmlType="button" disabled={!challenge || busy} onClick={()=>void open()}>打开授权页 ↗</Button>
    {challenge && <div className="mw-auth-request">
      <p>核对识别码 <Typography.Text code>{challenge.slice(0,8).toUpperCase()}</Typography.Text>，授权后返回这里。</p>
      <details><summary>在其他设备授权</summary><p>在同一服务的网页打开「Agent → 客户端授权」，粘贴此请求。</p>
        <Typography.Paragraph copyable={{text:request}}>{request}</Typography.Paragraph></details>
    </div>}
    {error && <Alert title={error} role="alert" type="error" action={!challenge && <Button onClick={()=>{setError('');setAttempt(n=>n+1)}}>重试</Button>}/>}
    <Form.Item name="code" label="一次性授权码" rules={[{required:true,message:'请粘贴授权页生成的授权码'},
      {pattern:/^(?:[a-f\d]{4}[ -]?){4}[a-f\d]{4}$/i,message:'请检查授权码是否完整'}]}>
      <Input autoComplete="one-time-code" autoCapitalize="characters" maxLength={30} placeholder="粘贴授权码" />
    </Form.Item>
    <Button block type="primary" htmlType="submit" disabled={!challenge} loading={busy}>使用授权码登录</Button>
  </Form>
}

export function MobileWorkbench({ transport, service, manage, updateSettings, serverLink, notificationSettings, notifyChatCompletion, notifyTeamCompletion, passwordAutofill }: {
  transport: WorkbenchTransport; serverLink?:ServerLink; service?: string; manage?: () => void; updateSettings?: import('react').ReactNode
  notificationSettings?: import('react').ReactNode
  notifyChatCompletion?: () => void
  notifyTeamCompletion?: (kind: TeamCompletion) => void
  passwordAutofill?: (enabled:boolean) => void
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
  const insecureWeb=!manage && !window.isSecureContext
  const [user,setUser] = useState<User>()
  const [busy,setBusy] = useState(true)
  const [error,setError] = useState('')
  const [attempt,setAttempt] = useState(0)
  const [loginMode,setLoginMode] = useState('password')
  const showPasswordForm=!insecureWeb && !user && (!transport.authorization || loginMode==='password')
  useEffect(()=>{
    if (!passwordAutofill || !showPasswordForm) return
    passwordAutofill(true)
    return ()=>passwordAutofill(false)
  },[passwordAutofill,showPasswordForm])
  useEffect(()=>{
    if(insecureWeb){setBusy(false);return}
    let live=true
    setBusy(true); setError('')
    void transport.api<User>('auth/me').then(value=>{if(live)setUser(value)}).catch(e=>{
      if(live && e?.status!==401)setError(reason(e))
    }).finally(()=>{if(live)setBusy(false)})
    return ()=>{live=false}
  },[transport,attempt,insecureWeb])
  useEffect(()=>{
    if(user)return
    const retry=()=>setAttempt(n=>n+1)
    window.addEventListener('vacp-reconnected',retry)
    return ()=>window.removeEventListener('vacp-reconnected',retry)
  },[user])
  const api:Api = useCallback(async <T,>(path:string, method?:string, body?:object) => {
    try { return await transport.api<T>(path,method,body) }
    catch(e) { if((e as {status?:number})?.status===401)setUser(undefined); throw e }
  },[transport])
  async function login(values:{email:string;password:string}) {
    setBusy(true);setError('')
    try {setUser(await transport.login(values.email.trim(),values.password))}
    catch(e){setError(reason(e))}
    finally{setBusy(false)}
  }
  async function logout() {
    setError('')
    try { await transport.logout();if(user) forgetChatDrafts(serverLink?.origin??window.location.origin,user.id);setUser(undefined) }
    catch(e){if(manage){if(user)forgetChatDrafts(serverLink?.origin??window.location.origin,user.id);setUser(undefined)}setError(reason(e))}
  }
  useNativeBack('detail',!user && loginMode==='code',()=>setLoginMode('password'))
  const night=mode==='night'
  return <ServerLinkContext.Provider value={serverLink}><XProvider locale={workbenchLocale} theme={{algorithm:night?theme.darkAlgorithm:theme.defaultAlgorithm,
    components:night?{Button:{primaryColor:'#102920'}}:undefined,
    token:{colorPrimary:night?'#77edbf':'#254ad6',borderRadius:12,controlHeight:40,
      colorText:night?'#edf7f5':'#182437',colorTextSecondary:night?'#a4bbba':'#526176',
      ...(night&&{colorBgBase:'#0c151a',colorBgContainer:'#132329',colorBgElevated:'#1a2a30'})}}}>
    <div ref={shell} className="mobile-workbench" data-mode={mode}>
      {insecureWeb ? <div className="mw-auth"><span className="mw-brand"><span className="vacp-whale" aria-hidden="true"/>VACP</span><h1>连接工作台</h1><p>请使用 HTTPS 网页登录。仅提供 HTTP 的服务可以在 VACP APK 中配对，使用证书指纹建立加密通道。</p></div> : user ? <Dashboard key={user.id} {...{user,transport,api,service,manage,logout,updateSettings,notificationSettings,notifyChatCompletion,notifyTeamCompletion}} /> :
        <div className="mw-auth"><span className="mw-brand"><span className="vacp-whale" aria-hidden="true"/>VACP</span><div className="mw-auth-form">
          <h1>登录工作台</h1>{service && <p>{service}</p>}
          {error && !recovering && <Alert type="error" title={error} action={<Button type="text" onClick={()=>setAttempt(n=>n+1)}>重试连接</Button>} />}
          {transport.authorization && <Segmented block aria-label="登录方式" value={loginMode} onChange={value=>{setLoginMode(value);setError('')}}
            options={[{value:'password',label:'账号密码'},{value:'code',label:'授权码登录'}]}/>}
          {transport.authorization && loginMode==='code' ? <AuthorizationCodeLogin authorization={transport.authorization} onLogin={setUser}/> : <Form layout="vertical" onFinish={login} requiredMark={false}>
            <Form.Item label="邮箱" name="email" rules={[{required:true,type:'email',message:'请填写有效邮箱'}]}><Input autoComplete="username" inputMode="email" /></Form.Item>
            <Form.Item label="密码" name="password" rules={[{required:true,message:'请填写密码'}]}><Input.Password autoComplete="current-password" /></Form.Item>
            <Button type="primary" block htmlType="submit" loading={busy}>登录</Button>
          </Form>}
          {manage ? <Button block type="text" onClick={manage}>管理服务连接</Button> : <a href="#workspace">注册或管理账号</a>}
          {updateSettings}
        </div></div>}
    </div>
  </XProvider></ServerLinkContext.Provider>
}

function CachedTab({active,children}:{active:boolean;children:import('react').ReactNode}) {
  const [visited,setVisited]=useState(active)
  if(active && !visited)setVisited(true)
  if(!active && !visited)return null
  return <Activity mode={active?'visible':'hidden'}>
    <main className="mw-page" data-active={active}>{children}</main>
  </Activity>
}

function Dashboard({user,transport,api,service,manage,logout,updateSettings,notificationSettings,notifyChatCompletion,notifyTeamCompletion}:{
  user:User;transport:WorkbenchTransport;api:Api;service?:string;manage?:()=>void;logout:()=>Promise<void>;updateSettings?:import('react').ReactNode
  notificationSettings?: import('react').ReactNode
  notifyChatCompletion?: () => void
  notifyTeamCompletion?: (kind: TeamCompletion) => void
}) {
  const [page,setPage]=useState<Page>(readPage)
  const [spaces,setSpaces]=useState<Space[]>([])
  const [spaceId,setSpaceId]=useState('')
  const [error,setError]=useState('')
  const [loading,setLoading]=useState(true)
  const [reload,setReload]=useState(0)
  const [creatingSpace,setCreatingSpace]=useState(false)
  const [savingSpace,setSavingSpace]=useState(false)
  const [spaceCreationError,setSpaceCreationError]=useState('')
  const [initialDevice,setInitialDevice]=useState<{id:string;visit:number;view:'mine'|'space';workspaceId:string;session?:PendingChat}>()
  const space=spaces.find(item=>item.id===spaceId)
  const canCreateSpace=user.platformRole==='super_admin' || user.platformRole==='admin'
  const serviceOrigin=useContext(ServerLinkContext)?.origin??window.location.origin
  const baseContext=useMemo(()=>({transport,compact:true,drafts:openChatDrafts(serviceOrigin,user.id),navigation:new Map<string,string>()}),[transport,spaceId,serviceOrigin,user.id])
  const chatStream=useMemo(()=>notifyChatCompletion && createChatCompletionStream(
    (path,receive,lost,requestPath)=>watch(transport,path,receive,lost,{backgroundGraceMs:mobileBackgroundGraceMs,requestPath}),notifyChatCompletion
  ),[transport,spaceId,notifyChatCompletion])
  useEffect(()=>()=>chatStream?.close(),[chatStream])
  const roomFeed=useMemo(()=>teamFeed(transport,api,serviceOrigin,user.id,mobileBackgroundGraceMs),[transport,api,spaceId,serviceOrigin,user.id])
  const retryTeamNotifications=useTeamCompletionNotifications({workspaceId:space?.id,transport,notify:notifyTeamCompletion})
  const ctx=useMemo(()=>({...baseContext,chatStream}),[baseContext,chatStream])
  const tabApi:Api=useMemo(()=>{
    let devices:Promise<unknown>|undefined
    let expires=0
    return <T,>(path:string,method?:string,body?:object):Promise<T>=>{
      if(path!=='dsh-conversations/devices' || (method && method!=='GET'))return api<T>(path,method,body)
      if(!devices || Date.now()>=expires){
        expires=Infinity
        devices=api<T>(path).then(result=>{expires=Date.now()+1500;return result},
          error=>{devices=undefined;throw error})
      }
      return devices as Promise<T>
    }
  },[api,spaceId])
  useEffect(()=>{
    let live=true
    setLoading(true)
    void api<Space[]>('workspaces').then(items=>{
      if(!live)return
      setSpaces(items);setSpaceId(id=>items.find(w=>w.id===id)?.id??items[0]?.id??'');setError('')
    }).catch(e=>{if(live)setError(reason(e))}).finally(()=>{if(live)setLoading(false)})
    return ()=>{live=false}
  },[api,reload])
  useEffect(()=>{
    const change=()=>setPage(readPage())
    window.addEventListener('hashchange',change)
    return ()=>window.removeEventListener('hashchange',change)
  },[])
  const recovering=useServiceRecovering()
  useEffect(()=>{
    const refresh=()=>setReload(n=>n+1)
    window.addEventListener('vacp-reconnected',refresh)
    return ()=>window.removeEventListener('vacp-reconnected',refresh)
  },[])
  const [returnToAgent,setReturnToAgent]=useState(false)
  useNativeBack('page',page==='chat' && returnToAgent,()=>go('agent'))
  function go(next:Page){setReturnToAgent(false);setPage(next);window.location.hash=next}
  async function createSpace(values:{name:string}) {
    setSavingSpace(true)
    setSpaceCreationError('')
    try {
      const created=await api<Space>('workspaces','POST',values)
      setSpaces(items=>[...items,created])
      setSpaceId(created.id)
      setCreatingSpace(false)
    } catch(error) {
      setSpaceCreationError(reason(error))
    } finally {
      setSavingSpace(false)
    }
  }
  return <WorkbenchContext.Provider value={ctx}>
    <header className="mw-bar"><span className="mw-brand"><span className="vacp-whale" aria-hidden="true"/>VACP</span>
      <label className="mw-space"><FolderOutlined/><select aria-label="VACP 工作空间" value={spaceId} onChange={event=>{
        setInitialDevice(undefined);setSpaceId(event.target.value)
      }}>{spaces.length ? spaces.map(item=><option key={item.id} value={item.id}>{item.name}</option>) : <option value="">无工作空间</option>}</select><DownOutlined aria-hidden="true"/></label></header>
    {!manage && user.platformRole==='super_admin' && <CertificateLoginNotice api={api}/>}
    <section key={spaceId} style={{display:'contents'}}>
      {error && !recovering && <Alert type="warning" title={error} action={<Button size="small" onClick={()=>setReload(n=>n+1)}>重试</Button>}/>}
      <CachedTab active={page==='chat'}><ChatWorkbench key={initialDevice?.visit} api={tabApi}
        initialSession={initialDevice?.workspaceId===spaceId ? initialDevice.session : undefined}
        initialDevice={initialDevice?.workspaceId===spaceId ? initialDevice?.id : undefined}
        initialDeviceView={initialDevice?.workspaceId===spaceId ? initialDevice?.view : undefined} workspace={space} user={user} feed={roomFeed}/></CachedTab>
      <CachedTab active={page==='agent-teams'}>{space ? <AgentTeams key={space.id} workspaceId={space.id} userId={user.id} userName={user.nickname??user.email}
        writable={space.role!=='viewer'} canManage={space.permissions.includes('members:manage')} canMaintain={space.permissions.includes('team:manage')} api={api} feed={roomFeed}/> : <p>{loading?'正在读取工作空间…':'加入工作空间后可使用 Team。'}</p>}</CachedTab>
      <CachedTab active={page==='projects'}>{space ? <ProjectBoard key={space.id} workspaceId={space.id} api={api} writable={space.role!=='viewer'}
        onChat={session=>{setInitialDevice(prev=>({id:session.deviceId,workspaceId:space.id,view:'space',visit:(prev?.visit??0)+1,session}));go('chat')}}/>
        : <p>{loading?'正在读取工作空间…':'加入工作空间后可使用项目。'}</p>}</CachedTab>
      <CachedTab active={page==='agent'}><AgentDevices api={tabApi} workspaceId={spaceId} userId={user.id} webAuthorization={!manage}
        canManageTags={!manage && !!space?.permissions.includes('members:manage')} open={(id,view)=>{
        setInitialDevice(prev=>({id,view,workspaceId:spaceId,visit:(prev?.visit??0)+1}));go('chat');setReturnToAgent(true)
      }}/>
        {space && space.role!=='viewer' && <TeamHostSettings key={space.id} workspaceId={space.id} workspaceName={space.name} api={api}/>}</CachedTab>
      <CachedTab active={page==='more'}><h1>更多</h1>
        <section className="mw-settings-group" aria-labelledby="mw-connection-settings">
          <h2 id="mw-connection-settings">连接与工作空间</h2>
          <div className="mw-block mw-settings-card">
            {service && <strong>{service}</strong>}
            <Flex gap={8} wrap>{manage ? <Button onClick={manage}>管理服务连接</Button> : <>
              <Button href="#workspace">工作空间管理</Button>{space && <Button href="#apps">下载 Android App</Button>}
            </>}</Flex>
          </div>
        {canCreateSpace && <div className="mw-block">
          {creatingSpace ? <Form layout="vertical" onFinish={createSpace} disabled={savingSpace}>
            {spaceCreationError && <Alert type="error" title={spaceCreationError}/>}
            <Form.Item name="name" label="工作空间名称" rules={[{required:true,whitespace:true}]}>
              <Input maxLength={80}/>
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={savingSpace}>创建工作空间</Button>
            <Button type="link" onClick={()=>{setCreatingSpace(false);setSpaceCreationError('')}}>取消</Button>
          </Form> : <Button onClick={()=>setCreatingSpace(true)}>新建工作空间</Button>}
        </div>}
        </section>
        <section className="mw-settings-group" aria-labelledby="mw-display-settings">
          <h2 id="mw-display-settings">体验</h2>
          <div className="mw-block"><AppearanceSettings/></div>
          {notificationSettings}
          {retryTeamNotifications}
        </section>
        {updateSettings && <section className="mw-settings-group" aria-labelledby="mw-about-settings">
          <h2 id="mw-about-settings">版本</h2>{updateSettings}
        </section>}
        <section className="mw-settings-group" aria-labelledby="mw-account-settings">
          <h2 id="mw-account-settings">账号</h2>
          <div className="mw-block mw-settings-card">
            <strong>{user.nickname?.trim() || user.email}</strong>
            {user.nickname?.trim() && <small>{user.email}</small>}
            <Button danger onClick={()=>void logout()}>退出登录</Button>
          </div>
          {manage && <DeviceGrants api={api}/>}
        </section>
      </CachedTab>
    </section>
    <nav className="mw-nav" aria-label="应用导航">{tabs.map(({id,label,Icon})=><button key={id} aria-current={page===id?'page':undefined} onClick={()=>go(id)}><span className="mw-tab-icon" aria-hidden="true"><Icon/></span>{label}</button>)}</nav>
  </WorkbenchContext.Provider>
}

function DeviceGrants({api}:{api:Api}) {
  type Grant={id:string;device:string;current:boolean}
  const [grants,setGrants]=useState<Grant[]>([])
  const [error,setError]=useState('')
  const [rev,setRev]=useState(0)
  useEffect(()=>{
    let live=true
    void api<Grant[]>('mobile-devices').then(value=>{if(live){setGrants(value);setError('')}}).catch(e=>{if(live)setError(reason(e))})
    return ()=>{live=false}
  },[api,rev])
  return <section className="mw-block"><h2>移动端登录</h2>{error&&<p role="alert">{error}</p>}
    {grants.map(g=><div className="mw-grant" key={g.id}>{g.device}
      {g.current?<small>此设备</small>:<Button size="small" onClick={async()=>{
        try {await api('mobile-devices/'+g.id,'DELETE');setRev(n=>n+1)} catch(e){setError(reason(e))}
      }}>撤销</Button>}</div>)}</section>
}
