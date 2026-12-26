import { useEffect, useState } from 'react'
import { serviceOrigin } from './service-origin'
import { Alert, Button, Card, Empty, Modal, Space, Spin, Tabs, Tag, Typography } from 'antd'
import { GitHubPluginSources } from './GitHubPluginSources'
import { ServicePairing } from './ServicePairing'
import { vahInstallSteps } from './vah-install'
import { type Api } from './mobile/transport'

type PluginRelease = { version:string; build?:number; filename:string; bytes:number; sha256:string; presetOrigin?:string }
type Certificate = { fingerprint:string; validTo:string }
type Plugin = { id:string; name:string; kind?:'builtin'; description?:string; filename:string; available:boolean; releases?:PluginRelease[]; origin?:string; certificate?:Certificate|null }
type InstallLink = { path:string; expiresAt:string; origin?:string }
type Guide = { workspaceId:string; plugin:Plugin; release:PluginRelease } & (
  { status:'loading' } | { status:'ready'; url:string; expiresAt:string } | { status:'error'; error:string }
)

function dshLoginHint(origin: string, release: PluginRelease) {
  return release.presetOrigin === origin
    ? '插件已预置此下载地址的证书指纹。更换服务地址时，请填写目标 VACP 的证书指纹。'
    : '如需填写指纹，请到目标 VACP 的「插件 → VACP 发布」复制 DSH 服务证书的 SHA-256。'
}

function ServerCertificate({plugin,origin}:{plugin:Plugin;origin:string}) {
  const certificate = plugin.certificate
  if (!certificate) return <Typography.Text type="secondary">此实例尚未提供 DSH 服务证书</Typography.Text>
  return <ServicePairing config={{v:2,name:'VACP',origin:plugin.origin ?? origin,fingerprint:certificate.fingerprint}}
    validTo={certificate.validTo}/>
}

function installPrompt(origin: string, url: string, plugin: Plugin, release: PluginRelease) {
  if (plugin.kind==='builtin') return [
    '请在我指定的 DSH 实例安装并启用 '+plugin.name+' '+release.version+'。',
    '已登录 VACP 时，打开「VACP → 插件仓库」，找到该插件并点击「安装并启用」。',
    '也可以在 DSH「插件 → 添加插件」粘贴下面的临时链接。链接有效期为 10 分钟。',
    url,
  ].join('\n')
  return [
    '请在我指定的 '+plugin.name+' 实例中安装 VACP 插件。',
    '以下链接在签发后 10 分钟内可直接下载。如果过期，请让我重新打开「安装指南」。',
    url,
    ...(plugin.id === 'va-harness' ? vahInstallSteps(release.presetOrigin ?? origin,release.sha256).map((step,index)=>`${index+1}. ${step}`) : plugin.id === 'dsh' ? [
      '1. 在目标 DeepSeek Harness Desktop 打开「插件 → 添加插件」，粘贴上面的链接。如果需要本地文件，先通过链接下载 .tgz，再输入文件完整路径。',
      '2. 点击「安装」，完成后点击「立即启用」。已安装 VACP 插件时，也请用新链接重新安装。如果 DSH 提示重启，请重启后继续。',
      '3. 确认左侧出现「VACP」，打开该页面，把服务地址设为 '+origin+'。'+dshLoginHint(origin,release)+'停留在登录表单，由我输入邮箱和密码。',
    ] : [
      '1. 通过链接下载 .tgz 安装包。',
      '2. 将 .tgz 解压到用户指定的插件目录，在目标 OpenCode 项目的 opencode.json(c) 中加入解压后的 package 目录。OpenCode V2 使用 plugins，V1.18.29 及以上使用 plugin。',
      '3. 检查目标实例是否加载了 vacp_plugin_catalog。可使用包里的 cli.js 列出或下载仓库版本，凭据由我在终端输入。',
    ]),
    '如有多个实例，请先确认安装目标。',
  ].join('\n')
}

export function PluginMarketplace({ workspaceId, writable, api }: { workspaceId:string; writable:boolean; api:Api }) {
  const [plugins,setPlugins] = useState<Plugin[]>([])
  const [busy,setBusy] = useState(true)
  const [error,setError] = useState('')
  const [revision,setRevision] = useState(0)
  const [currentGuide,setGuide] = useState<Guide>()
  const guide = currentGuide?.workspaceId === workspaceId ? currentGuide : undefined
  const base = 'workspaces/' + workspaceId + '/agent-plugins'
  const origin = serviceOrigin()
  const downloadPath = (id: string, version?: string) => '/api/v1/' + base + '/' + id
    + (version ? '/versions/' + encodeURIComponent(version) : '') + '/download'
  const guideOrigin = guide?.status === 'ready' ? new URL(guide.url).origin : origin
  const prompt = guide?.status === 'ready' ? installPrompt(guideOrigin,guide.url,guide.plugin,guide.release) : undefined

  async function installLink(plugin:Plugin, release:PluginRelease) {
    const issued = await api<InstallLink>(`${base}/${plugin.id}/versions/${release.version}/install-link`, 'POST')
    return {url:new URL(issued.path,issued.origin ?? origin).href,expiresAt:issued.expiresAt}
  }

  function downloadProps(plugin:Plugin, release?:PluginRelease) {
    if (plugin.origin && plugin.origin !== origin && release) {
      // The user's session cookie belongs to this alias. Redeem a short-lived link at the publishing origin.
      return {onClick:() => { void installLink(plugin,release).then(link=>window.location.assign(link.url))
        .catch(cause=>setError(cause instanceof Error ? cause.message : '无法生成下载链接')) }}
    }
    return {href:downloadPath(plugin.id,release?.version)}
  }

  async function openGuide(plugin: Plugin, release: PluginRelease) {
    const pending = { workspaceId, plugin, release, status:'loading' } as const
    setGuide(pending)
    try {
      const link = await installLink(plugin,release)
      setGuide(current => current === pending ? {...pending,status:'ready',...link} : current)
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : '安装链接生成失败'
      setGuide(current => current === pending ? {...pending,status:'error',error} : current)
    }
  }

  useEffect(() => {
    let active = true
    setBusy(true)
    setError('')
    void api<Plugin[]>(base).then(result => { if (active) setPlugins(result) })
      .catch(cause => {
        if (active) {
          setPlugins([])
          setError(cause instanceof Error ? cause.message : '插件列表加载失败')
        }
      })
      .finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [api,base,revision])

  function pluginList(builtin:boolean) {
    const entries = plugins.filter(plugin => (plugin.kind==='builtin') === builtin)
    return <Card title={builtin?'DSH 内置插件':'支持的客户端'} extra={<Button loading={busy} onClick={() => setRevision(value => value + 1)}>刷新</Button>}>
      {error ? <Alert type="error" title={error} showIcon /> : <Spin spinning={busy}>
      {!entries.length && !busy && <Empty description={builtin?'当前服务暂无内置插件':'暂无客户端发布包'} />}
      <ul className="console-plugins">{entries.map(plugin => {
        const latest = plugin.releases?.[0]
        return <li key={plugin.id}>
          <div className="console-plugin-title">
            <Space wrap><strong>{plugin.name}</strong>
              <Tag color={plugin.available ? 'green' : undefined}>{plugin.available ? '可安装' : '待发布'}</Tag>
            </Space>
            {plugin.available && <Space wrap>
              <Button disabled={busy} {...downloadProps(plugin,latest)}>下载最新版</Button>
              <Button type="primary" disabled={busy || !latest}
                onClick={() => { if (latest) void openGuide(plugin,latest) }}>安装指南</Button>
            </Space>}
          </div>
          {plugin.description && <span>{plugin.description}</span>}
          {plugin.releases?.length ? plugin.releases.map(release => <Space key={release.version} wrap>
            <Tag>{release.version}{release.build ? ' · 构建 '+release.build : ''}</Tag>
            <Button type="link" size="small" className="console-plugin-file" {...downloadProps(plugin,release)}>{release.filename}</Button>
            {release !== latest && <Button size="small" disabled={busy}
              onClick={() => void openGuide(plugin,release)}>安装此版本</Button>}
            <Typography.Text type="secondary">{Math.ceil(release.bytes/1024)} KB</Typography.Text>
            <Typography.Text type="secondary" copyable={{text:release.sha256, tooltips:['复制插件包 SHA-256','已复制']}}>插件包 SHA-256</Typography.Text>
          </Space>) : plugin.available ? plugin.filename : '暂无可安装的 VACP 发布包'}
          {plugin.id==='va-harness' && latest?.presetOrigin && <Typography.Text type="secondary">
            下载默认源 <code>{latest.presetOrigin}</code> · 登录时可指定其他源
          </Typography.Text>}
          {(plugin.id==='dsh' || plugin.id==='va-harness') && <ServerCertificate plugin={plugin} origin={origin}/>}
        </li>
      })}</ul>
      </Spin>}
    </Card>
  }
  return <><Tabs items={[
    { key:'vacp', label:'VACP 发布', children:pluginList(false) },
    { key:'builtin', label:'内置插件', children:pluginList(true) },
    { key:'github', label:'GitHub 来源', children:<GitHubPluginSources workspaceId={workspaceId} writable={writable} api={api} /> },
  ]} />
    <Modal title={guide && '安装 '+guide.plugin.name+' 插件'} open={!!guide} onCancel={() => setGuide(undefined)}
      footer={guide?.status === 'ready' ? <Button type="primary" href={guide.url}>下载插件包</Button> : null}>
      {guide?.status === 'loading' && <Space role="status"><Spin size="small" />正在生成安装链接…</Space>}
      {guide?.status === 'error' && <Alert type="error" title={guide.error} showIcon
        action={<Button size="small" onClick={() => void openGuide(guide.plugin,guide.release)}>重试</Button>} />}
      {guide?.status === 'ready' && <>
        <Typography.Paragraph copyable={{ text:guide.url, tooltips:['复制安装链接','已复制'] }}>
          <code>{guide.release.filename}</code> · 到期 {new Date(guide.expiresAt).toLocaleTimeString()}
        </Typography.Paragraph>
        <ol>
          {guide.plugin.kind==='builtin' ? <>
            <li>在 DSH 打开「VACP → 插件仓库」，找到 {guide.plugin.name}，点击「安装并启用」。</li>
            <li>手动安装时，在 DSH「插件 → 添加插件」粘贴安装链接或选择下载的 .tgz 文件，然后启用插件。</li>
          </> : guide.plugin.id==='va-harness' ? vahInstallSteps(guide.release.presetOrigin ?? guideOrigin,guide.release.sha256)
            .map(step=><li key={step}>{step}</li>) : guide.plugin.id==='dsh' ? <>
            <li>在目标 DSH Desktop 打开「插件 → 添加插件」，粘贴安装链接。也可以下载插件包后输入文件的完整本地路径。</li>
            <li>点击「安装」，完成后点击「立即启用」。</li>
            <li>已有 VACP 插件时，用新链接重新安装。若 DSH 提示重启，请重启。</li>
            <li>从 DSH 左侧打开「VACP」，确认服务器地址后登录。{dshLoginHint(guideOrigin,guide.release)}</li>
          </> : <>
            <li>下载并解压安装包。在目标 OpenCode 项目的 <code>opencode.json(c)</code> 中填入解压后的 <code>package</code> 目录。</li>
            <li>OpenCode V2 使用 <code>plugins</code>，V1.18.29 及以上使用 <code>plugin</code>。</li>
            <li>在解压目录用 <code>node cli.js list</code> 登录并查看仓库。</li>
          </>}
        </ol>
        <Typography.Paragraph copyable={{ text: guideOrigin, tooltips: ['复制服务器地址', '已复制'] }}>
          服务器地址 <code>{guideOrigin}</code>
        </Typography.Paragraph>
        {(guide.plugin.id==='dsh' || guide.plugin.id==='va-harness') && <ServerCertificate plugin={guide.plugin} origin={guideOrigin}/>}
        <Typography.Title level={5}>安装提示词</Typography.Title>
        <Typography.Paragraph type="secondary">
          链接在签发后 10 分钟内可直接下载。过期后重新打开「安装指南」即可获取新链接。
        </Typography.Paragraph>
        <Typography.Paragraph copyable={{ text: prompt, tooltips: ['复制安装提示词', '已复制'] }}
          style={{ whiteSpace:'pre-wrap', overflowWrap:'anywhere', padding:12, border:'1px solid var(--ant-color-border-secondary)', borderRadius:8 }}>
          {prompt}
        </Typography.Paragraph>
      </>}
    </Modal>
    </>
}
