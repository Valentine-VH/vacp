// Each message gets its own key so deletes in two browser tabs cannot overwrite one another.
export function deletionPrefix(origin:string,user:string,workspace:string,room:string) {
  return 'vacp.dm.hidden.'+JSON.stringify([origin,user,workspace,room])+'.'
}

export function visibleMessages<T extends {id:string}>(storage:Storage,prefix:string,messages:T[]) {
  return messages.filter(item=>storage.getItem(prefix+item.id)!=='1')
}
