import { useEffect, useState } from 'react'
import { Alert, Button, Card, Form, Input, Modal, Popconfirm, Space, Table, Tag, Typography } from 'antd'

type Api = <T>(path:string,method?:string,body?:object)=>Promise<T>
type Key = { id:string; suffix:string; createdAt:string; lastUsedAt:string|null; revokedAt:string|null }
type Access = { id:string; name:string; applicant:string; createdAt:string; keys:Key[] }
const date = (value:string|null) => value ? new Date(value).toLocaleString() : '—'

export function McpAccess({path,api}:{path:string;api:Api}) {
  const [rows,setRows]=useState<Access[]>([])
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [token,setToken]=useState('')
  const [revision,setRevision]=useState(0)
  const [form]=Form.useForm<{name:string}>()

  useEffect(()=>{
    let active=true
    setBusy(true)
    void api<Access[]>(path).then(next=>{
      if(active){setRows(next);setError('')}
    })
      .catch(cause=>{if(active)setError(String(cause instanceof Error?cause.message:cause))})
      .finally(()=>{if(active)setBusy(false)})
    return ()=>{active=false}
  },[path,api,revision])

  async function change(operation:()=>Promise<unknown>) {
    setError('')
    setBusy(true)
    try {
      await operation()
      setRevision(value=>value+1)
    } catch(cause) {
      setError(cause instanceof Error?cause.message:'操作失败')
      setBusy(false)
    }
  }

  return <Card title="MCP 接入管理" extra={<Button disabled={busy} onClick={()=>setRevision(value=>value+1)}>刷新</Button>}>
    <Typography.Paragraph type="secondary">在当前工作空间登记外部客户端并签发 Key。MCP 调用入口尚未开放。</Typography.Paragraph>
    {error && <Alert type="error" title={error} showIcon style={{marginBottom:12}}/>}
    <Form form={form} layout="inline" disabled={busy} style={{marginBottom:12,rowGap:8}}
      onFinish={({name})=>void change(async()=>{await api(path,'POST',{name});form.resetFields()})}>
      <Form.Item name="name" label="接入名称" rules={[{required:true,whitespace:true}]}>
        <Input maxLength={80} placeholder="例如 Codex 开发环境"/>
      </Form.Item>
      <Button type="primary" htmlType="submit">登记接入</Button>
    </Form>
    <Table<Access> rowKey="id" dataSource={rows} loading={busy} scroll={{x:720}}
      locale={{emptyText:'当前工作空间暂无 MCP 接入'}}
      expandable={{expandedRowRender:entry=><Table<Key> rowKey="id" size="small" dataSource={entry.keys} pagination={false}
        locale={{emptyText:'尚未签发 Key'}} columns={[
          {title:'Key 尾号',dataIndex:'suffix',render:(suffix:string)=><Typography.Text code>…{suffix}</Typography.Text>},
          {title:'状态',render:(_,key)=><Tag>{key.revokedAt?'已撤销':'已签发'}</Tag>},
          {title:'签发时间',dataIndex:'createdAt',render:date},
          {title:'最近使用',dataIndex:'lastUsedAt',render:date},
          {title:'操作',render:(_,key)=>!key.revokedAt && <Popconfirm title="撤销此 Key？" okText="撤销" cancelText="取消"
            onConfirm={()=>change(()=>api(path+'/'+entry.id+'/keys/'+key.id,'DELETE'))}>
            <Button type="link" danger disabled={busy}>撤销</Button>
          </Popconfirm>},
        ]}/>}}
      columns={[
        {title:'接入名称',dataIndex:'name'},
        {title:'申请人',dataIndex:'applicant'},
        {title:'权限范围',render:()=> '当前工作空间'},
        {title:'创建时间',dataIndex:'createdAt',render:date},
        {title:'Key',render:(_,entry)=>entry.keys.filter(key=>!key.revokedAt).length+' 个已签发'},
        {title:'操作',render:(_,entry)=><Space>
          <Button type="link" disabled={busy} onClick={()=>void change(async()=>{
            const result=await api<{token:string}>(path+'/'+entry.id+'/keys','POST')
            setToken(result.token)
          })}>签发 Key</Button>
          <Popconfirm title="删除此接入？" description="该接入下所有已签发的 Key 会一并撤销。"
            okText="删除" cancelText="取消" onConfirm={()=>change(()=>api(path+'/'+entry.id,'DELETE'))}>
            <Button type="link" danger disabled={busy}>删除</Button>
          </Popconfirm>
        </Space>},
      ]}/>
    <Modal title="复制 MCP Key" open={Boolean(token)} onCancel={()=>setToken('')} footer={
      <Button type="primary" onClick={()=>setToken('')}>完成</Button>}>
      <Typography.Paragraph type="secondary">关闭后将无法再次查看完整 Key。</Typography.Paragraph>
      {token && <Typography.Paragraph code copyable={{text:token}} style={{overflowWrap:'anywhere'}}>{token}</Typography.Paragraph>}
    </Modal>
  </Card>
}
