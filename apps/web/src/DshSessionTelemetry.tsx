import { ServerLinkContext } from './mobile/transport'
import { useNativeBack } from '@vacp/mobile-ui'
import { useContext, useState } from 'react'
import { Drawer, Flex, Tooltip, Typography } from 'antd'
import { DashboardOutlined, DatabaseOutlined, PieChartOutlined, LinkOutlined, ClockCircleOutlined, UpOutlined } from '@ant-design/icons'

export type SessionStats = {
  turns?:number;steps?:number;totalTokens?:number;tokensPerSecond?:number;cachePercent?:number;contextPercent?:number
}
const number = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:1})
const shortNumber = new Intl.NumberFormat('en', {notation:'compact',maximumFractionDigits:1})
const percent = (value:number) => number.format(value)+'%'

export function DshSessionTelemetry({stats,online,compact=false,iconOnly=false}:{stats:SessionStats;online:boolean;compact?:boolean;iconOnly?:boolean}) {
  const [open,setOpen] = useState(false)
  const link=useContext(ServerLinkContext)
  useNativeBack('overlay',open,()=>setOpen(false))
  const activity=[stats.turns!==undefined && stats.turns+' 轮',stats.steps!==undefined && stats.steps+' 步'].filter(Boolean).join(' ')
  if (compact) {
    const details = [
      ['对话轮数',stats.turns === undefined ? undefined : number.format(stats.turns)],
      ['执行步数',stats.steps === undefined ? undefined : number.format(stats.steps)],
      ['生成速度',stats.tokensPerSecond === undefined ? undefined : number.format(stats.tokensPerSecond)+' tok/s'],
      ['累计用量',stats.totalTokens === undefined ? undefined : number.format(stats.totalTokens)+' tok'],
      ['缓存命中',stats.cachePercent === undefined ? undefined : percent(stats.cachePercent)],
      ['上下文占用',stats.contextPercent === undefined ? undefined : percent(stats.contextPercent)],
    ]
    if (!link && (iconOnly || !details.some(([,value])=>value !== undefined))) return null
    return <>
      <button type="button" className={iconOnly?'dsh-telemetry-icon':'dsh-telemetry-summary'} aria-label={link?'查看会话统计与服务器连接':'查看会话统计'} aria-haspopup="dialog"
        aria-expanded={open} onClick={()=>setOpen(true)}>
        {!iconOnly && <DashboardOutlined/>}
        {!iconOnly && <span className="dsh-telemetry-values">
          {(activity || !link) && <span>{activity || '会话统计'}</span>}
          {stats.totalTokens !== undefined && <span>{shortNumber.format(stats.totalTokens)} tok</span>}
          {stats.contextPercent !== undefined && <span><span className="dsh-context-label">上下文 </span>{percent(stats.contextPercent)}</span>}
        </span>}
        {link ? (link.state==='已连接' ? <LinkOutlined aria-label="服务器已连接" title="服务器已连接"/> : <ClockCircleOutlined aria-label={'服务器'+link.state}/>) : <UpOutlined/>}
      </button>
      <Drawer placement="bottom" size="auto" title={link?'会话统计与服务器连接':'会话统计'} open={open} onClose={()=>setOpen(false)}>
        {link && <dl className="dsh-stat-details">
          <div><dt>服务器</dt><dd>{link.name} · {link.state}</dd></div>
          <div><dt>地址</dt><dd style={{overflowWrap:'anywhere'}}>{link.origin}</dd></div>
          <div><dt>通信方式</dt><dd>{link.security}</dd></div>
          <div><dt>最近验证</dt><dd>{link.verifiedAt ? new Date(link.verifiedAt).toLocaleTimeString() : '等待首次心跳'}</dd></div>
        </dl>}
        {!online && <Typography.Text type="secondary">上次同步的数据</Typography.Text>}
        <dl className="dsh-stat-details">{details.map(([label,value])=>value !== undefined &&
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      </Drawer>
    </>
  }
  return <Flex className="dsh-session-telemetry" align="center" gap="4px 14px" wrap aria-label="会话统计">
      {(activity || stats.tokensPerSecond!==undefined) && <span><DashboardOutlined aria-hidden />
        {activity}{activity && stats.tokensPerSecond!==undefined?' · ':''}
        {stats.tokensPerSecond!==undefined && number.format(stats.tokensPerSecond)+' tok/s'}
      </span>}
      {stats.totalTokens!==undefined && <Tooltip title={'累计用量 '+number.format(stats.totalTokens)+' Token'}>
        <span><DatabaseOutlined aria-hidden />{shortNumber.format(stats.totalTokens)} tok
          {stats.cachePercent!==undefined && ' · 缓存命中 '+percent(stats.cachePercent)}</span>
      </Tooltip>}
      {stats.contextPercent!==undefined && <Tooltip title="当前上下文预计占用">
        <span aria-label={'上下文占用 '+percent(stats.contextPercent)}><PieChartOutlined aria-hidden />{percent(stats.contextPercent)}</span>
      </Tooltip>}
      {!online && <Typography.Text type="secondary">上次同步</Typography.Text>}
  </Flex>
}
