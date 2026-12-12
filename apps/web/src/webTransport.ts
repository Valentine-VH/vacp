import type { Api, WorkbenchTransport } from '@vacp/mobile-workbench/transport'
import { backendFetch } from './backendConnection'

// Browser sessions use same-origin cookies and SSE. The APK injects its own native transport.
export const webApi: Api = async (path, method = 'GET', body) => {
  const response = await backendFetch('/api/v1/' + path, {
    method, headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined, cache: 'no-store',
  })
  if (!response.ok) {
    const detail = await response.json().catch(() => null)
    throw Object.assign(new Error([detail?.message ?? '请求失败 · ' + response.status].flat().join(' · ')), { status: response.status })
  }
  return response.status === 204 ? undefined : response.json()
}

export const webTransport: WorkbenchTransport = {
  platform: 'web',
  api: webApi, login: (email, password) => webApi('auth/login','POST',{email,password}),
  logout: () => webApi('auth/logout','POST'),
  subscribe(path, data, disconnected) {
    const source = new EventSource('/api/v1/' + path)
    source.onmessage = event => data(event.data)
    source.onerror = () => { source.close(); disconnected() }
    return () => source.close()
  },
}
