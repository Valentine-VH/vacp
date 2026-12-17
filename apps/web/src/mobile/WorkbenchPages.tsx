import { BackendPausedError } from '../backendConnection'
import { useNativeBack, useServiceRecovering, AppearanceSettings } from '@vacp/mobile-ui'
import { Suspense, useCallback, useContext, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { Alert, Button, Form, Input, Modal } from 'antd'
import { FolderAddOutlined, LinkOutlined, LogoutOutlined, RightOutlined, UserOutlined } from '@ant-design/icons'
import { CachedTab, TabNavigation, WorkbenchBar, type WorkbenchSession } from '@vacp/mobile-workbench'
import { mobilePage, type MobilePage as Page } from '@vacp/mobile-workbench/routes'
import { preferredSpace, rememberSpace } from '../navigation'
import { isAccessDenied } from './access-denied'
import ChatWorkbench from '../ChatWorkbench'
import { useProjectFeed } from '../project-feed'
import { AgentDevices, AgentTeams, ProjectBoard } from './secondary-pages'
import { conversationIndex, type MobileTarget } from './conversation-index'
import { PullIndicator, useRefreshRequests } from './pull-refresh'
import type { WorkbenchProps } from './MobileWorkbench'
import { useTeamCompletionNotifications, type TeamCompletion } from './TeamCompletionNotifications'
import { teamFeed } from './team-refresh'
import { openChatDrafts } from './chat-drafts'
import { ServerLinkContext, WorkbenchContext, useWorkbenchSelection, type Api } from './transport'
import { mobileBackgroundGraceMs, watch } from './watch'
import { createChatCompletionStream } from './chat-completion-stream'
import './workbench.css'
import './chat-thread.css'

type Space = { id: string; name: string; role: string; permissions: string[] }
const reason = (e: unknown) => e instanceof Error ? e.message : '连接失败，请重试'
const readPage = (): Page => mobilePage(window.location.hash) ?? 'chat'

export default function WorkbenchPages({user,transport,api:serviceApi,service,manage,accountActions=true,WebDirectory,CertificateLoginNotice,logout,updateSettings,
  notificationSettings,notifyChatCompletion,notifyTeamCompletion,notificationTarget,consumeNotification}: WorkbenchProps & WorkbenchSession) {
  const {read:api,refresh:pull,revision:pullRefresh}=useRefreshRequests(serviceApi)
  const [page,setPage]=useState<Page>(readPage)
  const web = transport.platform === 'web'
  const [spaces,setSpaces]=useState<Space[]>([])
  const [spaceId,setSpaceId]=useState('')
  const [error,setError]=useState('')
  const [loading,setLoading]=useState(true)
  const [reload,setReload]=useState(0)
  const [creatingSpace,setCreatingSpace]=useState(false)
  const [savingSpace,setSavingSpace]=useState(false)
  const [spaceCreationError,setSpaceCreationError]=useState('')
  const [confirmLogout,setConfirmLogout]=useState(false)
  const [loggingOut,setLoggingOut]=useState(false)
  const [logoutError,setLogoutError]=useState('')
  const cancelSpace=()=>{setCreatingSpace(false);setSpaceCreationError('')}
  useNativeBack('detail',page==='more' && creatingSpace,()=>{if(!savingSpace)cancelSpace()})
  useNativeBack('popup',confirmLogout,()=>{if(!loggingOut)setConfirmLogout(false)})
  type Visit={id:string;visit:number;workspaceId:string}
  const [initialDevice,setInitialDevice]=useState<Visit & {view:'mine'|'space';session?:{id:string;group:string}}>()
  const [initialRoom,setInitialRoom]=useState<Visit>()
  const [initialTask,setInitialTask]=useState<Visit>()
  const [returnTo,setReturnTo]=useState<Page>()
  const [notice,setNotice]=useState('')
  // A visit belongs to one workspace. A notification may switch workspaces
  // without using the picker, including when another tab holds a hidden visit.
  const switchWorkspace=useCallback((next:string)=>{
    if(next===spaceId)return
    setInitialDevice(undefined)
    setInitialRoom(undefined)
    setInitialTask(undefined)
    setReturnTo(undefined)
    setNotice('')
    setSpaceId(next)
  },[spaceId])
  const space=spaces.find(item=>item.id===spaceId)
  const writable=!!space && space.role!=='viewer'
  const projectFeed=useProjectFeed(space?.id??'',api,writable,page==='projects',page==='projects'?pullRefresh:0)
  const {counts}=projectFeed
  const selection=useWorkbenchSelection(user.id,spaceId)
  const conversations=useMemo(()=>conversationIndex(selection),[selection])
  const go=useCallback((next:Page,source?:Page)=>{
    setReturnTo(source)
    setPage(next)
    if(source)history.replaceState(null,'','#'+next)
    else if(window.location.hash!=='#'+next)window.location.hash=next
  },[])
  const returnToSource=useMemo(()=>returnTo?()=>{
    history.replaceState(null,'','#'+returnTo)
    setPage(returnTo);setReturnTo(undefined)
  }:undefined,[returnTo])
  const openRoom=useCallback((id:string)=>{
    setInitialRoom(prev=>({id,workspaceId:spaceId,visit:(prev?.visit??0)+1}))
    go('agent-teams','chat')
  },[spaceId,go])
  useNativeBack('page',!!returnToSource,()=>returnToSource?.())
  const canCreateSpace=user.platformRole==='super_admin' || user.platformRole==='admin'
  const serviceOrigin=useContext(ServerLinkContext)?.origin??window.location.origin
  const envelope=useCallback((target?:MobileTarget)=>target && ({origin:serviceOrigin,userId:user.id,workspaceId:spaceId,target}),[serviceOrigin,user.id,spaceId])
  const notifyTeam=useMemo(()=>notifyTeamCompletion && ((kind:TeamCompletion,target?:MobileTarget)=>notifyTeamCompletion(kind,envelope(target))),[notifyTeamCompletion,envelope])
  const baseContext=useMemo(()=>({transport,compact:true,drafts:openChatDrafts(serviceOrigin,user.id),navigation:new Map<string,string>()}),[transport,spaceId,serviceOrigin,user.id])
  const chatStream=useMemo(()=>notifyChatCompletion && createChatCompletionStream(
    (path,receive,lost,requestPath)=>watch(transport,path,receive,lost,{backgroundGraceMs:mobileBackgroundGraceMs,requestPath}),target=>notifyChatCompletion(envelope(target))
  ),[transport,envelope,notifyChatCompletion])
  useEffect(()=>()=>chatStream?.close(),[chatStream])
  const roomFeed=useMemo(()=>teamFeed(transport,api,serviceOrigin,user.id,mobileBackgroundGraceMs),[transport,api,spaceId,serviceOrigin,user.id])
  const retryTeamNotifications=useTeamCompletionNotifications({workspaceId:space?.id,transport,notify:notifyTeam})
  const ctx=useMemo(()=>({...baseContext,chatStream,conversations,openRoom,returnToSource,pullRefresh}),[baseContext,chatStream,conversations,openRoom,returnToSource,pullRefresh])
  const deviceCache=useRef(0)
  const refresh=useCallback(()=>{deviceCache.current=0;return pull()},[pull])
  const tabApi:Api=useMemo(()=>{
    let devices:Promise<unknown>|undefined
    return <T,>(path:string,method?:string,body?:object):Promise<T>=>{
      if(path!=='dsh-conversations/devices' || (method && method!=='GET'))return api<T>(path,method,body)
      if(!devices || Date.now()>=deviceCache.current){
        deviceCache.current=Infinity
        devices=api<T>(path).then(result=>{deviceCache.current=Date.now()+1500;return result},
          error=>{devices=undefined;throw error})
      }
      return devices as Promise<T>
    }
  },[api,spaceId])
  const applySpaces=useEffectEvent((items:Space[])=>{
    setSpaces(items)
    switchWorkspace(preferredSpace(items,serviceOrigin,user.id,spaceId)?.id ?? '')
  })
  useEffect(()=>{
    let live=true
    setLoading(true)
    void api<Space[]>('workspaces').then(items=>{
      if(!live)return
      applySpaces(items)
      setError('')
    }).catch(e=>{
      if(!live)return
      if(e instanceof BackendPausedError)return
      if(isAccessDenied(e))applySpaces([])
      setError(reason(e))
    }).finally(()=>{if(live)setLoading(false)})
    return ()=>{live=false}
  },[api,reload,serviceOrigin,user.id])
  useEffect(() => {
    rememberSpace(serviceOrigin,user.id,spaceId)
  }, [serviceOrigin,user.id,spaceId])
  useEffect(()=>{
    const change=()=>{setPage(readPage());setReturnTo(undefined)}
    window.addEventListener('hashchange',change)
    return ()=>window.removeEventListener('hashchange',change)
  },[])
  const recovering=useServiceRecovering()
  useEffect(()=>{
    const refresh=()=>setReload(n=>n+1)
    window.addEventListener('vacp-reconnected',refresh)
    return ()=>window.removeEventListener('vacp-reconnected',refresh)
  },[])
  const handledNotification=useRef<WorkbenchProps['notificationTarget']>(undefined)
  useEffect(()=>{
    if(!notificationTarget || loading || error || handledNotification.current===notificationTarget)return
    handledNotification.current=notificationTarget
    const {origin,userId,workspaceId,target}=notificationTarget
    consumeNotification?.()
    if(origin!==serviceOrigin || userId!==user.id || (workspaceId && !spaces.some(item=>item.id===workspaceId))){
      setNotice('通知所属的账号或工作空间当前不可用')
      return
    }
    setNotice('')
    const scope=workspaceId || spaceId
    switchWorkspace(scope)
    const visit=(prev?:Visit)=>({id:target.id,workspaceId:scope,visit:(prev?.visit??0)+1})
    if(target.kind==='chat'){
      setInitialDevice(prev=>({...visit(prev),id:target.deviceId,view:target.view,session:target}))
      go('chat')
    }else if(target.kind==='room'){
      setInitialRoom(visit)
      go('agent-teams')
    }else{
      setInitialTask(visit)
      go('projects')
    }
  },[notificationTarget,consumeNotification,loading,error,serviceOrigin,user.id,spaces,spaceId,switchWorkspace,go])
  async function createSpace(values:{name:string}) {
    setSavingSpace(true)
    setSpaceCreationError('')
    try {
      const created=await api<Space>('workspaces','POST',values)
      setSpaces(items=>[...items,created])
      switchWorkspace(created.id)
      setCreatingSpace(false)
    } catch(error) {
      setSpaceCreationError(reason(error))
    } finally {
      setSavingSpace(false)
    }
  }
  return <WorkbenchContext.Provider value={ctx}>
    <WorkbenchBar spaces={spaces} selected={spaceId} loading={loading} onSelect={switchWorkspace}/>
    {web && CertificateLoginNotice && user.platformRole==='super_admin' && <Suspense fallback={null}>
      <CertificateLoginNotice api={api}/>
    </Suspense>}
    <section key={spaceId} style={{display:'contents'}}>
      {error && !recovering && <Alert type="warning" title={error} action={<Button size="small" onClick={()=>setReload(n=>n+1)}>重试</Button>}/>}
      {notice && <Alert type="info" title={notice} closable onClose={()=>setNotice('')}/>}
      <CachedTab active={page==='chat'}><PullIndicator refresh={refresh}/><ChatWorkbench key={initialDevice?.visit} api={tabApi}
        initialSession={initialDevice?.workspaceId===spaceId ? initialDevice.session : undefined}
        initialDevice={initialDevice?.workspaceId===spaceId ? initialDevice?.id : undefined}
        initialDeviceView={initialDevice?.workspaceId===spaceId ? initialDevice?.view : undefined} workspace={space} user={user} feed={roomFeed}/></CachedTab>
      <CachedTab active={page==='agent-teams'}><PullIndicator refresh={refresh}/>{space ? <AgentTeams key={initialRoom?.visit} initialRoom={initialRoom?.workspaceId===space.id?initialRoom.id:undefined} workspaceId={space.id} userId={user.id} userName={user.nickname??user.email}
        writable={space.role!=='viewer'} canManage={space.permissions.includes('members:manage')} canMaintain={space.permissions.includes('team:manage')} api={api} feed={roomFeed}/> : <p>{loading?'正在读取工作空间…':'加入工作空间后可使用 Team。'}</p>}</CachedTab>
      <CachedTab active={page==='projects'}><PullIndicator refresh={refresh}/>{space ? <ProjectBoard key={initialTask?.visit} workspaceId={space.id} api={api} writable={writable} shared={projectFeed}
        initialTask={initialTask?.workspaceId===space.id?initialTask.id:undefined}
        onChat={session=>{setInitialDevice(prev=>({id:session.deviceId,workspaceId:space.id,view:'space',visit:(prev?.visit??0)+1,session}));go('chat','projects')}}/>
        : <p>{loading?'正在读取工作空间…':'加入工作空间后可使用项目。'}</p>}</CachedTab>
      <CachedTab active={page==='agent'}><PullIndicator refresh={refresh}/><AgentDevices api={tabApi} workspaceId={spaceId} userId={user.id} webAuthorization={web && accountActions}
        teamWorkspace={space && space.role!=='viewer' ? space.name : undefined}
        canManageTags={web && !!space?.permissions.includes('members:manage')} open={(id,view)=>{
        setInitialDevice(prev=>({id,view,workspaceId:spaceId,visit:(prev?.visit??0)+1}));go('chat','agent')
      }}/></CachedTab>
      <CachedTab active={page==='more'}>
        <div className="mw-heading"><h1>更多</h1></div>
        <div className="mw-profile">
          <span className="mw-conversation-icon"><UserOutlined aria-hidden/></span>
          <div><strong>{user.nickname?.trim() || user.email}</strong>
            {user.nickname?.trim() && <small>{user.email}</small>}
          </div>
        </div>
        {web && WebDirectory && <Suspense fallback={<p role="status">正在打开管理菜单…</p>}>
          <WebDirectory isSuper={user.platformRole==='super_admin'} permissions={space?.permissions}/>
        </Suspense>}
        {(manage || canCreateSpace) && <section className="mw-settings-group" aria-labelledby="mw-connection-settings">
          <h2 id="mw-connection-settings">{manage ? '连接与工作空间' : '工作空间'}</h2>
          <div className="mw-block mw-settings-list">
            {manage && <button className="mw-settings-link" type="button" onClick={manage}>
              <LinkOutlined aria-hidden/>管理服务连接
              <small>{service}</small><RightOutlined aria-hidden/>
            </button>}
            {canCreateSpace && (creatingSpace ? <Form layout="vertical" onFinish={createSpace} disabled={savingSpace}>
              {spaceCreationError && <Alert type="error" title={spaceCreationError}/>}
              <Form.Item name="name" label="工作空间名称" rules={[{required:true,whitespace:true,message:'请填写工作空间名称'}]}>
                <Input maxLength={80}/>
              </Form.Item>
              <Button type="primary" htmlType="submit" loading={savingSpace}>创建工作空间</Button>
              <Button type="text" onClick={cancelSpace}>取消</Button>
            </Form> : <button className="mw-settings-link" type="button" onClick={()=>setCreatingSpace(true)}>
              <FolderAddOutlined aria-hidden/>新建工作空间<RightOutlined aria-hidden/>
            </button>)}
          </div>
        </section>}
        <section className="mw-settings-group" aria-labelledby="mw-display-settings">
          <h2 id="mw-display-settings">体验</h2>
          <div className="mw-block"><AppearanceSettings/></div>
          {notificationSettings}
          {!recovering && retryTeamNotifications}
        </section>
        {updateSettings && <section className="mw-settings-group" aria-labelledby="mw-about-settings">
          <h2 id="mw-about-settings">版本</h2>{updateSettings}
        </section>}
        {accountActions && <section className="mw-settings-group" aria-labelledby="mw-account-settings">
          <h2 id="mw-account-settings">账号</h2>
          {manage && <DeviceGrants api={api}/>}
          <Button block danger type="text" icon={<LogoutOutlined/>} onClick={()=>{setLogoutError('');setConfirmLogout(true)}}>退出登录</Button>
          <Modal open={confirmLogout} title="退出登录？" okText="退出登录" cancelText="取消" confirmLoading={loggingOut}
            okButtonProps={{danger:true}} onCancel={()=>{if(!loggingOut)setConfirmLogout(false)}} onOk={async()=>{
              if(loggingOut)return
              setLoggingOut(true);setLogoutError('')
              try {await logout()}
              catch(e) {setLogoutError(reason(e))}
              finally {setLoggingOut(false)}
            }}>
            {logoutError && <Alert type="error" role="alert" title="退出失败，请重试" description={logoutError}/>}
            将退出 {user.email}，并清除此账号在本机的聊天草稿。
          </Modal>
        </section>}
      </CachedTab>
    </section>
    <TabNavigation page={page} onSelect={go} badges={writable && counts.total?{projects:{
      count:counts.total,description:'待确认 '+counts.approval+'，待验收 '+counts.review+'，异常 '+counts.issues
    }}:undefined}/>
  </WorkbenchContext.Provider>
}

function DeviceGrants({api}:{api:Api}) {
  type Grant={id:string;device:string;current:boolean}
  const [grants,setGrants]=useState<Grant[]>([])
  const [error,setError]=useState('')
  const [rev,setRev]=useState(0)
  const [pending,setPending]=useState<Grant>()
  const [revoking,setRevoking]=useState(false)
  useNativeBack('popup',!!pending,()=>{if(!revoking)setPending(undefined)})
  useEffect(()=>{
    let live=true
    void api<Grant[]>('mobile-devices').then(value=>{if(live){setGrants(value);setError('')}}).catch(e=>{if(live)setError(reason(e))})
    return ()=>{live=false}
  },[api,rev])
  return <section className="mw-block"><strong>移动端登录</strong>{error&&<p role="alert">{error}</p>}
    {grants.map(g=><div className="mw-grant" key={g.id}><span>{g.device}</span>
      {g.current?<small>此设备</small>:<Button type="text" danger onClick={()=>setPending(g)}>撤销</Button>}</div>)}
    <Modal open={!!pending} title="撤销设备登录？" okText="确认撤销" cancelText="取消" confirmLoading={revoking}
      okButtonProps={{danger:true}} onCancel={()=>{if(!revoking)setPending(undefined)}} onOk={async()=>{
        if(!pending || pending.current || revoking)return
        setRevoking(true)
        try {await api('mobile-devices/'+pending.id,'DELETE');setRev(n=>n+1)} catch(e){setError(reason(e))}
        finally {setRevoking(false);setPending(undefined)}
      }}>「{pending?.device}」下次访问需要重新登录。</Modal>
  </section>
}
