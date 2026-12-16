import { useState } from 'react'
import { AndroidOutlined, LockOutlined } from '@ant-design/icons'
import { useAppearance } from '@vacp/mobile-ui'
import { secureWorkbenchUrl } from './entry'
import '@vacp/mobile-workbench/shell.css'
import './mobile-access.css'

// This page has no authentication transport. The Android launcher carries no
// origin, grant or credentials: the installed app uses its own trusted pairing.
export default function MobileAccess({hash, onContinue}: {hash: string; onContinue: () => void}) {
  const { mode } = useAppearance()
  const [launchRequested, setLaunchRequested] = useState(false)
  const secureUrl = secureWorkbenchUrl(import.meta.env.VITE_VACP_MOBILE_HTTPS_ORIGIN, hash)
  const { userAgent } = navigator
  const android = /\bAndroid\b/i.test(userAgent) && !/Windows Phone/i.test(userAgent)
  // Embedded browsers may block intent links. Keep the manual steps available.
  const showLauncher = android && !/\bwv\b|MicroMessenger/i.test(userAgent)
  return <main className="mobile-workbench mw-access" data-mode={mode} aria-labelledby="access-title">
    <div className="mw-auth">
      <span className="mw-brand"><span className="vacp-whale" aria-hidden="true"/>VACP</span>
      <h1 id="access-title">连接移动工作台</h1>
      <p>当前使用 HTTP，连接未加密。
        <bdi className="mw-access-host" dir="ltr">{location.host}</bdi>
      </p>
      {secureUrl && <>
        <p id="access-check">请通过可信渠道向管理员核对下方地址。遇到证书警告，请停止访问。</p>
        <a className="mw-access-action" href={secureUrl} rel="noreferrer" aria-describedby="access-check">
          <LockOutlined aria-hidden/>打开 HTTPS 工作台
          <small dir="ltr">{secureUrl.split('#')[0]}</small>
        </a>
      </>}
      {showLauncher && <>
        <a className="mw-access-action" aria-describedby="access-app"
          href="intent://workbench/open#Intent;scheme=vacp;package=space.vacp.mobile;end"
          onClick={() => setLaunchRequested(true)}><AndroidOutlined aria-hidden/>打开 VACP App</a>
        <p role="status">{launchRequested && '如果没有自动打开，请从桌面启动 VACP。未安装请联系管理员。'}</p>
      </>}
      {android && <>
        <p id="access-app">{showLauncher ? '仅启动已安装的 App，请核对所选服务。' : '请从桌面打开 VACP App，核对所选服务。'}</p>
        <p>首次使用时，选择「导入配对配置」，通过可信渠道向管理员核对服务地址和证书指纹后再保存。</p>
      </>}
      {location.protocol === 'http:' && <section className="mw-access-guide">
        <h2>在浏览器中继续</h2>
        <p id="http-risk">密码、登录凭据和会话内容可能被截获或篡改。建议优先使用 HTTPS 或已配对的 App。</p>
        <button type="button" className="mw-access-action" aria-describedby="http-risk" onClick={onContinue}>仍使用 HTTP 继续</button>
      </section>}
    </div>
  </main>
}
