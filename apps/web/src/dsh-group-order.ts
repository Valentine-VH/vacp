// Catalogue order breaks ties, including groups with no accepted prompts on record.
export function orderedDshGroups<T extends {id:string}>(groups:readonly T[],sessions:readonly {group?:string;lastSentAt?:number}[]) {
  const latest=new Map<string,number>()
  for (const {group,lastSentAt} of sessions) {
    if (group && lastSentAt!==undefined && lastSentAt>(latest.get(group)??0)) latest.set(group,lastSentAt)
  }
  return [...groups].sort((left,right)=>(latest.get(right.id)??0)-(latest.get(left.id)??0))
}
