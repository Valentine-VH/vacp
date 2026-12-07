// 会话历史本地缓存：打开会话时先渲染缓存，再由 SSE 快照刷新尾部，
// 避免每次进入会话都等待网络。按用户隔离，限制会话数与消息数，
// localStorage 写入失败（隐私模式/配额满）时静默降级为无缓存。

type SequencedMessage = { seq: number }
type CacheEntry = { savedAt: number; messages: unknown[]; hasMore: boolean; before?: number; cursorVersion?: 1 }
type UserCache = Record<string, CacheEntry>

const prefix = 'vacp:chat-history:'
const maxChannels = 12
const maxMessages = 300

function readUserCache(userId: string): UserCache {
  try {
    const raw = localStorage.getItem(prefix + userId)
    const parsed = raw ? JSON.parse(raw) : undefined
    return parsed && typeof parsed === 'object' ? parsed as UserCache : {}
  } catch {
    return {}
  }
}

export function readHistoryCache(userId: string, channel: string): CacheEntry | undefined {
  const entry = readUserCache(userId)[channel]
  if (!entry || !Array.isArray(entry.messages)) return undefined
  if (entry.cursorVersion !== 1 && entry.messages.length >= maxMessages) {
    // Older capped entries retained a cursor pointing into discarded history.
    const messages = entry.messages.filter((message): message is SequencedMessage =>
      typeof message === 'object' && message !== null && 'seq' in message &&
      typeof message.seq === 'number' && Number.isSafeInteger(message.seq) && message.seq >= 0)
    messages.sort((left, right) => left.seq - right.seq)
    const retained = messages.slice(-maxMessages)
    return { ...entry, messages: retained, hasMore: true, before: retained[0]?.seq, cursorVersion: 1 }
  }
  return entry
}

export function writeHistoryCache(userId: string, channel: string, messages: readonly SequencedMessage[], hasMore: boolean, before?: number) {
  try {
    const cache = readUserCache(userId)
    const trimmed = messages.length > maxMessages
    const retained = trimmed ? [...messages].sort((left, right) => left.seq - right.seq).slice(-maxMessages) : messages
    cache[channel] = { savedAt: Date.now(), messages: [...retained], hasMore: trimmed || hasMore,
      before: trimmed ? retained[0]?.seq : before, cursorVersion: 1 }
    const channels = Object.keys(cache)
    if (channels.length > maxChannels) {
      for (const key of channels.sort((a, b) => cache[a].savedAt - cache[b].savedAt).slice(0, channels.length - maxChannels)) {
        delete cache[key]
      }
    }
    localStorage.setItem(prefix + userId, JSON.stringify(cache))
  } catch {
    // Quota or serialization failure only costs the cache, never the chat.
  }
}

export function dropHistoryCache(userId: string, channel: string) {
  try {
    const cache = readUserCache(userId)
    if (cache[channel] === undefined) return
    delete cache[channel]
    localStorage.setItem(prefix + userId, JSON.stringify(cache))
  } catch { /* nothing to drop */ }
}
