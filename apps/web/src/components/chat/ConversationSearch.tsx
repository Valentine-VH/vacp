import { useState } from 'react'
import { Input } from 'antd'
import { SearchOutlined } from '@ant-design/icons'

export function useConversationSearch<T>(items: readonly T[], title: (item: T) => string, limit: number) {
  const [query, setQuery] = useState('')
  const term = query.trim().toLocaleLowerCase()
  const matches = term ? items.filter(item => title(item).toLocaleLowerCase().includes(term)) : items.slice(0, limit)
  const filter = (items.length > 0 || query) && <div className="vacp-chat-search">
    <Input aria-label="搜索会话" placeholder="搜索会话" prefix={<SearchOutlined />} allowClear
      value={query} onChange={event => setQuery(event.target.value)} />
    {term && !matches.length && <p role="status">没有匹配的会话</p>}
  </div>
  return { matches, filter, searching: Boolean(term) }
}
