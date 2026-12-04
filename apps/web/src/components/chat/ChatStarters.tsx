import { Prompts, Welcome } from '@ant-design/x'
import { AimOutlined, CommentOutlined, OrderedListOutlined } from '@ant-design/icons'

const starters = [
  { key: 'goal', label: '梳理目标', icon: <AimOutlined />, draft: '我想完成以下目标，请帮我梳理关键问题：' },
  { key: 'plan', label: '拆分任务', icon: <OrderedListOutlined />, draft: '请把下面的任务拆成可执行的步骤：' },
]

export function ChatStarters({ title, onChoose }: { title: string; onChoose?: (draft: string) => void }) {
  return <div className="vacp-chat-starters">
    <Welcome variant="borderless" icon={<CommentOutlined />} title={title} />
    {onChoose && <Prompts wrap items={starters} onItemClick={({data})=>{
      const starter=starters.find(item=>item.key===data.key)
      if (starter) onChoose(starter.draft)
    }} />}
  </div>
}
