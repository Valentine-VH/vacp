export type ModelSelection = { provider:string; model:string; reasoningEffort?:string }
const gatewayProvider=/^vacp-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
type Choice = { id:string; name:string }
type Model = Choice & { supportsImage?:boolean; reasoning?:{ efforts:Choice[]; defaultEffort?:string } }
export type ModelCatalogue = {
  teamwork?:boolean
  current:ModelSelection|null
  fallback:ModelSelection|null
  groups:(Choice & { models:Model[] })[]
  permissions?:{ current:string; options:Choice[] }
  modelIssue?:'gateway-empty'|'gateway-unavailable'|'catalogue-unavailable'
}

export function modelGroups(groups:ModelCatalogue['groups'], search:string) {
  const terms=search.trim().toLowerCase().split(/\s+/).filter(Boolean)
  return groups.flatMap(group=>{
    const models=terms.length ? group.models.filter(model=>{
      const label=[group.name, group.id, model.name, model.id].join(' ').toLowerCase()
      return terms.every(term=>label.includes(term))
    }) : group.models
    return models.length ? [{...group,models}] : []
  })
}

export function describeModel(catalogue:ModelCatalogue|undefined, selection?:ModelSelection|null) {
  const current=(selection===undefined ? catalogue?.current : selection)??catalogue?.fallback
  const group=catalogue?.groups.find(item=>item.id===current?.provider)
  const model=group?.models.find(item=>item.id===current?.model)
  const name=model?.name??current?.model
  const reasoning=model?.reasoning
  const effort=current?.reasoningEffort
  const level=reasoning?.efforts.find(item=>item.id===effort)
  const effortName=level?.name??effort??(reasoning?'默认':undefined)
  // A selection pushed from another device can be newer than this directory.
  // Recheck it once before reporting a removed route or reasoning level.
  const saved=catalogue?.current
  const stale=!!catalogue && !!selection && (!model || (!!effort && !level)) &&
    (selection.provider!==saved?.provider || selection.model!==saved?.model || effort!==saved?.reasoningEffort)
  const missing=!stale && !!catalogue && !!current && gatewayProvider.test(current.provider) && !model &&
    (!catalogue.modelIssue || catalogue.modelIssue==='gateway-empty')
  const unsupportedEffort=!stale && !!model && !!effort && !level
  const warning=missing?'当前网关模型已不可用，请选择其他模型。'
    : unsupportedEffort?'当前模型已不支持所选思考等级，请重新选择。':''
  return {current, model, name, effortName, stale, missing, unsupportedEffort, warning,
    label:[group?.name,name,effortName].filter(Boolean).join(' · ')}
}
