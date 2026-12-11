type Lookup = { attempts:number; checked:boolean; pending?:Promise<boolean> }

// One group reads visible rows sequentially. Preserve in-flight reads when a filter or page changes.
export function refreshVisibleStatuses(rows:[string,number|string|null][],cache:Map<string,Lookup>,
  request:(path:string)=>Promise<boolean>) {
  let active=true
  let timer:ReturnType<typeof setTimeout>|undefined
  const keys=new Set(rows.map(row=>JSON.stringify(row)))
  for (const key of cache.keys()) if (!keys.has(key)) cache.delete(key)
  async function run() {
    let retry=false
    for (const [path,stamp] of rows) {
      if (!active) return
      const key=JSON.stringify([path,stamp])
      const entry=cache.get(key)??{attempts:0,checked:false}
      if (entry.checked) continue
      cache.set(key,entry)
      if (!entry.pending) {
        if (entry.attempts>=3) continue
        entry.attempts++
        entry.pending=request(path).catch(()=>false).then(checked=>{
          entry.checked=checked
          delete entry.pending
          return checked
        })
      }
      if (!await entry.pending && entry.attempts<3) retry=true
    }
    if (active && retry) timer=setTimeout(()=>void run(),4000)
  }
  void run()
  return ()=>{active=false;clearTimeout(timer)}
}
