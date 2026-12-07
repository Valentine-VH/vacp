import { useEffect, useState } from 'react'
import { Alert, Button, ColorPicker, Drawer, Flex, Form, Input, Modal, Popconfirm, Tag, Typography } from 'antd'
import { useWorkbench, type Api } from './mobile/transport'

export type AgentTag = {id:string;name:string;color:string}

export function AgentTagLabel({tag}:{tag:AgentTag}) {
  return <Tag style={{marginInlineEnd:0}}>
    <span aria-hidden style={{display:'inline-block',width:8,height:8,borderRadius:'50%',background:tag.color,marginInlineEnd:6}}/>
    {tag.name}
  </Tag>
}

export function AgentTagManager({base,api,onClose,onChange}:{base:string;api:Api;onClose:()=>void;onChange:()=>void}) {
  const {compact}=useWorkbench()
  const [tags,setTags]=useState<AgentTag[]>()
  const [editing,setEditing]=useState<AgentTag>()
  const [name,setName]=useState('')
  const [color,setColor]=useState('#3159d9')
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [attempt,retry]=useState(0)
  useEffect(()=>{
    let active=true
    void api<AgentTag[]>(base+'/tags').then(next=>{if(active)setTags(next)})
      .catch(cause=>{if(active)setError(cause.message)})
    return ()=>{active=false}
  },[api,base,attempt])
  function edit(tag?:AgentTag) {
    setEditing(tag);setName(tag?.name??'');setColor(tag?.color??'#3159d9')
  }
  async function saveOrRemove(remove=false,tag=editing) {
    setBusy(true);setError('')
    try {
      const path=base+'/tags'+(tag?'/'+tag.id:'')
      await api(path,remove?'DELETE':tag?'PUT':'POST',remove?undefined:{name:name.trim(),color})
      onChange()
      setTags(await api<AgentTag[]>(base+'/tags'))
      if (!remove || editing?.id===tag?.id) edit()
    } catch(cause) {setError(cause instanceof Error?cause.message:'标签更新失败')}
    finally {setBusy(false)}
  }
  const body=<Flex vertical gap={12}>
    {error && <Alert type="error" showIcon title={error} action={!tags && <Button onClick={()=>{setError('');retry(n=>n+1)}}>重试</Button>}/>}
    {!tags && !error && <Typography.Text type="secondary">正在读取标签…</Typography.Text>}
    {tags?.map(tag=><Flex key={tag.id} justify="space-between" align="center" gap={8}>
      <AgentTagLabel tag={tag}/>
      <Flex gap={4}>
        <Button type="text" disabled={busy} onClick={()=>edit(tag)}>编辑</Button>
        <Popconfirm title="删除这个标签？" description="所有使用该标签的 Agent 会同时移除它。"
          onConfirm={()=>saveOrRemove(true,tag)}>
          <Button type="text" danger disabled={busy}>删除</Button>
        </Popconfirm>
      </Flex>
    </Flex>)}
    {tags && <Form layout="vertical" onFinish={()=>void saveOrRemove()} requiredMark={false}>
      <Form.Item label={editing?'编辑标签名称':'新建标签名称'} htmlFor="agent-tag-name">
        <Input id="agent-tag-name" value={name} maxLength={32} autoComplete="off" disabled={busy} onChange={event=>setName(event.target.value)}/>
      </Form.Item>
      <Flex gap={8} align="center">
        <ColorPicker aria-label="标签颜色" value={color} disabled={busy} onChange={next=>setColor(next.toHexString())}
          disabledAlpha showText/>
        <Button type="primary" htmlType="submit" disabled={!name.trim()} loading={busy}>{editing?'保存':'添加'}</Button>
        {editing && <Button disabled={busy} onClick={()=>edit()}>取消编辑</Button>}
      </Flex>
    </Form>}
  </Flex>
  // 手机端与 App 中，标签管理从左侧滑出，与其他二级面板的交互一致。
  if (compact) return <Drawer title="工作空间标签" open placement="left" size="min(360px, 88%)"
    onClose={busy?undefined:onClose} destroyOnHidden>{body}</Drawer>
  return <Modal title="工作空间标签" open onCancel={busy?undefined:onClose} footer={null}>{body}</Modal>
}
