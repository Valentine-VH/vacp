import { useEffect, useState } from 'react'
import { Alert, Button, Card, Flex, Space, Spin, Tag, Typography } from 'antd'
import { AndroidOutlined, DownloadOutlined } from '@ant-design/icons'

type AndroidRelease = { filename:string; version:string; variant:'debug'|'release'; bytes:number; sha256:string; versionCode?:number; notes?:string }

export function AndroidAppDownload({workspaceId,api}:{
  workspaceId:string; api:<T>(path:string)=>Promise<T>
}) {
  const base = 'workspaces/'+encodeURIComponent(workspaceId)+'/agent-plugins/apps/android'
  const [release,setRelease] = useState<AndroidRelease|null>()
  const [pairing,setPairing] = useState<string>()
  const [error,setError] = useState('')
  const [revision,setRevision] = useState(0)

  useEffect(()=>{
    let active = true
    setRelease(undefined)
    setPairing(undefined)
    setError('')
    api<{release:AndroidRelease|null;pairing?:object|null}>(base).then(result=>{
      if (active) {setRelease(result.release);setPairing(result.pairing ? JSON.stringify(result.pairing) : undefined)}
    }).catch(cause=>{
      if (active) setError(cause instanceof Error ? cause.message : '无法读取 Android 安装包')
    })
    return ()=>{active=false}
  },[api,base,revision])

  const refresh = <Button size="small" onClick={()=>setRevision(n=>n+1)}>刷新</Button>
  return <Card title={<Space><AndroidOutlined/>VACP Android</Space>}>
    {error ? <Alert type="error" title={error} showIcon action={refresh}/> :
      release === undefined ? <Spin aria-label="正在读取安装包"/> :
      release === null ? <Alert type="info" title="Android 安装包尚未发布" showIcon action={refresh}/> :
      <Flex wrap align="center" justify="space-between" gap={16}>
        <Space orientation="vertical" size={4}>
          <Space wrap><Typography.Text strong>v{release.version}</Typography.Text>
            {release.versionCode && <Typography.Text type="secondary">构建 {release.versionCode}</Typography.Text>}
            <Tag>{release.variant==='debug' ? '开发版' : '发布版'}</Tag></Space>
          {release.notes && <Typography.Text style={{whiteSpace:'pre-wrap'}}>{release.notes}</Typography.Text>}
          <Space wrap size="middle">
            <Typography.Text type="secondary">Android 10 及以上 · {(release.bytes/1024/1024).toFixed(1)} MiB</Typography.Text>
            <Typography.Text type="secondary" copyable={{text:release.sha256,tooltips:['复制 SHA-256','已复制']}}>SHA-256</Typography.Text>
          </Space>
        </Space>
        <Button type="primary" size="large" icon={<DownloadOutlined/>} download={release.filename}
          href={'/api/v1/'+base+'/'+encodeURIComponent(release.filename)}>下载 APK</Button>
      </Flex>}
    {pairing && <Typography.Paragraph style={{marginTop:16}} copyable={{text:pairing,tooltips:['复制配对配置','已复制']}}>
      Android 配对配置
    </Typography.Paragraph>}
  </Card>
}
