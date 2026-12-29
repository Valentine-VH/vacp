import { useEffect, useState } from 'react'
import { Alert, Button, Spin, Typography } from 'antd'
import { ApiOutlined, CheckCircleOutlined, CloudOutlined, DownloadOutlined, ExpandOutlined, FolderOpenOutlined,
  LaptopOutlined, ReloadOutlined, WindowsFilled } from '@ant-design/icons'
import { vahInstallSteps, vahLinks, type VahFiles } from './vah-install'
import './vah-download.css'

const preview = new URL('./assets/vah-desktop.png',import.meta.url).href
const logo = new URL('./assets/vah-icon.svg',import.meta.url).href
type Props = { workspaceId:string; api:<T>(path:string)=>Promise<T> }

export default function VahDownload({workspaceId,api}:Props) {
  const base='workspaces/'+encodeURIComponent(workspaceId)+'/agent-plugins/apps/va-harness'
  const [files, setFiles]=useState<VahFiles>()
  const [error, setError]=useState('')
  const [revision, setRevision]=useState(0)
  useEffect(()=>{
    let current=true
    setFiles(undefined)
    setError('')
    api<VahFiles>(base).then(result=>{ if(current) setFiles(result) })
      .catch(cause=>{ if(current) setError(cause instanceof Error ? cause.message : '无法读取桌面版发布信息') })
    return ()=>{ current=false }
  },[api,base,revision])

  const retry=<Button size="small" icon={<ReloadOutlined/>} onClick={()=>setRevision(n=>n+1)}>刷新</Button>
  if(error) return <Alert showIcon type="error" title={error} action={retry}/>
  if(!files) return <div className="vah-loading"><Spin aria-label="读取桌面版发布信息"/></div>
  const {desktop,addOn}=vahLinks(workspaceId,files)
  const {release,plugin}=files
  const build = desktop && release ? release.build : 0
  return <div className="vah-download">
    <section className="vah-feature" aria-label="Windows 桌面版">
      <div className="vah-copy">
        <div className="vah-product">
          <img src={logo} width="46" height="46" alt=""/>
          <div><h2>VAH 桌面版</h2><span>Windows x64{desktop && release && `　·　v${release.version} B${release.build}`}</span></div>
        </div>
        <p>把多个仓库放进同一个工作区，追踪调用链、对比实现。桌面和终端共用本机会话，也可以选择在 Web 和 App 续聊。</p>
        {desktop && release ? <>
          <div className="vah-download-action">
            <Button size="large" type="primary" icon={<WindowsFilled/>} href={desktop} download={release.filename}>下载 Windows 版</Button>
            <span>ZIP · {(release.bytes/1048576).toFixed(1)} MiB</span>
          </div>
          <div className="vah-included"><CheckCircleOutlined/>已含 VACP 插件和运行环境</div>
          {build >= 15 && <p>新安装默认使用 Metro，升级沿用经典外观。可在「桌面设置 → 外观」随时切换。</p>}
          <details className="vah-digest">
            <summary>查看文件与 SHA-256</summary>
            <div>{release.filename}</div>
            <Typography.Text code copyable={{text:release.sha256,tooltips:['复制 SHA-256','已复制']}}>{release.sha256}</Typography.Text>
            <p>在 PowerShell 运行 <code>{'Get-FileHash .\\'+release.filename}</code> 核对下载摘要。本预览包未做 Windows 代码签名。</p>
          </details>
        </> : <Alert showIcon type="info" title="当前服务暂无配对的桌面安装包" action={retry}
          description="请联系管理员发布与当前服务证书和插件匹配的 Windows 版。"/>}
      </div>
      <a className="vah-preview" href={preview} target="_blank" rel="noopener noreferrer" aria-label="查看桌面界面大图">
        <img src={preview} width="1528" height="1028" alt="VAH 双目录工作区示例，左侧选择项目和会话，中间输入问题并选择模型"/>
        <ExpandOutlined/>
      </a>
    </section>
    <section className="vah-guide" aria-labelledby="vah-start">
      <h2 id="vah-start">开始使用</h2>
      <ol>
        <li><LaptopOutlined/><div><h3>1. 解压并启动</h3>
          <p>把 ZIP 完整解压到本机目录，双击 <code>VAH.exe</code>。要使用终端，可在解压目录运行 <code>.\bin\vah.cmd tui</code>。</p></div></li>
        <li><CloudOutlined/><div><h3>2. 登录 VACP</h3>
          <p>点击左下角「VACP 账号」，用邮箱或网页授权登录。确认服务地址后选择空间和模型，也可以手动指定其他服务源。</p></div></li>
        <li><FolderOpenOutlined/><div><h3>3. 选择工作区</h3>
          <p>打开一个目录，或为新工作区添加多个仓库。试着问「梳理项目结构，标出入口文件和关键调用」。</p></div></li>
      </ol>
      {plugin?.presetOrigin && <div className="vah-origin"><span>下载默认源</span>
        <Typography.Text copyable={{text:plugin.presetOrigin,tooltips:['复制服务地址','已复制']}}>{plugin.presetOrigin}</Typography.Text>
      </div>}
      {build >= 10 && <p>使用 B10 及以上配对版，可在「桌面设置 → 在线更新」检查更新。更早版本请下载上方 ZIP，退出旧版后完整解压到新目录。</p>}
      <p className="vah-privacy">{build >= 9
        ? '新项目的桌面对话默认工作区可写。可在输入框底部切换为只读。完全权限还可执行本机命令、访问工作区外文件。'
        : build >= 7
          ? <>桌面版默认只读。点击{build >= 8 ? '输入框底部的「只读」' : '右上角盾牌'}可允许当前对话写入工作区。完全权限还可执行本机命令、访问工作区外文件。</>
          : '文件工具只读。'}提问和相关项目内容会发送给所选模型。</p>
      <p className="vah-privacy">{build >= 9
        ? <>首次登录默认接入本人的个人 Chat，已有同步设置保留。远程续聊默认只读。{build >= 11 && '允许远程修改文件需单独授权。'}</>
        : '对话同步默认关闭，远程续聊仅可读取工作区。'}可在「VACP 账号 → 对话同步」调整。保持 VAH 在线，用同一账号打开「Chat → Agent 会话」。</p>
    </section>
    {plugin && addOn && <section className="vah-extra">
      <div><ApiOutlined/><h2>单独下载 VACP 插件</h2><span>v{plugin.version} B{plugin.build}</span>
        <Button icon={<DownloadOutlined/>} href={addOn} download={plugin.filename}>下载插件 .tgz</Button></div>
      <p>适用于已安装 VAH 的用户。首次下载桌面版可跳过这一步。</p>
      <details><summary>安装到已有 VAH</summary>
        <ol>{vahInstallSteps(plugin.presetOrigin,plugin.sha256).map(line=><li key={line}>{line}</li>)}</ol>
      </details>
    </section>}
  </div>
}
