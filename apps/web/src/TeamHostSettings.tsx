import {useEffect, useState} from 'react'
import {Alert, Button, Card, List, Modal, Space, Switch, Typography} from 'antd'
import {useNativeBack} from '@vacp/mobile-ui'
import {deviceLabel} from './components/device-label'
import type {Api} from './mobile/transport'

type Host = {id:string;hostName:string;serviceAlias?:string;instanceId:string;enabled:boolean;webAllowed:boolean}

export function TeamHostSettings({workspaceId,workspaceName,api}:{workspaceId:string;workspaceName:string;api:Api}) {
  const base='workspaces/'+workspaceId+'/dsh-conversations/'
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
  return <Card title="Team 执行" size="small" extra={<Button disabled={!!saving} loading={loading}
    onClick={()=>refresh(n=>n+1)}>刷新</Button>}>
    <Typography.Paragraph type="secondary">开启后，当前工作空间的房间管理员可以邀请这台设备，群内可发言的成员可以点名它执行任务。</Typography.Paragraph>
    {error && <Alert type="warning" title={error}/>}
    <List loading={loading} dataSource={hosts} locale={{emptyText:'请在自己的 DSH 插件中选择此工作空间，在「配置 → 允许从 Web 配置」开启 Team。'}}
      renderItem={host=><List.Item><Space><strong>{deviceLabel(host)}</strong><Typography.Text code>{host.instanceId.slice(0,8)}</Typography.Text></Space>
        <Space>{!host.webAllowed && <Typography.Text type="secondary">仅插件可改</Typography.Text>}
          <Switch aria-label={deviceLabel(host)+' Team 执行'} checked={host.enabled} checkedChildren="开" unCheckedChildren="关"
            loading={saving===host.id} disabled={!!saving || loading || !host.webAllowed}
            onChange={enabled=>enabled?setConfirmHost(host):void update(host,false)}/></Space>
      </List.Item>}/>
    <Modal title="允许此设备执行 Team 任务？" open={!!confirmHost} okText="确认允许" cancelText="取消"
      onCancel={()=>setConfirmHost(undefined)} onOk={()=>{
        if(confirmHost) void update(confirmHost,true)
        setConfirmHost(undefined)
      }}>
      工作空间「{workspaceName}」的房间管理员可邀请设备「{confirmHost && deviceLabel(confirmHost)}」。房间中可发言的成员可请求设备运行工具，可能会读取或修改设备工作区内的文件。执行受本机 Team 权限设置约束。
    </Modal>
  </Card>
}
