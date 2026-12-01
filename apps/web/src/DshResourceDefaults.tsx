import { useEffect, useState } from 'react'
import { Alert, Button, Card, Form, Select } from 'antd'

type Profile = {plugin:string;routeId:string|null;skillIds:string[];mcpIds:string[];rpm:number}
type Values = Pick<Profile,'skillIds'|'mcpIds'>
type Catalogue = {
  profiles:Profile[]
  skills:{id:string;name:string;version:string}[]
  mcps:{id:string;name:string;available:boolean}[]
}
type Api = <T>(path:string,method?:string,body?:object)=>Promise<T>

export function DshResourceDefaults({workspaceId,api}:{workspaceId:string;api:Api}) {
  const path='workspaces/'+workspaceId+'/agent-plugin-profiles'
  const [catalogue,setCatalogue]=useState<Catalogue>()
  const [busy,setBusy]=useState(false)
  const [notice,setNotice]=useState<{type:'success'|'error';text:string}>()
  const [form]=Form.useForm<Values>()

  useEffect(()=>{
    let active=true
    void api<Catalogue>(path).then(data=>{
      if (!active) return
      const profile=data.profiles.find(item=>item.plugin==='dsh')
      form.setFieldsValue({
        skillIds:profile?.skillIds.filter(id=>data.skills.some(item=>item.id===id))??[],
        mcpIds:profile?.mcpIds.filter(id=>data.mcps.some(item=>item.id===id&&item.available))??[],
      })
      setCatalogue(data)
    }).catch(error=>{if (active) setNotice({type:'error',text:error.message})})
    return ()=>{active=false}
  },[api,path,form])

  async function save(values:Values) {
    setBusy(true)
    setNotice(undefined)
    try {
      await api(path+'/dsh','PUT',values)
      setNotice({type:'success',text:'已保存当前工作空间的 DSH 默认资源'})
    } catch (error) { setNotice({type:'error',text:(error as Error).message}) }
    finally { setBusy(false) }
  }

  return <Card title="DSH 默认资源">
    {notice && <Alert showIcon type={notice.type} title={notice.text}/>}
    <Form form={form} layout="vertical" disabled={!catalogue||busy} onFinish={values=>void save(values)}
      initialValues={{skillIds:[],mcpIds:[]}}>
      <Form.Item name="skillIds" label="默认启用的 Skill" extra="可选择当前工作空间已安装且审核通过的版本。">
        <Select mode="multiple" maxCount={50} optionFilterProp="label" options={catalogue?.skills.map(item=>
          ({value:item.id,label:item.name+' · '+item.version}))}/>
      </Form.Item>
      <Form.Item name="mcpIds" label="默认启用的 MCP">
        <Select mode="multiple" maxCount={50} optionFilterProp="label" options={catalogue?.mcps.map(item=>
          ({value:item.id,label:item.available?item.name:item.name+' · 代理未配置',disabled:!item.available}))}/>
      </Form.Item>
      <Button type="primary" htmlType="submit" loading={busy}>保存 DSH 默认资源</Button>
    </Form>
  </Card>
}
