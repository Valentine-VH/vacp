import { useEffect, useState } from 'react'
import { Alert, Button, Card, Flex, Form, Input, Modal, Table, Typography } from 'antd'
import type { Api } from './mobile/transport'

type Project = { id: string; name: string }

export function WorkspaceProjects({ workspaceId, api }: { workspaceId: string; api: Api }) {
  const path = 'workspaces/' + workspaceId + '/projects'
  const [projects, setProjects] = useState<Project[]>([])
  const [editing, setEditing] = useState<Project | null>()
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [form] = Form.useForm<{name:string}>()

  useEffect(() => {
    let active = true
    void api<Project[]>(path).then(rows => { if (active) setProjects(rows) }, error => {
      if (active) setError(error.message)
    }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api, path])

  function open(project: Project | null) {
    setError('')
    form.setFieldsValue({ name: project?.name ?? '' })
    setEditing(project)
  }

  async function save(values: { name: string }) {
    setBusy(true)
    setError('')
    try {
      const saved = await api<Project>(editing ? path + '/' + editing.id : path, editing ? 'PATCH' : 'POST', values)
      setProjects(rows => [...rows.filter(project => project.id !== saved.id), saved].sort((a,b) => a.name.localeCompare(b.name)))
      setEditing(undefined)
    } catch (error) {
      setError(error instanceof Error ? error.message : '无法保存项目')
    } finally {
      setBusy(false)
    }
  }

  return <Card>
    <Flex vertical gap={16}>
      <Flex align="center" justify="space-between" wrap gap={12}>
        <Typography.Text type="secondary">仅超管可管理空间项目，并在任务看板中选择它们。个人项目由各自的创建者管理。</Typography.Text>
        <Button type="primary" disabled={loading} onClick={() => open(null)}>新建空间项目</Button>
      </Flex>
      {editing === undefined && error && <Alert type="error" title={error}/>}
      <Table<Project> rowKey="id" size="small" dataSource={projects} loading={loading} pagination={false}
        tableLayout="fixed" locale={{ emptyText:'暂无空间项目' }} columns={[
          { title:'项目名称', dataIndex:'name' },
          { title:'操作', width:90, align:'right', render:(_, project) => <Button type="link" onClick={() => open(project)}>重命名</Button> },
        ]}/>
    </Flex>
    <Modal open={editing !== undefined} title={editing ? '重命名空间项目' : '新建空间项目'} forceRender
      confirmLoading={busy} onOk={() => form.submit()} onCancel={() => { if (!busy) setEditing(undefined) }}>
      {error && <Alert type="error" title={error}/>}
      <Form form={form} layout="vertical" disabled={busy} onFinish={save}>
        <Form.Item name="name" label="项目名称" rules={[{ required:true, whitespace:true }]}>
          <Input maxLength={80}/>
        </Form.Item>
      </Form>
    </Modal>
  </Card>
}
