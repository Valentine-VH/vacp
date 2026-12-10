import type { AttachmentsProps } from '@ant-design/x'

type Items=NonNullable<AttachmentsProps['items']>

export function mergeAttachmentSelection(previous:Items, fileList:Items):Items {
  const existing=new Map(previous.map(file=>[file.uid,file]))
  const current=fileList.filter(file=>file.status!=='removed')
  const added=current.filter(file=>!existing.has(file.uid))
  const selected:Items=[]
  for (const row of current) {
    const file=existing.get(row.uid)
    if (!file) continue
    if (!file.originFileObj) {
      const match=added.findIndex(item=>item.originFileObj && item.name===file.name &&
        (file.size===undefined || item.size===file.size) && (!file.type || !item.type || item.type===file.type))
      if (match>=0) {
        selected.push(added.splice(match,1)[0])
        continue
      }
    }
    selected.push(file)
  }
  return [...selected,...added]
}
