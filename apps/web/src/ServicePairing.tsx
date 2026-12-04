import { Space, Typography } from 'antd'

export type PairingConfig = { v:number; name:string; origin:string; fingerprint?:string }

export function ServicePairing({config, validTo}: {config:PairingConfig; validTo?:string}) {
  return <Space orientation="vertical" size={4} style={{maxWidth:'100%'}}>
    <Space wrap>
      <Typography.Text strong>服务配对</Typography.Text>
      {validTo && <Typography.Text type="secondary">证书有效至 {new Date(validTo).toLocaleDateString()}</Typography.Text>}
      <Typography.Text copyable={{text:JSON.stringify(config),tooltips:['复制配对配置','已复制']}}>配对配置</Typography.Text>
    </Space>
    {config.fingerprint && <Typography.Text copyable={{text:config.fingerprint,tooltips:['复制证书指纹','已复制']}}
      style={{overflowWrap:'anywhere'}}>证书 SHA-256 <code>{config.fingerprint}</code></Typography.Text>}
  </Space>
}
