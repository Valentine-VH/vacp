export type VahFile = { filename:string; version:string; build:number; sha256:string; bytes:number }
export type VahPackage = VahFile & { pluginSha256:string }
export type VahPlugin = VahFile & { presetOrigin:string }
export type VahFiles = {release:VahPackage|null;plugin:VahPlugin|null}

export function vahLinks(workspaceId:string, files:VahFiles) {
  const base='/api/v1/workspaces/'+encodeURIComponent(workspaceId)+'/agent-plugins/'
  const {release,plugin}=files
  const valid=(file:VahFile)=>/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(file.version) && Number.isSafeInteger(file.build) && file.build>0 &&
    Number.isSafeInteger(file.bytes) && file.bytes>0 && /^[a-f0-9]{64}$/.test(file.sha256)
  const addOn=plugin && valid(plugin) && plugin.filename==='vacp-plugin-va-harness-'+plugin.version+'.tgz'
    ? base+'va-harness/versions/'+plugin.version+'/download' : undefined
  const desktop=release && valid(release) && addOn && release.pluginSha256===plugin?.sha256 &&
    release.filename===`vah-desktop-${release.version}-b${release.build}-win32-x64.zip`
    ? base+'apps/va-harness/'+release.filename : undefined
  return {desktop,addOn}
}

export function vahInstallSteps(origin:string, sha256:string) {
  return [
    '下载 .tgz，核对插件包 SHA-256（'+sha256+'），解压到空目录。确认 package 目录中有 vah-plugin.json。',
    '在 Vector Agent Harness 工程运行 pnpm vah plugin install "<解压目录>/package"，然后用 pnpm vah tui 启动。',
    '输入 /login。按 Enter 使用下载默认源 '+origin+'，或输入其他 VACP 服务根地址。其他内网 HTTP 源会提示粘贴目标实例的证书指纹，也可在地址后加 --fingerprint 和指纹。',
    '由账号本人完成网页授权或密码登录。使用 /models vacp 选择空间和模型，切换服务源前先执行 /logout。',
  ]
}
