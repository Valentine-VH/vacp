import { useEffect, useState } from 'react'
import { Alert, Button, Card, Checkbox, Drawer, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Table, Tabs, Tag, Typography } from 'antd'
import { ModelGatewayUsage } from './ModelGatewayUsage'
import { serviceOrigin } from './service-origin'
import { type Api } from './mobile/transport'

type ModelLimits = { contextWindow:number;maxOutputTokens:number;compactionHeadroomTokens:number;reasoningEfforts:string[] }
type Upstream = {id:string;label:string;baseUrl:string;modelCount:number}
type Route = ModelLimits & { id:string;alias:string;upstreamId:string;baseUrl:string;upstreamModel:string;enabled:boolean;isDefault:boolean;supportsImage:boolean }
type Key = { id:string;routeId:string;label:string;useCase:string|null;shared:boolean;prefix:string;rpm:number;createdAt:string;revokedAt:string|null }
type Dialog = { kind:'route'; upstreamId?:string } | { kind:'upstream'; source?:Upstream } | { kind:'issue' } | { kind:'edit'; route:Route } | { kind:'useCase'; key:Key }
type TokenField = 'contextWindow' | 'maxOutputTokens' | 'compactionHeadroomTokens'
type LimitFieldsValue = Record<TokenField,number|string> & Pick<ModelLimits,'reasoningEfforts'> & {supportsImage:boolean}
type RouteFields = LimitFieldsValue & {alias:string;upstreamId:string;upstreamModel:string}
type UpstreamFields = {label:string;baseUrl:string;upstreamKey?:string;clearUpstreamAuth?:boolean}
type KeyFields = {routeId:string;label:string;rpm:number;useCase?:string}

const defaultLimits: ModelLimits & { supportsImage:boolean } =
  { contextWindow:32768,maxOutputTokens:4096,compactionHeadroomTokens:4096,reasoningEfforts:[],supportsImage:false }
const thinkingOptions = [
  {value:'off',label:'关闭'}, {value:'minimal',label:'极低'}, {value:'low',label:'低'},
  {value:'medium',label:'中'}, {value:'high',label:'高'}, {value:'xhigh',label:'极高'}, {value:'max',label:'最大'},
]

function UpstreamConnectionFields({editing=false}:{editing?:boolean}) {
  return <>
    <Form.Item name="label" label="平台 Key 名称" rules={[{required:true,whitespace:true}]}>
      <Input autoComplete="off" maxLength={80} placeholder="例如：生产环境"/>
    </Form.Item>
    <Form.Item name="baseUrl" label="平台 Base URL" rules={[{required:true,whitespace:true}]}
      extra="支持公网 HTTP / HTTPS 和查询参数。内网地址由部署者授权。">
      <Input autoComplete="off" maxLength={1000} placeholder="https://api.example.com/v1"/>
    </Form.Item>
    <Form.Item name="upstreamKey" label="平台 API Key"
      extra={editing?'同源地址留空会保留现有 Key。切换来源时，请填写新 Key、使用 URL Basic 认证或勾选移除认证。':'没有 Bearer Key 或使用 URL Basic 认证时可留空。'}>
      <Input.Password autoComplete="new-password" visibilityToggle={false} maxLength={4096}/>
    </Form.Item>
    {editing && <Form.Item name="clearUpstreamAuth" valuePropName="checked">
      <Checkbox>移除现有 Key / Basic 认证</Checkbox>
    </Form.Item>}
  </>
}

type BatchFields = LimitFieldsValue & {upstreamId:string;selected:string[]}

function UpstreamChoice({upstreams}:{upstreams:Upstream[]}) {
  return <Form.Item name="upstreamId" label="平台 Key" rules={[{required:true,message:'请选择平台 Key'}]}>
    <Select placeholder="选择平台 Key" showSearch optionFilterProp="label"
      options={upstreams.map(item=>({value:item.id,label:item.label+' · '+item.baseUrl}))}/>
  </Form.Item>
}

function AddModels({path,api,saving,save,initialId,upstreams}:{
  path:string;api:Api;saving:boolean;save:(body:object,count:number)=>void;initialId?:string;upstreams:Upstream[]
}) {
  const [form]=Form.useForm<BatchFields>()
  const upstreamId=Form.useWatch('upstreamId',form)
  const selected=Form.useWatch('selected',form) ?? []
  const [options,setOptions]=useState<string[]>([])
  const [aliases,setAliases]=useState<Record<string,string>>({})
  const [defaultModel,setDefaultModel]=useState<string>()
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const [loaded,setLoaded]=useState(false)
  const aliasFor=(model:string)=>Object.hasOwn(aliases,model) ? aliases[model] : /^[\w./:-]{1,80}$/.test(model) ? model : ''

  const [revision,reload]=useState(0)
  useEffect(()=>{
    if (!upstreamId) return
    let active=true
    setLoading(true)
    setError('')
    setLoaded(false)
    setOptions([])
    void api<{models:string[]}>(path+'/upstream-models','POST',{upstreamId}).then(({models})=>{
      if(active){setOptions(models);setLoaded(true)}
    }).catch(error=>{
      if(active)setError(error instanceof Error ? error.message : '读取上游模型失败')
    }).finally(()=>{if(active)setLoading(false)})
    return ()=>{active=false}
  },[api,path,upstreamId,revision])

  return <Form<BatchFields> form={form} layout="vertical" disabled={saving||loading}
    initialValues={{upstreamId:initialId??(upstreams.length===1?upstreams[0].id:undefined),selected:[],...defaultLimits}}
    onValuesChange={change=>{
      if ('upstreamId' in change) {
        setOptions([])
        setLoaded(false)
        setError('')
        form.setFieldValue('selected',[])
        setAliases({})
        setDefaultModel(undefined)
      }
      if (change.selected && defaultModel && !change.selected.includes(defaultModel)) setDefaultModel(undefined)
    }}
    onFinish={({selected,...values})=>{
      const models=selected.map(upstreamModel=>({upstreamModel,alias:aliasFor(upstreamModel).trim()}))
      if (models.some(({alias})=>!/^[\w./:-]{1,80}$/.test(alias))) {
        setError('请为每个模型填写有效的网关名称')
        return
      }
      if (new Set(models.map(model=>model.alias)).size!==models.length) {
        setError('网关模型名称不能重复')
        return
      }
      setError('')
      save({...values,...tokenCounts(values),models,defaultAlias:models.find(model=>model.upstreamModel===defaultModel)?.alias},models.length)
    }}>
    <UpstreamChoice upstreams={upstreams}/>
    <Button loading={loading} disabled={!upstreamId||saving} onClick={()=>reload(n=>n+1)}>重新拉取模型</Button>
    {loaded && <Typography.Paragraph type="secondary" role="status">{options.length ? '找到 '+options.length+' 个模型' : '上游未返回可用的模型名称'}</Typography.Paragraph>}
    {error && <Alert type="error" title={error} showIcon/>}
    <Form.Item name="selected" label="上游模型" rules={[{required:true,type:'array',min:1,max:50}]}
      extra="可选择多个模型，也可输入模型名后按回车添加。">
      <Select mode="tags" maxCount={50} options={options.map(model=>({value:model,label:model}))}/>
    </Form.Item>
    {selected.map(model=><Form.Item key={model} label={'网关名称 · '+model}>
      <Input aria-label={'网关名称 · '+model} value={aliasFor(model)} maxLength={80}
        onChange={event=>{const value=event.target.value;setAliases(previous=>({...previous,[model]:value}))}}/>
    </Form.Item>)}
    <Form.Item label="工作空间默认模型" extra="留空会保留当前默认设置。">
      <Select allowClear disabled={!selected.length||saving||loading} value={defaultModel} onChange={setDefaultModel}
        options={selected.map(model=>({value:model,label:aliasFor(model)||model}))}/>
    </Form.Item>
    <LimitFields/>
    <Button type="primary" htmlType="submit" loading={saving}>添加所选模型</Button>
  </Form>
}

function parseTokenCount(value:unknown):number {
  if (typeof value === 'number') return value
  if (typeof value !== 'string') return NaN
  const text=value.trim()
  if (/^\d+$/.test(text)) return Number(text)
  const match=/^(\d+)(?:\.(\d{1,3}))?\s*k$/i.exec(text)
  return match ? Number(match[1]+(match[2]??'').padEnd(3,'0')) : NaN
}

function tokenCounts(values:LimitFieldsValue) {
  return {
    contextWindow:parseTokenCount(values.contextWindow),
    maxOutputTokens:parseTokenCount(values.maxOutputTokens),
    compactionHeadroomTokens:parseTokenCount(values.compactionHeadroomTokens),
  }
}

function tokenInputProps(value:number|string|undefined) {
  // Preserve the draft while typing. Shorten exact thousands when opening a saved route.
  return {value:typeof value==='number' && value>=1000 && value%1000===0 ? value/1000+'K' : value}
}

function tokenRule(min:number) {
  return { validator:(_:unknown, value:unknown)=>{
    const count=parseTokenCount(value)
    return Number.isInteger(count) && count>=min && count<=2147483647
      ? Promise.resolve() : Promise.reject(new Error('请输入 '+min+' 至 2147483647 的整 Token 数，可使用 K。'))
  }}
}

function LimitFields() {
  return <>
    <Form.Item name="contextWindow" label="上下文窗口（Token）" getValueProps={tokenInputProps}
      rules={[{required:true},tokenRule(2)]} validateFirst extra="三个 Token 字段均支持 K，例如 240K = 240,000 Token。">
      <Input autoComplete="off" />
    </Form.Item>
    <Form.Item name="maxOutputTokens" label="最大输出（Token）" getValueProps={tokenInputProps}
      rules={[{required:true},tokenRule(1)]} validateFirst>
      <Input autoComplete="off" />
    </Form.Item>
    <Form.Item name="compactionHeadroomTokens" label="DSH 压缩预留（Token）" dependencies={['contextWindow','maxOutputTokens']}
      getValueProps={tokenInputProps} validateFirst rules={[{required:true},tokenRule(0),({getFieldValue})=>({
        validator:(_,value)=> parseTokenCount(value)+parseTokenCount(getFieldValue('maxOutputTokens'))>=parseTokenCount(getFieldValue('contextWindow'))
          ? Promise.reject(new Error('最大输出与压缩预留之和必须小于上下文窗口'))
          : Promise.resolve(),
      })]}>
      <Input autoComplete="off" />
    </Form.Item>
    <Form.Item name="reasoningEfforts" label="支持的思考强度"
      extra="仅勾选上游支持的 reasoning_effort 档位。关闭对应 none。留空时 DSH 不显示强度选项。">
      <Checkbox.Group options={thinkingOptions} aria-label="支持的思考强度" />
    </Form.Item>
    <Form.Item name="supportsImage" valuePropName="checked"
      extra="勾选后 DSH 把图片一并发给该模型。仅上游模型支持视觉输入时勾选，否则请求会被上游拒绝。">
      <Checkbox>支持图片输入</Checkbox>
    </Form.Item>
  </>
}

function dshPolicy(workspaceId: string, route: Route) {
  return ['modelPolicies:', '  - provider: vacp-'+workspaceId, '    model: '+JSON.stringify(route.alias),
    '    headroomTokens: '+route.compactionHeadroomTokens, '    maxTokens: '+route.maxOutputTokens].join('\n')
}

export function ModelGateway({workspaceId,api}:{workspaceId:string;api:Api}) {
  const path = 'workspaces/' + workspaceId + '/model-gateway'
  const [routes,setRoutes] = useState<Route[]>([])
  const [upstreams,setUpstreams] = useState<Upstream[]>([])
  const [keys,setKeys] = useState<Key[]>([])
  const [tab,setTab] = useState('routes')
  const [dialog,setDialog] = useState<Dialog>()
  const [issued,setIssued] = useState('')
  const [revision,setRevision] = useState(0)
  const [busy,setBusy] = useState(true)
  const [saving,setSaving] = useState(false)
  const [error,setError] = useState('')
  const [notice,setNotice] = useState('')
  type Probe = {ok:boolean;ms:number;detail:string}
  const [testing,setTesting] = useState('')
  const [report,setReport] = useState<{alias:string;plain:Probe;streaming:Probe}>()
  async function test(row:Route) {
    setTesting(row.id)
    setReport(undefined)
    setError('')
    try {
      const result=await api<{plain:Probe;streaming:Probe}>(path+'/routes/'+row.id+'/test','POST')
      setReport({...result,alias:row.alias})
    } catch(cause) {setError(cause instanceof Error?cause.message:'测试失败')}
    finally {setTesting('')}
  }
  const baseUrl = serviceOrigin() + '/v1'

  useEffect(()=>{
    let active=true
    setBusy(true)
    void api<{routes:Route[];keys:Key[];upstreams:Upstream[]}>(path)
      .then(data=>{ if(active){setRoutes(data.routes);setKeys(data.keys);setUpstreams(data.upstreams??[])} })
      .catch(cause=>{ if(active) setError(cause instanceof Error ? cause.message : '读取失败') })
      .finally(()=>{ if(active) setBusy(false) })
    return ()=>{active=false}
  },[api,path,revision])

  function open(next:Dialog) {
    setError('')
    setNotice('')
    setDialog(next)
  }

  async function action(work:()=>Promise<void|Dialog>,message:string) {
    setError('')
    setNotice('')
    setSaving(true)
    try {
      const next=await work()
      setDialog(next||undefined)
      setNotice(message)
      setRevision(value=>value+1)
    } catch (cause) { setError(cause instanceof Error ? cause.message : '操作失败') }
    finally { setSaving(false) }
  }

  return <Card title="模型网关" extra={<Space wrap>
    <Button disabled={busy||saving} onClick={()=>{setError('');setRevision(value=>value+1)}}>刷新</Button>
    {tab==='routes' && upstreams.length>0 && <Button type="primary" disabled={busy} onClick={()=>open({kind:'route'})}>添加模型</Button>}
    {(tab==='upstreams'||(tab==='routes'&&!upstreams.length)) &&
      <Button type="primary" disabled={busy} onClick={()=>open({kind:'upstream'})}>添加平台 Key</Button>}
    {tab==='keys' && <Button type="primary" disabled={!routes.some(route=>route.enabled)} onClick={()=>open({kind:'issue'})}>签发网关 Key</Button>}
  </Space>}>
    <Typography.Paragraph copyable={{text:baseUrl}}>OpenAI 兼容 API 地址 · <code>{baseUrl}</code></Typography.Paragraph>
    {error && !dialog && <Alert type="error" title={error} showIcon />}
    {notice && <Alert type="success" title={notice} showIcon />}
    {report && <Alert type={report.plain.ok && report.streaming.ok?'success':'warning'} showIcon title={report.alias+' · 测试结果'}
      description={<>{'普通回复 · '+report.plain.detail+' · '+report.plain.ms+' ms'}<br/>{'流式回复 · '+report.streaming.detail+' · '+report.streaming.ms+' ms'}</>} />}
    <Tabs activeKey={tab} onChange={setTab} items={[
      {key:'routes',label:'模型',children:<Table<Route> rowKey="id" dataSource={routes} loading={busy} scroll={{x:690}}
        locale={{emptyText:upstreams.length?'选择平台 Key，拉取并添加模型。':'请先添加平台 Key，保存平台地址和认证信息。'}} columns={[
        {title:'网关模型',dataIndex:'alias',render:(alias:string,row)=><Space wrap>
          {alias}{row.isDefault && <Tag color="blue">默认</Tag>}{row.supportsImage && <Tag color="purple">图片</Tag>}
        </Space>},
        {title:'上游模型',dataIndex:'upstreamModel'},
        {title:'平台 Key',render:(_,row)=><span title={row.baseUrl}>{upstreams.find(item=>item.id===row.upstreamId)?.label??row.baseUrl}</span>},
        {title:'状态',dataIndex:'enabled',render:(enabled:boolean)=><Tag color={enabled?'green':undefined}>{enabled?'启用':'停用'}</Tag>},
        {title:'操作',render:(_,row)=><Space wrap>
          <Button type="link" onClick={()=>open({kind:'edit',route:row})}>编辑模型</Button>
          <Button type="link" disabled={saving} onClick={()=>open({kind:'route',upstreamId:row.upstreamId})}>添加同源模型</Button>
          <Button type="link" loading={testing===row.id} disabled={Boolean(testing)} onClick={()=>void test(row)}>测试</Button>
          {row.enabled && <Button type="link" disabled={saving} onClick={()=>void action(async()=>{
            await api(path+'/default','PUT',{routeId:row.isDefault?null:row.id})
          },row.isDefault?'已取消默认模型':'已设为工作空间默认模型')}>{row.isDefault?'取消默认':'设为默认'}</Button>}
          <Button type="link" disabled={saving} onClick={()=>void action(async()=>{
            await api(path+'/routes/'+row.id,'PUT',{enabled:!row.enabled})
          },row.enabled?'模型已停用':'模型已启用')}>{row.enabled?'停用':'启用'}</Button>
        </Space>},
      ]}/>},
      {key:'upstreams',label:'平台 Key',children:<Table<Upstream> rowKey="id" dataSource={upstreams} loading={busy} scroll={{x:620}} columns={[
        {title:'名称',dataIndex:'label'},
        {title:'平台 Base URL',dataIndex:'baseUrl',ellipsis:true},
        {title:'绑定模型数',dataIndex:'modelCount'},
        {title:'操作',render:(_,row)=><Space wrap>
          <Button type="link" onClick={()=>open({kind:'route',upstreamId:row.id})}>拉取模型</Button>
          <Button type="link" onClick={()=>open({kind:'upstream',source:row})}>编辑</Button>
          <Popconfirm title="删除此平台 Key？" disabled={row.modelCount>0} onConfirm={()=>action(async()=>{
            await api(path+'/upstreams/'+row.id,'DELETE')
          },'平台 Key 已删除')}>
            <Button type="link" danger title={row.modelCount?'请先更换所有绑定模型的平台 Key':undefined} disabled={saving||row.modelCount>0}>删除</Button>
          </Popconfirm>
        </Space>},
      ]}/>},
      {key:'keys',label:'网关 Key',children:<Table<Key> rowKey="id" dataSource={keys} loading={busy} scroll={{x:780}} columns={[
        {title:'名称',dataIndex:'label'},
        {title:'用例',render:(_,row)=>row.shared ? row.useCase ?? row.label : '按插件类型'},
        {title:'绑定模型',dataIndex:'routeId',render:(id:string)=>routes.find(route=>route.id===id)?.alias??'—'},
        {title:'Key 前缀',dataIndex:'prefix',render:(prefix:string)=><code>{prefix}…</code>},
        {title:'请求/分钟',dataIndex:'rpm'},
        {title:'状态',dataIndex:'revokedAt',render:(revokedAt:string|null)=><Tag color={revokedAt?undefined:'green'}>{revokedAt?'已撤销':'有效'}</Tag>},
        {title:'操作',render:(_,row)=>!row.revokedAt&&<Space wrap>
          {row.shared && <Button type="link" onClick={()=>open({kind:'useCase',key:row})}>编辑用例</Button>}
          <Popconfirm title="撤销这个网关 Key？" onConfirm={()=>action(async()=>{
          await api(path+'/keys/'+row.id+'/revoke','POST')
        },'网关 Key 已撤销')}>
          <Button type="link" danger disabled={saving}>撤销</Button>
        </Popconfirm></Space>},
      ]}/>},
      {key:'usage',label:'用量统计',destroyOnHidden:true,
        children:<ModelGatewayUsage path={path} api={api} revision={revision} models={routes.map(route=>route.alias)}/>},
    ]}/>
    <Drawer title={dialog?.kind==='route'?'添加模型':dialog?.kind==='upstream'?(dialog.source?'编辑平台 Key':'添加平台 Key'):
      dialog?.kind==='edit'?'编辑模型 · '+dialog.route.alias:dialog?.kind==='issue'?'签发网关 Key':
      dialog?.kind==='useCase'?'编辑用例 · '+dialog.key.label:undefined}
      size="min(560px, 100vw)" open={Boolean(dialog)} destroyOnHidden onClose={()=>{if(!saving){setDialog(undefined);setError('')}}}>
      {error && <Alert type="error" title={error} showIcon />}
      {dialog?.kind==='upstream' && <Form<UpstreamFields> layout="vertical" initialValues={dialog.source} disabled={saving}
        onFinish={values=>action(async()=>{
          if(dialog.source){
            await api(path+'/upstreams/'+dialog.source.id,'PATCH',values)
            return
          }
          const saved=await api<Pick<Upstream,'id'|'label'|'baseUrl'>>(path+'/upstreams','POST',values)
          setUpstreams(rows=>[...rows,{...saved,modelCount:0}])
          return {kind:'route',upstreamId:saved.id} as const
        },'平台 Key 已保存')}>
        {!!dialog.source?.modelCount && <Alert type="warning" showIcon title={'修改将同时影响绑定的 '+dialog.source.modelCount+' 个模型。'}/>}
        <UpstreamConnectionFields editing={!!dialog.source}/>
        <Button type="primary" htmlType="submit" loading={saving}>{dialog.source?'保存更改':'保存并拉取模型'}</Button>
      </Form>}
      {dialog?.kind==='route' && <AddModels key={dialog.upstreamId ?? 'select-upstream'} path={path} api={api} saving={saving}
        upstreams={upstreams} initialId={dialog.upstreamId}
        save={(body,count)=>void action(async()=>{await api(path+'/routes/batch','POST',body);setTab('routes')},'已添加 '+count+' 个模型')}/>}
      {dialog?.kind==='edit' && <Form<RouteFields> key={dialog.route.id} layout="vertical"
        disabled={saving} initialValues={dialog.route} onFinish={values=>action(async()=>{
          await api(path+'/routes/'+dialog.route.id,'PATCH',{...values,...tokenCounts(values)})
        },'模型已保存')}>
        <Form.Item name="alias" label="网关模型名称" rules={[{required:true,whitespace:true}]}
          extra="改名后，调用方需使用新名称。DSH 可通过「同步模型」更新。">
          <Input placeholder="team-chat" maxLength={80}/>
        </Form.Item>
        <UpstreamChoice upstreams={upstreams}/>
        <Form.Item name="upstreamModel" label="上游模型名" rules={[{required:true,whitespace:true}]}><Input maxLength={200}/></Form.Item>
        <LimitFields />
        <Card size="small" title="已保存的 DSH 压缩策略" style={{marginBottom:16}}>
          <Typography.Paragraph copyable={{text:dshPolicy(workspaceId,dialog.route),tooltips:['复制已保存的 DSH 压缩策略','已复制']}}
            style={{marginBottom:6}}>
            <code style={{display:'block',padding:10,whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>
              {dshPolicy(workspaceId,dialog.route)}
            </code>
          </Typography.Paragraph>
          <Typography.Text type="secondary">压缩策略应用到 DSH 预设后生效。上下文、输出上限和思考强度通过插件的「同步模型」更新。</Typography.Text>
        </Card>
        <Button type="primary" htmlType="submit" loading={saving}>保存模型</Button>
      </Form>}
      {dialog?.kind==='issue' && <Form<KeyFields> layout="vertical" initialValues={{rpm:30}} disabled={saving}
        onFinish={values=>action(async()=>{const item=await api<{token:string}>(path+'/keys','POST',values);setIssued(item.token)},'网关 Key 已签发')}>
        <Form.Item name="label" label="Key 名称" rules={[{required:true,whitespace:true}]}><Input maxLength={80}/></Form.Item>
        <Form.Item name="useCase" label="统计用例" extra="可填写业务用途。留空时按 Key 名称归类。"><Input maxLength={80}/></Form.Item>
        <Form.Item name="routeId" label="绑定模型" rules={[{required:true}]}>
          <Select options={routes.filter(route=>route.enabled).map(route=>({value:route.id,label:route.alias}))}/>
        </Form.Item>
        <Form.Item name="rpm" label="每分钟请求数" rules={[{required:true,type:'integer',min:1,max:600}]}><InputNumber min={1} max={600} precision={0}/></Form.Item>
        <Button type="primary" htmlType="submit" loading={saving}>生成 Key</Button>
      </Form>}
      {dialog?.kind==='useCase' && <Form<{useCase?:string}> layout="vertical" disabled={saving}
        initialValues={{useCase:dialog.key.useCase??''}} onFinish={values=>action(async()=>{
          await api(path+'/keys/'+dialog.key.id+'/use-case','PATCH',{useCase:values.useCase??''})
        },'用例已保存')}>
        <Form.Item name="useCase" label="统计用例" extra="修改后从下一次调用起生效。留空时按 Key 名称归类。"><Input maxLength={80}/></Form.Item>
        <Button type="primary" htmlType="submit" loading={saving}>保存用例</Button>
      </Form>}
    </Drawer>
    <Modal title="复制网关 Key" open={Boolean(issued)} onCancel={()=>setIssued('')} onOk={()=>setIssued('')} cancelButtonProps={{style:{display:'none'}}}
      okText="完成" destroyOnHidden>
      <Typography.Paragraph>此 Key 只显示一次。客户端使用它作为 Bearer Token。</Typography.Paragraph>
      <Typography.Paragraph copyable code style={{overflowWrap:'anywhere'}}>{issued}</Typography.Paragraph>
    </Modal>
  </Card>
}
