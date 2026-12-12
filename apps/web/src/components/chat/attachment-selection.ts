import type { AttachmentsProps } from '@ant-design/x'

type Items=NonNullable<AttachmentsProps['items']>
type Change=Pick<Items[number],'uid'|'status'>

export function shrinkable(file:{type?:string}) {
  return file.type==='image/jpeg' || file.type==='image/png'
}

export function exceedsAttachmentLimits(files:Items,maxFiles:number,maxBytes:number) {
  return files.length>maxFiles || files.reduce((total,file)=>total+(shrinkable(file)?1:file.size??0),0)>maxBytes
}

export function mergeAttachmentSelection(previous:Items, fileList:Items, change?:Change):Items {
  // Ant Upload emits one callback per picked file with the same batch snapshot.
  // Only fresh File objects are additions. An old card must never resurrect a
  // replaced draft placeholder or reorder an already accepted batch.
  if(change?.status==='removed'){
    const kept=previous.filter(item=>item.uid!==change.uid)
    return kept.length===previous.length?previous:kept
  }
  const current=fileList.filter(file=>file.status!=='removed')
  const keep=change?previous:previous.filter(item=>current.some(row=>row.uid===item.uid))
  const seen=new Set(previous.map(file=>file.uid))
  const added:Items=[]
  for(const file of current){
    if(!file.originFileObj || seen.has(file.uid))continue
    seen.add(file.uid)
    added.push(file)
  }
  if(!added.length)return keep.length===previous.length?previous:keep
  const selected=keep.map(file=>{
    if(file.originFileObj)return file
    const match=added.findIndex(item=>item.name===file.name &&
      (file.size===undefined || item.size===file.size) && (!file.type || !item.type || item.type===file.type))
    return match<0?file:added.splice(match,1)[0]
  })
  return selected.concat(added)
}
