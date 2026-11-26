import { Flex, Tooltip, Typography } from 'antd'
import { DashboardOutlined, DatabaseOutlined, PieChartOutlined } from '@ant-design/icons'

export type SessionStats = {
  turns?:number;steps?:number;totalTokens?:number;tokensPerSecond?:number;cachePercent?:number;contextPercent?:number
}
const number = new Intl.NumberFormat('zh-CN', {maximumFractionDigits:1})
const compact = new Intl.NumberFormat('en', {notation:'compact',maximumFractionDigits:1})
const percent = (value:number) => number.format(value)+'%'

export function DshSessionTelemetry({stats,online}:{stats:SessionStats;online:boolean}) {
  const activity=[stats.turns!==undefined && stats.turns+' 轮',stats.steps!==undefined && stats.steps+' 步'].filter(Boolean).join(' ')
  return <Flex className="dsh-session-telemetry" align="center" gap="4px 14px" wrap aria-label="会话统计">
      {(activity || stats.tokensPerSecond!==undefined) && <span><DashboardOutlined aria-hidden />
        {activity}{activity && stats.tokensPerSecond!==undefined?' · ':''}
        {stats.tokensPerSecond!==undefined && number.format(stats.tokensPerSecond)+' tok/s'}
      </span>}
      {stats.totalTokens!==undefined && <Tooltip title={'累计用量 '+number.format(stats.totalTokens)+' Token'}>
        <span><DatabaseOutlined aria-hidden />{compact.format(stats.totalTokens)} tok
          {stats.cachePercent!==undefined && ' · 缓存命中 '+percent(stats.cachePercent)}</span>
      </Tooltip>}
      {stats.contextPercent!==undefined && <Tooltip title="当前上下文预计占用">
        <span aria-label={'上下文占用 '+percent(stats.contextPercent)}><PieChartOutlined aria-hidden />{percent(stats.contextPercent)}</span>
      </Tooltip>}
      {!online && <Typography.Text type="secondary">上次同步</Typography.Text>}
  </Flex>
}
