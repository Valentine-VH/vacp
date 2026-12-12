import type { Api } from './mobile/transport'

export type Policy = { revision:number; enabled:boolean; domains:string[]; commonDomains:string[] }
export type Change = { enabled:boolean; domains?:never } | { domains:string[]; enabled?:never }
type SaveResult = { policy:Policy; conflict:boolean; draft?:string[] }
export const registrationPath = 'system/settings/registration-domains'

export async function savePolicy(api:Api, original:Policy, change:Change):Promise<SaveResult> {
  try {
    const policy = await api<Policy>(registrationPath, 'PUT', {...change, revision:original.revision})
    return { policy, conflict:false }
  } catch (cause) {
    if ((cause as {status?:number} | null)?.status !== 409) throw cause
  }
  const policy = await api<Policy>(registrationPath).catch(() => {
    throw new Error('其他窗口已修改白名单，本次未保存。暂时无法获取最新名单，请检查连接后重试。')
  })
  if (!change.domains) return { policy, conflict:true }

  // Reapply only this editor's additions and removals. The user reviews before a new PUT.
  const before = new Set(original.domains)
  const edited = new Set(change.domains)
  const merged = new Set(policy.domains)
  for (const domain of before) if (!edited.has(domain)) merged.delete(domain)
  for (const domain of edited) if (!before.has(domain)) merged.add(domain)
  return { policy, conflict:true, draft:[...merged] }
}
