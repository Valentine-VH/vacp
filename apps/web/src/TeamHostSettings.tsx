import {useEffect, useState} from 'react'
import {Alert, Button, Card, Modal, Spin, Switch, Typography} from 'antd'
import {ReloadOutlined} from '@ant-design/icons'
import {useNativeBack} from '@vacp/mobile-ui'
import {deviceLabel} from './components/device-label'
import type {Api} from './mobile/transport'

type Host = {id:string;hostName:string;serviceAlias?:string;instanceId:string;enabled:boolean;webAllowed:boolean}

export function TeamHostSettings({workspaceId,workspaceName,api,compact=false}:{workspaceId:string;workspaceName:string;api:Api;compact?:boolean}) {
  const base='workspaces/'+workspaceId+'/agent-conversations/'
  const [hosts,setHosts]=useState<Host[]>([])
  const [revision,refresh]=useState(0)
  const [loading,setLoading]=useState(true)
  const [confirmHost,setConfirmHost]=useState<Host>()
  useNativeBack('popup',!!confirmHost,()=>setConfirmHost(undefined))
  const [saving,setSaving]=useState('')
  const [error,setError]=useState('')
  useEffect(()=>{
    let active=true
    setLoading(true)
    void api<Host[]>(base+'team-hosts').then(items=>{
      if(active){setHosts(items);setError('')}
    }).catch(cause=>{if(active){setHosts([]);setError(cause.message)}})
      .finally(()=>{if(active)setLoading(false)})
    return ()=>{active=false}
  },[base,api,revision])
  async function update(host:Host,enabled:boolean) {
    setSaving(host.id);setError('')
    try {
      const policy=await api<Pick<Host,'enabled'|'webAllowed'>>(base+encodeURIComponent(host.id)+'/team-execution','PUT',{enabled})
      setHosts(rows=>rows.map(row=>row.id===host.id?{...row,...policy}:row))
    } catch(cause){setError(cause instanceof Error?cause.message:'无法保存 Team 设置')}
    finally{setSaving('')}
  }
  const reload=<Button type={compact?'text':'default'} icon={compact && <ReloadOutlined/>} disabled={!!saving} loading={loading}
    onClick={()=>refresh(n=>n+1)}>刷新</Button>
  const content=<>
    <Typography.Paragraph type="secondary">开启后，当前工作空间的房间管理员可以邀请这台设备，群内可发言的成员可以点名它执行任务。</Typography.Paragraph>
    {error && <Alert type="warning" title={error}/>}
    <Spin spinning={loading}>
      {!loading && !error && !hosts.length && <Typography.Paragraph type="secondary">请在自己的 DSH 插件中选择此工作空间，在「配置 → 允许从 Web 配置」开启 Team。</Typography.Paragraph>}
      {hosts.map(host=><div key={host.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:12,minHeight:56,paddingBlock:8}}>
        <div style={{minWidth:0,overflowWrap:'anywhere'}}><strong>{deviceLabel(host)}</strong> <Typography.Text code>{host.instanceId.slice(0,8)}</Typography.Text>
          {!host.webAllowed && <div><Typography.Text type="secondary">仅插件可改</Typography.Text></div>}
        </div>
          <Switch aria-label={deviceLabel(host)+' Team 执行'} checked={host.enabled} checkedChildren="开" unCheckedChildren="关"
            loading={saving===host.id} disabled={!!saving || loading || !host.webAllowed}
            onChange={enabled=>enabled?setConfirmHost(host):void update(host,false)}/>
      </div>)}
    </Spin>
    <Modal title="允许此设备执行 Team 任务？" open={!!confirmHost} okText="确认允许" cancelText="取消"
      onCancel={()=>setConfirmHost(undefined)} onOk={()=>{
        if(confirmHost) void update(confirmHost,true)
        setConfirmHost(undefined)
      }}>
      工作空间「{workspaceName}」的房间管理员可邀请设备「{confirmHost && deviceLabel(confirmHost)}」。房间中可发言的成员可请求设备运行工具，可能会读取或修改设备工作区内的文件。执行受本机 Team 权限设置约束。
    </Modal>
  </>
  return compact ? <>
    <div className="mw-host-heading"><strong>{workspaceName}</strong>{reload}</div>
    {content}
  </> : <Card title="Team 执行" size="small" extra={reload}>{content}</Card>
}
