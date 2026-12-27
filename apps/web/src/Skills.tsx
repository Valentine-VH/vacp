import { useEffect, useState } from 'react'
import { usePolling } from './usePolling'
import { Alert, Button, Card, Drawer, Dropdown, Empty, Form, Input, Modal, Popconfirm, Select, Space, Table, Tabs, Tag, Typography, Upload } from 'antd'
import type { MenuProps, TabsProps } from 'antd'
import { type Api } from './mobile/transport'

type Content = { name: string; description: string; content: string }
type Origin = { kind: 'skillhub' | 'clawhub' | 'zip'; label: string; version?: string; license?: string; url?: string; digest: string }
type Draft = Content & { id: string; versions: string[]; origin: Origin | null; installedVersion:string|null;
  latestReleaseId:string|null;latestReviewStatus:string|null;latestScanStatus:string|null }
type ImportPreview = Content & { origin: Origin; omitted: number }
type ImportRequest = { source: 'skillhub' | 'clawhub'; owner: string; slug: string; version: string } |
  { filename: string; archive: string }
type Release = Omit<Content, 'content'> & { id: string; version: string; publisher: string; installed: boolean; origin?: Origin | null; ownedByWorkspace?:boolean }
type RepositoryEntry = Draft|Release
const sourceName=(origin?:Origin|null)=>origin?.kind==='clawhub'?'ClawHub':origin?.kind==='skillhub'?'SkillHub':'自有'
type Official = { id:string; name:string; description:string; version:string; source:'official'; digest:string }
type SkillRow = RepositoryEntry | Official
const rowSource=(row:SkillRow)=>'source' in row?'官方仓库':sourceName(row.origin)
type RepositorySource = ReturnType<typeof rowSource>
type Repository = { official?:Official[]; drafts: Draft[]; installed: (Release & { skillId:string; content: string | null; reviewStatus: string })[] }
type ScanReport = { engine: string; findings: { severity: string; rule: string; line: number | null }[] }
type ReviewMode = 'auto'|'manual'
type Review = { id: string; name: string; version: string; status: string; content: string; digest: string | null; canApprove: boolean; reason: string | null; scanStatus: string | null; scanReport: ScanReport | null; scanError: string | null; reviewMode:ReviewMode; decisionSource:'scanner'|'human'|null; installRequested:boolean }
type UpdateCheck = {currentVersion:string|null;latestVersion:string;updateAvailable:boolean}
const isExternal=(origin?:Origin|null)=>origin?.kind==='skillhub'||origin?.kind==='clawhub'
type Decision = 'approved' | 'rejected' | 'revoked'
const reviewLabels: Record<string,string> = { pending: '待审核', approved: '已发布', rejected: '已驳回', revoked: '已撤销' }
const reviewModes:Record<ReviewMode,string> = {auto:'自动审核',manual:'人工确认'}
function reviewModeLabel(review:Review) {
  if (review.decisionSource==='scanner') return '已自动批准'
  if (review.reviewMode==='auto' && review.status==='pending' && review.scanStatus==='passed') return '自动转人工'
  return reviewModes[review.reviewMode]
}
const scanLabels: Record<string,string> = { queued:'待扫描', running:'扫描中', passed:'扫描完成', blocked:'已阻断', failed:'扫描失败' }
const scanErrors: Record<string,string> = { timeout:'扫描超时', worker_timeout:'扫描服务未在时限内返回', invalid_report:'扫描结果校验失败', invalid_input_or_report:'扫描器无法处理此文档或报告', invalid_skill_metadata:'SKILL.md 的元数据格式无效，请修正草稿并提交新版本' }
function draftStatus(draft:Draft) {
  if (draft.latestReviewStatus==='pending') {
    return draft.latestScanStatus==='passed'?'待人工确认':scanLabels[draft.latestScanStatus??'']??'待扫描'
  }
  if (draft.latestReviewStatus==='rejected' || draft.latestReviewStatus==='revoked') return reviewLabels[draft.latestReviewStatus]
  return draft.latestReviewStatus ? '' : '未扫描'
}
function repositoryStatus(row:RepositoryEntry) {
  if (!('content' in row)) return row.installed ? {text:'已启用',color:'green'} : {text:'可启用',color:'blue'}
  const status=draftStatus(row)
  if (row.latestReviewStatus==='pending') {
    const color=row.latestScanStatus==='blocked'||row.latestScanStatus==='failed'?'red'
      : row.latestScanStatus==='passed'?'orange':'processing'
    return {text:status,color}
  }
  if (status) return {text:status,color:row.latestReviewStatus==='rejected'?'red':undefined}
  return row.installedVersion ? {text:'已启用',color:'green'} : {text:'可启用',color:'blue'}
}
type Source = 'skillhub' | 'clawhub' | 'internal'
type CountSort = 'downloads'|'stars'|'updated'
type CatalogEntry = { id:string; slug:string; name:string; owner:string; description:string; version:string; price:string; link:string;
  downloads?:number; stars?:number; installs?:number; comments?:number; trendRank?:number; updatedAt?:number }
const countFormat = new Intl.NumberFormat('zh-CN')
const showCount=(value?:number)=>value===undefined ? '—' : countFormat.format(value)
const countSortOptions = [
  {value:'downloads' as const,label:'下载量'},
  {value:'stars' as const,label:'收藏数'},
  {value:'updated' as const,label:'最近更新'},
]

export function Skills({ id, writable, api }: { id: string; writable: boolean; api: Api }) {
  const base = 'workspaces/' + id + '/skills'
  const [repository, setRepository] = useState<Repository>({ drafts: [], installed: [] })
  const [reviews, setReviews] = useState<Review[]>([])
  const [reviewId, setReviewId] = useState<string>()
  const review = reviews.find(item => item.id === reviewId)
  const [decision, setDecision] = useState<Decision>()
  const [market, setMarket] = useState<Release[]>([])
  const [query, setQuery] = useState('')
  const [editor, setEditor] = useState<Draft | 'new'>()
  const [deleting,setDeleting] = useState<Draft>()
  const [repositoryQuery,setRepositoryQuery] = useState('')
  const [repositorySource,setRepositorySource] = useState<RepositorySource|'all'>('all')
  const [pendingImport, setPendingImport] = useState<{ mode:'external'|'zip'; request:ImportRequest; preview:ImportPreview }>()
  const [installing, setInstalling] = useState<Draft>()
  const [update,setUpdate] = useState<{skill:Draft;result?:UpdateCheck}>()
  const [preview, setPreview] = useState<{ name: string; content: string; release?: Release }>()
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [tab, setTab] = useState('repository')
  const [source, setSource] = useState<Source>('skillhub')
  const [catalogQuery, setCatalogQuery] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const [browseSort,setBrowseSort] = useState<CountSort|'trending'>('trending')
  const [searchSort,setSearchSort] = useState<CountSort|'relevance'>('relevance')
  const catalogSort = submittedQuery ? searchSort : browseSort
  const [catalog, setCatalog] = useState<CatalogEntry[]>([])
  const [catalogBusy, setCatalogBusy] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [busy, setBusy] = useState(true)

  async function refresh() {
    const [nextRepository, nextMarket, nextReviews] = await Promise.all([
      api<Repository>(base + '/repository'), api<Release[]>(base + '/market'),
      writable ? api<Review[]>(base + '/reviews') : Promise.resolve([]),
    ])
    setRepository(nextRepository)
    setMarket(nextMarket)
    setReviews(nextReviews)
  }

  async function run(action: () => Promise<void>, success?: string) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action()
      if (success) setNotice(success)
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : '操作失败') }
    finally { setBusy(false) }
  }

  useEffect(() => { void run(refresh) }, [base, writable])

  const installationInProgress=reviews.some(item=>item.installRequested&&item.status==='pending'&&
    (item.scanStatus==='queued'||item.scanStatus==='running'))
  usePolling(async signal => {
    // 静默刷新：显式 refresh 才向用户展示请求失败，避免打断审核表单。
    const [next, repository] = await Promise.all([
      api<Review[]>(base + '/reviews'), api<Repository>(base + '/repository'),
    ])
    if (signal.aborted) return
    setReviews(next); setRepository(repository)
  }, { interval: 2000, enabled: writable && (tab === 'reviews' || installationInProgress), backoff: 2, immediate: false, pauseWhenHidden: true })

  useEffect(() => {
    if (tab !== 'market' || source === 'internal') return
    let active = true
    setCatalog([])
    setCatalogError('')
    setCatalogBusy(true)
    void api<CatalogEntry[]>(base + '/external/' + source + '?' + new URLSearchParams({q:submittedQuery,sort:catalogSort}))
      .then(entries => { if (active) setCatalog(entries) })
      .catch(error => { if (active) setCatalogError(error instanceof Error ? error.message : '无法读取市场') })
      .finally(() => { if (active) setCatalogBusy(false) })
    return () => { active = false }
  }, [api, base, source, submittedQuery, tab, catalogRevision,catalogSort])

  function saveDraft(values: Content) {
    return run(async () => {
      if (!editor) return
      const editing = editor !== 'new'
      await api(base + '/repository' + (editing ? '/' + editor.id : ''), editing ? 'PUT' : 'POST', values)
      setEditor(undefined)
      await refresh()
    }, '技能已保存')
  }

  function deleteSkill(skill:Draft) {
    return run(async()=>{
      await api(base+'/repository/'+skill.id,'DELETE')
      setDeleting(undefined)
      await refresh()
    },'技能已删除')
  }

  async function openImport(mode: 'external' | 'zip', request: ImportRequest) {
    const preview = await api<ImportPreview>(base + '/imports/' + mode + '/preview', 'POST', request)
    const pinned = 'version' in request ? { ...request, version: preview.origin.version ?? request.version } : request
    setPendingImport({ mode, request:pinned, preview })
  }

  function uploadZip(file: File) {
    return run(async () => {
      if (file.size > 512 * 1024) throw new Error('ZIP 文件不能超过 512 KiB')
      const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error('无法读取 ZIP 文件'))
        reader.readAsDataURL(file)
      })
      await openImport('zip',{ filename:file.name,archive:url.slice(url.indexOf(',')+1) })
    })
  }

  function confirmImport(values: Pick<Content,'name'|'description'>) {
    return run(async () => {
      if (!pendingImport) return
      const { mode,request,preview } = pendingImport
      const result=await api<{alreadyImported:boolean}>(base + '/imports/' + mode, 'POST', { ...request,...values,digest:preview.origin.digest })
      setPendingImport(undefined)
      setTab('repository')
      await refresh()
      setNotice(result.alreadyImported?'该版本已在技能仓库':'已入库并提交 Cisco 扫描')
    })
  }

  function installFromRepository(skill:Draft,values:{version?:string;updateVersion?:string}) {
    return run(async () => {
      const result=await api<{status:'installed'|'pending'}>(base+'/repository/'+skill.id+'/install','POST',values)
      setInstalling(undefined)
      setUpdate(undefined)
      setTab(result.status==='installed'?'installed':'reviews')
      await refresh()
      setNotice(result.status==='installed'?'已在当前工作空间启用':'已提交 Cisco 扫描，通过后自动启用，有风险时转人工确认')
    })
  }

  function detectUpdate(skill:Draft) {
    setUpdate(previous=>previous?.skill.id===skill.id ? previous : {skill})
    return run(async()=>{
      const result=await api<UpdateCheck>(base+'/repository/'+skill.id+'/update')
      setUpdate({skill,result})
    })
  }

  function submitDecision({ reason }: { reason: string }) {
    return run(async () => {
      if (!review || !decision) return
      await api(base + '/reviews/' + review.id, 'POST', { action: decision, reason })
      setReviewId(undefined)
      setDecision(undefined)
      await refresh()
    }, '审核状态已更新')
  }

  function installation(release: Release, install: boolean) {
    return run(async () => {
      await api(base + '/installations/' + release.id, install ? 'PUT' : 'DELETE')
      if (install) {
        setPreview(undefined)
        setTab('installed')
      }
      await refresh()
    }, install ? '已在当前工作空间启用' : '已在当前工作空间停用')
  }

  function openRelease(release: Release) {
    return run(async () => {
      const detail = await api<{ name: string; content: string }>(base + '/market/' + release.id)
      setPreview({ ...detail, release })
    })
  }

  function showReview(id:string) {
    setError('')
    setDecision(undefined)
    setReviewId(id)
  }

  function repositoryActions(row:RepositoryEntry) {
    if (!('content' in row)) return <Space size={4}>
      <Button type="link" size="small" disabled={busy} onClick={()=>void openRelease(row)}>预览</Button>
      {writable && !row.installed && <Button type="link" size="small" disabled={busy} onClick={()=>void installation(row,true)}>启用</Button>}
    </Space>
    const previewSkill=()=>setPreview(row)
    if (!writable) return <Button type="link" size="small" onClick={previewSkill}>预览</Button>
    const external=isExternal(row.origin)
    const latest=row.latestReleaseId
    const showVersions=()=>{setSource('internal');setQuery(row.name);setTab('market')}
    const submitVersion=()=>{setError('');setInstalling(row)}
    const checkUpdate=()=>void detectUpdate(row)
    const previewAction={key:'preview',label:'预览',onClick:previewSkill}
    const versionAction={key:'versions',label:'查看版本',onClick:showVersions}
    const submitAction={key:'submit',label:'提交版本',onClick:submitVersion}
    const updateAction={key:'update',label:'检测更新',onClick:checkUpdate}
    const primary=latest && row.latestReviewStatus==='pending'
      ? {key:'review',label:'查看审核',onClick:()=>showReview(latest)}
      : external && !latest ? {key:'scan',label:'提交扫描',onClick:()=>void installFromRepository(row,{})}
      : !external && !row.versions.length ? submitAction
      : row.versions.length && !row.installedVersion ? versionAction
      : external ? updateAction : previewAction
    const options:MenuProps['items']=[
      previewAction,
      {key:'edit',label:'编辑',onClick:()=>{setError('');setEditor(row)}},
      ...(external?[updateAction]:row.latestReviewStatus==='pending'?[]:[submitAction]),
      ...(row.versions.length?[versionAction]:[]),
    ].filter(item=>item.key!==primary.key)
    options.push({type:'divider'},{key:'delete',label:'删除',danger:true,onClick:()=>{setError('');setDeleting(row)}})
    return <Space size={4}>
      <Button type="link" size="small" disabled={busy} onClick={primary.onClick}>{primary.label}</Button>
      <Dropdown trigger={['click']} menu={{items:options}}>
        <Button type="text" size="small" disabled={busy} aria-label={row.name+'的更多操作'}>更多</Button>
      </Dropdown>
    </Space>
  }

  const visible = market.filter(release => [release.name, release.description, release.publisher, release.version]
    .some(value => value.toLowerCase().includes(query.trim().toLowerCase())))

  const repositoryEntries:SkillRow[] = [...(repository.official??[]),...repository.drafts,...market.filter(release=>release.ownedByWorkspace===false)]
  const needle=repositoryQuery.trim().toLocaleLowerCase()
  const filteredRepository=repositoryEntries.filter(row=>
    (repositorySource==='all'||rowSource(row)===repositorySource) &&
    (!needle||[row.name,row.description,rowSource(row),'source' in row?undefined:row.origin?.label].some(value=>value?.toLocaleLowerCase().includes(needle))))
  const counters = [
    { key:'repository', label:'仓库条目', value:repositoryEntries.length },
    ...(writable ? [{ key:'reviews', label:'待处理版本', value:reviews.filter(item => item.status === 'pending').length }] : []),
    { key:'installed', label:'已启用版本', value:repository.installed.filter(item => item.reviewStatus === 'approved').length },
  ]
  const items: NonNullable<TabsProps['items']> = [
      { key: 'repository', label: '技能仓库', children: <>
        <div className="skill-repository-toolbar">
          <Space wrap>
            <Input aria-label="搜索仓库技能" placeholder="搜索名称或描述" allowClear
              value={repositoryQuery} onChange={event=>setRepositoryQuery(event.target.value)} />
            <Select<RepositorySource|'all'> aria-label="按来源筛选" value={repositorySource} onChange={setRepositorySource}
              options={[{value:'all',label:'全部来源'},...(['官方仓库','ClawHub','SkillHub','自有'] as const).map(label=>({value:label,label}))]} />
          </Space>
          {writable && <Space wrap>
            <Upload accept=".zip,application/zip" showUploadList={false} disabled={busy}
              beforeUpload={file => { void uploadZip(file); return false }}>
              <Button disabled={busy}>上传 ZIP</Button>
            </Upload>
            <Button type="primary" disabled={busy} onClick={() => { setError(''); setEditor('new') }}>新建技能</Button>
          </Space>}
        </div>
        <Table<SkillRow> scroll={{ x: 640 }} tableLayout="fixed" size="small" rowKey="id" loading={busy}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={repositoryEntries.length?'没有匹配的技能':'技能仓库暂无条目'} /> }}
          dataSource={filteredRepository} columns={[
          { title:'技能',render:(_,row)=><div className="skill-repository-name">
            <Typography.Text strong ellipsis={{tooltip:row.name}}>{row.name}</Typography.Text>
            {row.description && <Typography.Text type="secondary" ellipsis={{tooltip:row.description}}>{row.description}</Typography.Text>}
          </div> },
          { title:'来源',width:92,render:(_,row)=><Tag>{rowSource(row)}</Tag> },
          { title:'版本',width:106,render:(_,row)=>!('content' in row) ? row.version
            : row.installedVersion??row.versions[0]??row.origin?.version??'—' },
          { title:'状态',width:126,render:(_,row)=>{
            if('source' in row)return <Tag color="blue">设备端管理</Tag>
            const status=repositoryStatus(row)
            return <Tag color={status.color}>{status.text}</Tag>
          } },
          { title:'操作',width:174,render:(_,row)=>'source' in row?
            <Button type="link" size="small" onClick={()=>Modal.info({
              title:'使用 acp-plan',okText:'知道了',content:<>
                <p>请在 DSH 设备上安装 Node.js 20+，在「VACP → 版本更新」升级到构建 68 或更高版本。首次使用时，请在「技能仓库」中下载并启用 acp-plan。原有规划技能的启用状态会保留。</p>
                <p>在 DSH 的运行环境中设置 <code>VACP_ACP_COMMAND</code> 为 ACP 可执行文件，启动参数用 <code>VACP_ACP_ARGS</code> 指定为 JSON 字符串数组。两项都未设置时使用本机已登录的 Codex CLI。</p>
                <p>在 DSH 会话中发送以下指令，再补充你的任务。</p>
                <Typography.Paragraph copyable>用 acp-plan 规划并施工</Typography.Paragraph>
                <p>选择模型，检测通过后确认是否终审。检测、规划和可选终审分别消耗一次模型调用，每次最多等待 1 小时。对侧报错或断连时立即结束，不自动切换或重试。</p>
              </>
            })}>使用说明</Button>:repositoryActions(row) },
        ]} />
      </> },
      ...(writable ? [{ key: 'reviews', label: '版本审核', children:
        <Table<Review> size="small" rowKey="id" loading={busy} dataSource={reviews}
          locale={{ emptyText: '暂无版本提交' }} columns={[
            { title: '技能', dataIndex: 'name' },
            { title: '版本', dataIndex: 'version' },
            { title: '审核方式', render: (_, row) => reviewModeLabel(row) },
            { title: '状态', render: (_,row) => <Tag>{row.status==='approved'&&row.installRequested &&
              repository.installed.some(version=>version.id===row.id)?'已启用':reviewLabels[row.status]??row.status}</Tag> },
            { title: 'Cisco 扫描', dataIndex: 'scanStatus', render: (value: string | null) => <Tag>{value ? scanLabels[value] : '未扫描'}</Tag> },
            { title: '操作', render: (_, row) => <Button type="link" onClick={()=>showReview(row.id)}>查看审核</Button> },
          ]} />
      }] : []),
      { key: 'market', label: '市场', children: <>
        <Tabs activeKey={source} items={[
          { key: 'skillhub', label: 'SkillHub' }, { key: 'clawhub', label: 'ClawHub' }, { key: 'internal', label: '共享版本' },
        ]} onChange={value => {
          setCatalogQuery('')
          setSubmittedQuery('')
          setSource(value as Source)
        }} />
        {source !== 'internal' ? <>
          <Space wrap>
            <Input.Search aria-label="搜索外部市场" placeholder="按技能关键词搜索" enterButton="搜索"
              maxLength={100} allowClear value={catalogQuery} onChange={event => setCatalogQuery(event.target.value)}
              onSearch={value => { setSubmittedQuery(value.trim()); setCatalogRevision(revision => revision + 1) }} />
            {submittedQuery ? <Select<CountSort|'relevance'> aria-label="市场排序" value={searchSort} onChange={setSearchSort}
              options={[{value:'relevance',label:'搜索相关度'},...countSortOptions]} style={{minWidth:134}} />
              : <Select<CountSort|'trending'> aria-label="市场排序" value={browseSort} onChange={setBrowseSort}
                options={[{value:'trending',label:source==='clawhub'?'近 7 天趋势':'近期飙升'},...countSortOptions]} style={{minWidth:134}} />}
          </Space>
          {source==='clawhub' && submittedQuery && searchSort!=='relevance' && <Typography.Paragraph type="secondary" style={{margin:'8px 0 0'}}>
            按当前搜索结果排序
          </Typography.Paragraph>}
          {catalogError && <Alert type="error" title={catalogError} showIcon
            action={<Button size="small" onClick={() => setCatalogRevision(revision => revision + 1)}>重试</Button>} />}
          <Table<CatalogEntry> style={{ marginTop: 12 }} scroll={{ x: 1040 }} size="small" rowKey="id" loading={catalogBusy}
            dataSource={catalog} locale={{ emptyText: catalogError ? '目录加载失败' : '没有匹配的技能' }}
            columns={[
              ...(catalogSort==='trending' ? [{title:'趋势排名',dataIndex:'trendRank',width:92,
                render:(rank?:number)=>rank===undefined?'—':<Tag color={rank<=3?'geekblue':undefined}>#{rank}</Tag>}] : []),
              { title: '技能', dataIndex: 'name' },
              { title: '作者', dataIndex: 'owner' },
              { title: '描述', dataIndex: 'description', ellipsis: true },
              { title: '下载量', dataIndex: 'downloads', align:'right', width:106, render:showCount },
              { title: '收藏数', dataIndex: 'stars', align:'right', width:86, render:showCount },
              { title: '安装 / 评论', width:112, render:(_,row)=>showCount(row.installs)+' / '+showCount(row.comments) },
              { title: '版本 / 更新', width:115, render:(_,row)=> <Space orientation="vertical" size={0}>
                <span>{row.version || '—'}</span>
                {!!row.updatedAt && <Typography.Text type="secondary">{new Date(row.updatedAt).toLocaleDateString('zh-CN')}</Typography.Text>}
              </Space> },
              { title: '价格', dataIndex: 'price', render: (value: string) => value || '—' },
              { title: '操作', render: (_, row) => <Space wrap>
                {writable && <Button disabled={busy} onClick={() => void run(() =>
                  openImport('external',{source,owner:row.owner,slug:row.slug,version:row.version}))}>导入到仓库</Button>}
                <Button type="link" href={row.link} target="_blank" rel="noopener noreferrer">来源详情</Button>
              </Space> },
            ]} />
        </> : <>
        <Input aria-label="搜索技能" placeholder="按名称、描述、发布空间或版本搜索" value={query} onChange={event => setQuery(event.target.value)} allowClear />
        <Table<Release> style={{ marginTop: 12 }} scroll={{ x: 680 }} size="small" rowKey="id" loading={busy}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={query.trim() ? '没有匹配的技能' : '市场暂无已发布技能'} /> }}
          dataSource={visible} columns={[
          { title: '技能', dataIndex: 'name' },
          { title: '描述', dataIndex: 'description' },
          { title: '发布空间', dataIndex: 'publisher' },
          { title: '版本', dataIndex: 'version' },
          { title: '来源', render: (_, row) => <Tag>{rowSource(row)}</Tag> },
          { title: '操作', render: (_, row) => <Space wrap>
            <Button type="link" disabled={busy} onClick={() => void openRelease(row)}>查看详情</Button>
            {row.installed && <Tag color="green">已启用</Tag>}
          </Space> },
        ]} />
        </>}
      </> },
      { key: 'installed', label: '已启用', children:
        <Table<Repository['installed'][number]> scroll={{ x: 560 }} size="small" rowKey="id" loading={busy}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前工作空间暂无已启用技能">
            <Button onClick={() => { setQuery(''); setTab('market') }}>浏览技能市场</Button>
          </Empty> }} dataSource={repository.installed} columns={[
          { title: '技能', dataIndex: 'name' },
          { title: '来源', render: (_,row)=><Tag>{rowSource(row)}</Tag> },
          { title: '版本', dataIndex: 'version' },
          { title: '状态', dataIndex: 'reviewStatus', render: (value: string) => <Tag>{reviewLabels[value] ?? value}</Tag> },
          { title: '操作', render: (_, row) => <Space wrap>
            {row.content !== null && <Button type="link" onClick={() => setPreview({ name:row.name, content:row.content ?? '' })}>预览</Button>}
            {writable && isExternal(row.origin) && repository.drafts.some(draft=>draft.id===row.skillId) &&
              <Button type="link" disabled={busy} onClick={()=>{
                const skill=repository.drafts.find(draft=>draft.id===row.skillId)
                if(skill)void detectUpdate(skill)
              }}>检测更新</Button>}
            {writable && <Popconfirm title="在当前工作空间停用此版本？" onConfirm={() => installation(row, false)}>
              <Button type="link" danger disabled={busy}>停用</Button>
            </Popconfirm>}
          </Space> },
        ]} /> },
  ]
  return <div className="skill-workbench">
    <div className="skill-metrics" aria-label="技能概览">
      {counters.map(item => <button key={item.key} className="skill-metric" onClick={() => setTab(item.key)}>
        <span>{item.label}</span><strong>{busy && item.value === 0 ? '—' : item.value}</strong>
        <span aria-hidden="true" className="skill-metric-arrow">↗</span>
      </button>)}
    </div>
    <Card className="skill-panel">
    {error && <Alert type="error" title={error} showIcon />}
    {notice && <Alert type="success" title={notice} showIcon />}
    <Tabs activeKey={tab === 'market' ? 'market' : 'repository'} onChange={setTab}
      tabBarExtraContent={<Button disabled={busy} onClick={() => {
        if (tab === 'market' && source !== 'internal') setCatalogRevision(value => value + 1)
        else void run(refresh)
      }}>刷新</Button>} items={[
        { key: 'repository', label: '仓库', children: <Tabs size="small" onChange={setTab}
          activeKey={tab === 'market' ? 'repository' : tab} items={items.filter(item => item.key !== 'market')} /> },
        ...items.filter(item => item.key === 'market'),
      ]} />
    <Modal title={deleting?'删除「'+deleting.name+'」？':'删除技能'} open={Boolean(deleting)} confirmLoading={busy}
      okText="删除" cancelText="取消" okButtonProps={{danger:true}}
      onCancel={()=>{if(!busy)setDeleting(undefined)}} onOk={()=>{if(deleting)void deleteSkill(deleting)}}>
      <Typography.Paragraph>将永久删除该技能的所有版本、扫描和审核记录，并在当前工作空间停用。</Typography.Paragraph>
      {error && <Alert type="error" title={error} showIcon />}
    </Modal>
    <Modal title="确认导入到仓库" open={Boolean(pendingImport)} width={720} footer={null} destroyOnHidden
      onCancel={() => { if (!busy) setPendingImport(undefined) }}>
      {pendingImport && <>
        <Typography.Paragraph>
          {pendingImport.preview.origin.label}{pendingImport.preview.origin.version && ' · ' + pendingImport.preview.origin.version}
          {pendingImport.preview.origin.license && ' · ' + pendingImport.preview.origin.license}
        </Typography.Paragraph>
        <Alert type="info" title="只导入 SKILL.md，确认后自动扫描"
          description={'审核通过后在当前工作空间启用并共享。'+(pendingImport.preview.omitted>0
            ? '其余 '+pendingImport.preview.omitted+' 个文件不会导入。依赖这些文件的技能可能无法独立使用。' : '')} />
        {error && <Alert type="error" title={error} />}
        <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',maxHeight:260,overflow:'auto'}}>{pendingImport.preview.content}</pre>
        <Form name="skill-import" layout="vertical" disabled={busy} onFinish={confirmImport}
          initialValues={{name:pendingImport.preview.name,description:pendingImport.preview.description}}>
          <Form.Item name="name" label="技能名称" rules={[{required:true,whitespace:true}]}><Input maxLength={80} /></Form.Item>
          <Form.Item name="description" label="描述" rules={[{required:true,whitespace:true}]}><Input maxLength={250} /></Form.Item>
          <Button type="primary" htmlType="submit" loading={busy}>导入并扫描</Button>
        </Form>
      </>}
    </Modal>
    <Modal title={editor === 'new' ? '新建技能' : '编辑技能'} open={Boolean(editor)} footer={null} destroyOnHidden
      onCancel={() => setEditor(undefined)}>
      {error && <Alert type="error" title={error} />}
      <Form name="skill-editor" layout="vertical" disabled={busy} initialValues={editor === 'new' ? {} : editor} onFinish={saveDraft}>
        <Form.Item name="name" label="技能名称" rules={[{ required: true, whitespace: true }]}><Input maxLength={80} /></Form.Item>
        <Form.Item name="description" label="描述" rules={[{ required: true, whitespace: true }]}><Input maxLength={250} /></Form.Item>
        <Form.Item name="content" label="SKILL.md 内容" rules={[{ required: true, whitespace: true }]}><Input.TextArea rows={10} maxLength={32000} /></Form.Item>
        <Button type="primary" htmlType="submit">保存技能</Button>
      </Form>
    </Modal>
    <Modal title="提交技能版本" open={Boolean(installing)} footer={null} destroyOnHidden onCancel={() => {if(!busy)setInstalling(undefined)}}>
      <p>Cisco 扫描通过且无中危或更高风险时自动启用。中危、高危转人工确认。</p>
      {error && <Alert type="error" title={error} />}
      {installing && <Form<{version:string}> name="skill-release" layout="vertical" disabled={busy}
        onFinish={values=>void installFromRepository(installing,values)}>
        <Form.Item name="version" label="版本号" rules={[{required:true,pattern:/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/}]}>
          <Input placeholder="1.0.0" maxLength={32} />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={busy}>提交扫描</Button>
      </Form>}
    </Modal>
    <Modal title={update?.skill.name ? '检测更新 · '+update.skill.name : '检测更新'}
      open={Boolean(update)} footer={null} destroyOnHidden onCancel={()=>{if(!busy)setUpdate(undefined)}}>
      {error && <Alert type="error" title={error} />}
      {update?.result && <Space orientation="vertical">
        <Typography.Text>当前版本 {update.result.currentVersion??'—'}</Typography.Text>
        <Typography.Text strong>市场版本 {update.result.latestVersion}</Typography.Text>
        {!update.result.updateAvailable && <Tag color="green">已是市场最新版本</Tag>}
      </Space>}
      {update && <Space wrap style={{marginTop:12}}>
        <Button loading={busy} onClick={()=>void detectUpdate(update.skill)}>重新检测</Button>
        {update.result?.updateAvailable && <Button type="primary" disabled={busy} onClick={()=>void installFromRepository(
          update.skill,{updateVersion:update.result?.latestVersion})}>扫描并更新</Button>}
      </Space>}
    </Modal>
    <Drawer title={review && review.name + ' · ' + review.version} open={Boolean(review)}
      size="min(640px, 100vw)" destroyOnHidden onClose={() => { if (!busy) { setReviewId(undefined); setDecision(undefined) } }}>
      {review && <>
        <Space wrap>
          <Tag>{reviewLabels[review.status]}</Tag>
          <Tag>{reviewModeLabel(review)}</Tag>
          <Tag>Cisco {review.scanReport?.engine ?? 'Skill Scanner'}</Tag>
          <Tag>{review.scanStatus ? scanLabels[review.scanStatus] : '未扫描'}</Tag>
        </Space>
        {review.scanReport && ['passed','blocked'].includes(review.scanStatus ?? '') && <ul>
          {review.scanReport.findings.length === 0 ? <li>{review.status==='pending' ? '无扫描发现，等待人工确认。' : '无扫描发现。'}</li> :
            review.scanReport.findings.map((finding,index) => <li key={index}>
              {finding.severity} · {finding.rule}{finding.line === null ? '' : ' · 扫描文档第 ' + finding.line + ' 行'}
            </li>)}
        </ul>}
        {review.scanError && <Alert type="error" title={scanErrors[review.scanError] ?? '扫描失败'}
          action={review.status === 'pending' && review.scanStatus === 'failed' && review.scanError !== 'invalid_skill_metadata' && <Button disabled={busy} onClick={() => void run(async () => {
            await api(base + '/reviews/' + review.id + '/rescan', 'POST')
            await refresh()
          }, '已重新排队扫描')}>重新检测</Button>} />}
        <Typography.Paragraph copyable={Boolean(review.digest)} code style={{ overflowWrap:'anywhere' }}>{review.digest ?? '待生成摘要'}</Typography.Paragraph>
        {review.reason && <Typography.Paragraph>{review.reason}</Typography.Paragraph>}
        <pre className="skill-document">{review.content}</pre>
        {error && <Alert type="error" title={error} showIcon />}
        <Space wrap>
          {review.status === 'pending' && review.scanStatus === 'passed' && (review.canApprove
            ? <Button type="primary" onClick={() => setDecision('approved')}>{review.installRequested?'批准并启用':'批准并发布'}</Button>
            : <Typography.Text type="secondary">请由另一位管理员审核</Typography.Text>)}
          {review.status === 'pending' && <Button danger onClick={() => setDecision('rejected')}>驳回</Button>}
          {review.status === 'approved' && <Button danger onClick={() => setDecision('revoked')}>撤销版本</Button>}
        </Space>
        {decision && <Form key={decision} name="skill-decision" layout="vertical" disabled={busy} onFinish={submitDecision}>
          <Form.Item name="reason" label={decision === 'revoked' ? '撤销原因' : '审核理由'} rules={[{ required:true, whitespace:true }]}>
            <Input.TextArea maxLength={500} rows={3} />
          </Form.Item>
          <Button type="primary" danger={decision !== 'approved'} htmlType="submit" loading={busy}>确认{decision === 'approved' ? (review.installRequested?'启用':'发布') : decision === 'revoked' ? '撤销' : '驳回'}</Button>
        </Form>}
      </>}
    </Drawer>
    <Drawer title={preview?.name} open={Boolean(preview)} size="min(640px, 100vw)"
      footer={preview?.release && writable && !preview.release.installed
        ? <Button type="primary" loading={busy} onClick={() => {
          if (preview.release) void installation(preview.release, true)
        }}>启用到当前工作空间</Button> : null}
      onClose={() => { if (!busy) setPreview(undefined) }}>
      {error && <Alert type="error" title={error} showIcon />}
      {preview?.release && <>
        <Space wrap><Tag>{preview.release.version}</Tag><Typography.Text type="secondary">{preview.release.publisher}</Typography.Text></Space>
        <Typography.Paragraph>{preview.release.description}</Typography.Paragraph>
      </>}
      <pre className="skill-document">{preview?.content}</pre>
    </Drawer>
    </Card>
  </div>
}
