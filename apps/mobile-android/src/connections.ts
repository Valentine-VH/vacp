export type Connection = { name: string; origin: string; fingerprint: string }

export function validateConnection(input: unknown): Connection {
  const value = input as Partial<Connection> | null
  if (typeof value?.name !== 'string' || typeof value.origin !== 'string' || (value.fingerprint !== undefined && typeof value.fingerprint !== 'string')) {
    throw new Error('配对配置缺少名称、服务地址或证书指纹。')
  }
  const name = value.name.trim()
  if (!name || name.length > 48) throw new Error('服务名称需为 1–48 个字符。')
  const address = value.origin.trim()
  let url: URL | undefined
  try { url = new URL(address) } catch {}
  if (address.length > 512 || /[\s?#\\]/.test(address) || !url || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || !url.hostname || url.pathname !== '/') {
    throw new Error('填写 HTTP 或 HTTPS 服务地址，只包含主机和端口。')
  }
  const fingerprint = (value.fingerprint ?? '').replace(/[:\s]/g, '').toLowerCase()
  if ((url.protocol === 'http:' || fingerprint) && !/^[a-f0-9]{64}$/.test(fingerprint)) {
    throw new Error('填写管理员提供的 64 位十六进制 SHA‑256 指纹。')
  }
  return { name, origin: url.origin, fingerprint }
}

export function parsePairing(text: string): Connection {
  if (text.length > 2048) throw new Error('配对配置过长。')
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('配对配置不是有效的 JSON。')
  }
  if (value?.v !== 1 && value?.v !== 2) throw new Error('配对配置版本不受支持。')
  return validateConnection(value)
}

const storageKey = 'vacp.mobile.connections.v1'

export function loadConnections(): { services: Connection[]; selected: string } {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? 'null')
    const services: Connection[] = Array.isArray(value?.services)
      ? value.services.flatMap((service: unknown) => {
        try { return [validateConnection(service)] } catch { return [] }
      })
      : []
    const selected = services.some(service => service.origin === value.selected) ? value.selected : services[0]?.origin ?? ''
    return { services, selected }
  } catch {
    return { services: [], selected: '' }
  }
}

export function storeConnections(state: ReturnType<typeof loadConnections>) {
  localStorage.setItem(storageKey, JSON.stringify(state))
}
