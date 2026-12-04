import { DownOutlined, LoadingOutlined, ToolOutlined } from '@ant-design/icons'
import { ThoughtChain } from '@ant-design/x'
import { MessageMarkdown } from './components/chat/MessageMarkdown'
import { elapsed } from './DshTrajectory'
import type { dshProgress } from './dsh-chat-rounds'

type Item=ReturnType<typeof dshProgress>[number]
type Tool=Extract<Item,{kind:'tool'}>

export function DshTurnProgress({items,thinking,waiting}:{items:Item[];thinking:boolean;waiting:boolean}) {
  const blocks:(Item | Tool[])[]=[]
  for (const item of items) {
    const last=blocks.at(-1)
    if (item.kind==='tool' && Array.isArray(last)) last.push(item)
    else blocks.push(item.kind==='tool'?[item]:item)
  }
  function show(block:Item|Tool[]) {
    if (!Array.isArray(block)) {
      if (block.kind==='note') return <div key={block.seq} className="dsh-progress-note">
        <MessageMarkdown text={block.text} live={false} collectLinks={false}/>
      </div>
      if (block.kind==='compaction') return <span key={block.seq} className="dsh-progress-meta">
        {block.failed?'上下文整理失败':'已整理上下文'}{block.duration!==undefined && ' · '+elapsed(block.duration)}
      </span>
      return null
    }
    const failed=block.filter(tool=>tool.status==='error').length
    const pending=block.some(tool=>tool.status==='loading')
    return <details key={block[0].seq} className="dsh-progress-tools">
      <summary>
        {pending?<LoadingOutlined/>:<ToolOutlined/>}
        <span>{pending?'正在使用工具':'工具调用'} · {block.length} 次{failed>0 && ' · '+failed+' 次失败'}</span>
        <DownOutlined className="dsh-progress-chevron"/>
      </summary>
      <ThoughtChain items={block.map(tool=>({
        key:String(tool.seq),title:tool.name,status:tool.status,
        description:tool.duration===undefined?undefined:elapsed(tool.duration),
      }))}/>
    </details>
  }
  return <div className="dsh-turn-progress">
    {blocks.length>6 && <details className="dsh-progress-tools">
      <summary><span>较早的过程 · {blocks.length-6} 项</span><DownOutlined className="dsh-progress-chevron"/></summary>
      {blocks.slice(0,-6).map(show)}
    </details>}
    {blocks.slice(-6).map(show)}
    {thinking && !waiting && <span className="dsh-progress-meta" role="status"><LoadingOutlined/> 模型正在思考</span>}
    {waiting && <span className="dsh-progress-meta" role="status">等待确认</span>}
  </div>
}
