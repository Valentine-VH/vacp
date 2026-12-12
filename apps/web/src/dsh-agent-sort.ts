export const agentSortOptions = [
  { key:'default', label:'默认顺序' },
  { key:'name-asc', label:'名称升序' },
  { key:'name-desc', label:'名称降序' },
  { key:'joined-asc', label:'加入日期 · 最早优先' },
  { key:'joined-desc', label:'加入日期 · 最新优先' },
] as const

type AgentSort = typeof agentSortOptions[number]['key']

export function readAgentSort(value?:string):AgentSort {
  return agentSortOptions.find(option=>option.key===value)?.key ?? 'default'
}

const names = new Intl.Collator('zh-CN', {numeric:true,sensitivity:'base'})

export function orderAgents<T extends {option:{name?:string;label:string};joinedAt?:string|null}>(rows:T[],sort:AgentSort):T[] {
  if (sort==='default') return rows
  const sign=sort.endsWith('-asc')?1:-1
  if (sort.startsWith('name-')) return [...rows].sort((a,b)=>sign*names.compare(a.option.name??a.option.label,b.option.name??b.option.label))
  return rows.map(row=>({row,stamp:Date.parse(row.joinedAt??'')})).sort((a,b)=>{
    if (!Number.isFinite(a.stamp)) return Number.isFinite(b.stamp)?1:0
    if (!Number.isFinite(b.stamp)) return -1
    return sign*(a.stamp-b.stamp)
  }).map(({row})=>row)
}
