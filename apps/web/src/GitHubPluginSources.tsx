import { useEffect, useState } from 'react'
import { Alert, Button, Card, Empty, Flex, Input, List, Modal, Popconfirm, Select, Space, Tag, Typography } from 'antd'

type Host = 'dsh' | 'opencode'
type Asset = { id: string; filename: string; bytes: number; sha256: string | null }
type CachedRelease = Omit<Asset, 'sha256'> & { sha256: string; tag: string; syncedAt: string }
type LatestRelease = { tag: string; assets: Asset[] }
type Source = {
  id: string; fullName: string; description: string | null; stars: number
  updatedAt: string | null; archived: boolean; host: Host; release?: CachedRelease | null
}
type SearchResults = { items: Source[]; incomplete: boolean }
type Api = <T>(path: string, method?: string, body?: object) => Promise<T>
const sourceKey = (source: Source) => source.id + '/' + source.host
const hostOptions = [{ value: 'dsh', label: 'DeepSeek Harness' }, { value: 'opencode', label: 'OpenCode' }]
const errorMessage = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback
const fileSize = (bytes: number) => bytes >= 1024 ** 2 ? (bytes / 1024 ** 2).toFixed(2) + ' MiB' : Math.ceil(bytes / 1024) + ' KiB'

export function GitHubPluginSources({ workspaceId, writable, api }: { workspaceId: string; writable: boolean; api: Api }) {
  const base = 'workspaces/' + workspaceId + '/agent-plugin-github'
  const [sources, setSources] = useState<Source[]>([])
  const [loading, setLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [revision, setRevision] = useState(0)
  const [host, setHost] = useState<Host>('dsh')
  const [query, setQuery] = useState('')
  const [repository, setRepository] = useState('')
  const [results, setResults] = useState<SearchResults>()
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [pending, setPending] = useState('')
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string }>()
  const [candidate, setCandidate] = useState<{ source: Source; latest: LatestRelease }>()
  const [assetId, setAssetId] = useState<string>()
  const [syncError, setSyncError] = useState('')
  const [syncing, setSyncing] = useState(false)

  useEffect(() => {
    let active = true
    setLoading(true)
    setListError('')
    void api<Source[]>(base).then(data => { if (active) setSources(data) })
      .catch(error => { if (active) setListError(errorMessage(error, 'GitHub 来源加载失败')) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [api, base, revision])

  async function search(value: string) {
    setSearching(true)
    setResults(undefined)
    setSearchError('')
    try {
      setResults(await api<SearchResults>(base + '/search?' + new URLSearchParams({ host, q: value.trim() })))
    } catch (error) {
      setSearchError(errorMessage(error, 'GitHub 搜索失败'))
    } finally {
      setSearching(false)
    }
  }

  async function add(name: string, target: Host, key: string) {
    setPending(key)
    setFeedback(undefined)
    try {
      const source = await api<Source>(base, 'POST', { repository: name, host: target })
      setSources(previous => [source, ...previous.filter(item => sourceKey(item) !== sourceKey(source))])
      if (key === 'manual') setRepository('')
      setFeedback({ type: 'success', text: '已添加 ' + source.fullName })
    } catch (error) {
      setFeedback({ type: 'error', text: errorMessage(error, '添加失败') })
    } finally {
      setPending('')
    }
  }

  async function remove(source: Source) {
    const key = sourceKey(source)
    setPending(key)
    setFeedback(undefined)
    try {
      await api<void>(base + '/' + key, 'DELETE')
      setSources(previous => previous.filter(item => sourceKey(item) !== key))
    } catch (error) {
      setFeedback({ type: 'error', text: errorMessage(error, '移除失败') })
    } finally {
      setPending('')
    }
  }

  async function chooseRelease(source: Source) {
    const key = sourceKey(source)
    setPending(key + '/preview')
    setFeedback(undefined)
    try {
      const latest = await api<LatestRelease>(base + '/' + key + '/latest-release')
      setCandidate({ source, latest })
      setAssetId(latest.assets.length === 1 ? latest.assets[0].id : undefined)
      setSyncError('')
    } catch (error) {
      setFeedback({ type: 'error', text: errorMessage(error, '读取 GitHub Release 失败') })
    } finally {
      setPending('')
    }
  }

  async function syncRelease() {
    if (!candidate || !assetId) return
    const { source, latest } = candidate
    const key = sourceKey(source)
    setSyncing(true)
    setSyncError('')
    try {
      const release = await api<CachedRelease>(base + '/' + key + '/sync', 'POST', { assetId, tag: latest.tag })
      setSources(current => current.map(item => sourceKey(item) === key ? { ...item, release } : item))
      setCandidate(undefined)
      setFeedback({ type: 'success', text: '已同步 ' + source.fullName + ' ' + release.tag })
    } catch (error) {
      setSyncError(errorMessage(error, '同步失败'))
    } finally {
      setSyncing(false)
    }
  }

  const writesBlocked = loading || !!listError || !!pending
  function row(source: Source, saved: boolean) {
    const key = sourceKey(source)
    const url = 'https://github.com/' + source.fullName
    const alreadySaved = sources.some(item => sourceKey(item) === key)
    return <List.Item key={key} actions={[
      <Button key="releases" href={url + '/releases'} target="_blank" rel="noreferrer">
        {saved ? '打开 GitHub 手动安装' : '查看 Releases'}
      </Button>,
      ...(saved && source.release ? [
        <Button key="download" type="primary" href={`/api/v1/${base}/${key}/download/${source.release.sha256}`}>
          从 VACP 下载
        </Button>,
      ] : []),
      ...(writable && saved ? [
        <Button key="sync" loading={pending === key + '/preview'} disabled={writesBlocked}
          onClick={() => void chooseRelease(source)}>同步最新版</Button>,
      ] : []),
      ...(writable ? [saved
        ? <Popconfirm key="remove" title="从当前工作空间移除该条目？" okText="确认移除" cancelText="取消"
          onConfirm={() => remove(source)} disabled={writesBlocked}>
          <Button danger type="text" autoInsertSpace={false} loading={pending === key} disabled={writesBlocked}>移除</Button>
        </Popconfirm>
        : <Button key="add" type="primary" autoInsertSpace={false} loading={pending === key}
          disabled={alreadySaved || writesBlocked} onClick={() => void add(source.fullName, source.host, key)}>
          {alreadySaved ? '已添加' : '添加'}
        </Button>] : []),
    ]}>
      <List.Item.Meta title={<Space wrap>
        <a href={url} target="_blank" rel="noreferrer">{source.fullName}</a>
        <Tag>{source.host === 'dsh' ? 'DSH' : 'OpenCode'}</Tag>
        {source.archived && <Tag color="orange">已归档</Tag>}
      </Space>} description={<Space orientation="vertical" size={4}>
        {source.description && <Typography.Text>{source.description}</Typography.Text>}
        <Typography.Text type="secondary">
          ★ {source.stars.toLocaleString()} {source.updatedAt && ' · 推送于 ' + new Date(source.updatedAt).toLocaleDateString('zh-CN')}
        </Typography.Text>
        {saved && (source.release ? <Typography.Text type="secondary">
          {source.release.tag} · {source.release.filename} · {fileSize(source.release.bytes)} · 同步于 {new Date(source.release.syncedAt).toLocaleString('zh-CN')}
        </Typography.Text> : <Typography.Text type="secondary">尚未同步安装包</Typography.Text>)}
      </Space>} />
    </List.Item>
  }

  return <Flex vertical gap={16}>
    <Card title="发现 GitHub 插件">
      <Flex vertical gap={12}>
        <Typography.Text type="secondary">搜索公开仓库，安装前请查阅作者的 README 和发布说明。客户端标签用于归类。</Typography.Text>
        <Flex gap={8} wrap="wrap">
          <Select aria-label="目标客户端" options={hostOptions} value={host} disabled={searching || !!pending}
            style={{ minWidth: 175 }} onChange={value => { setHost(value); setResults(undefined); setSearchError('') }} />
          <Input.Search aria-label="GitHub 仓库搜索" placeholder={host === 'dsh' ? '如 dsh-find-plugin 或 DSH-*' : '如 opencode 插件仓库名称'}
            value={query} maxLength={80} style={{ flex: '1 1 260px' }} allowClear
            onChange={event => setQuery(event.target.value)} onSearch={value => void search(value)}
            enterButton={query.trim() ? '搜索 GitHub' : '发现热门插件'} loading={searching} />
        </Flex>
        {searchError && <Alert type="error" showIcon title={searchError} />}
        {results && <>
          {results.incomplete && <Alert type="info" showIcon title="GitHub 返回了部分结果，可以缩小搜索范围后重试" />}
          <List dataSource={results.items} renderItem={source => row(source, false)}
            locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未找到符合条件的仓库" /> }} />
        </>}
      </Flex>
    </Card>
    <Card title="工作空间的 GitHub 来源" extra={listError &&
      <Button onClick={() => setRevision(value => value + 1)}>重试</Button>}>
      <Flex vertical gap={12}>
        {writable && <form onSubmit={event => {
          event.preventDefault()
          if (repository.trim() && !writesBlocked) void add(repository.trim(), host, 'manual')
        }}>
          <Flex gap={8} wrap="wrap">
            <Input aria-label="GitHub 仓库地址" placeholder="https://github.com/owner/repo 或 owner/repo"
              value={repository} maxLength={200} style={{flex:'1 1 260px'}} onChange={event => setRepository(event.target.value)} />
            <Button htmlType="submit" loading={pending === 'manual'} disabled={writesBlocked || !repository.trim()}>
              添加到 {host === 'dsh' ? 'DSH' : 'OpenCode'} 列表
            </Button>
          </Flex>
        </form>}
        {listError && <Alert type="error" showIcon title={listError} />}
        {feedback && <Alert type={feedback.type} showIcon title={feedback.text} />}
        {!listError && <List loading={loading} dataSource={sources} renderItem={source => row(source, true)}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前工作空间还没有 GitHub 来源" /> }} />}
      </Flex>
    </Card>
    <Modal title={candidate && '同步 ' + candidate.source.fullName + ' ' + candidate.latest.tag}
      open={!!candidate} okText="同步安装包" cancelText="关闭" confirmLoading={syncing}
      closable={!syncing} mask={{ closable: !syncing }} keyboard={!syncing}
      cancelButtonProps={{ disabled: syncing }} okButtonProps={{ disabled: !assetId }}
      onCancel={() => setCandidate(undefined)} onOk={() => void syncRelease()}>
      {candidate && <Flex vertical gap={12}>
        {candidate.latest.assets.length ? <>
          <Select aria-label="Release 安装包" placeholder="选择一个发布附件" value={assetId} disabled={syncing}
            onChange={setAssetId} options={candidate.latest.assets.map(asset => ({
              value: asset.id, label: asset.filename + ' · ' + fileSize(asset.bytes),
            }))} />
          <Typography.Text type="secondary">同步成功后替换当前下载包。请按作者说明在目标客户端安装。</Typography.Text>
        </> : <Alert type="info" showIcon title="此 Release 没有 12 MiB 以内的 ZIP、TGZ 或 TAR.GZ 发布附件。" />}
        {syncError && <Alert type="error" showIcon title={syncError}
          action={<Button size="small" onClick={() => { setCandidate(undefined); void chooseRelease(candidate.source) }}>刷新发布</Button>} />}
      </Flex>}
    </Modal>
  </Flex>
}
