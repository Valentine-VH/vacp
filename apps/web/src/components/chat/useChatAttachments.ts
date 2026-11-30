import { useCallback, useEffect, useState } from 'react'
import { saveDraft, useWorkbench } from '../../mobile/transport'
import { Upload } from 'antd'
import type { AttachmentsProps } from '@ant-design/x'

export type ChatFileLimits = {enabled:boolean;maxFiles:number;maxTotalKiB:number}
type Items = NonNullable<AttachmentsProps['items']>

function readFile(file:File) {
  return new Promise<{name:string;data:string}>((resolve,reject)=>{
    const reader=new FileReader()
    reader.onerror=()=>reject(new Error('无法读取附件 '+file.name))
    reader.onload=()=>resolve({name:file.name,data:String(reader.result).split(',')[1]})
    reader.readAsDataURL(file)
  })
}

export function useChatAttachments(limits:ChatFileLimits|undefined,disabled:boolean,onError:(error:string)=>void, draftKey='') {
  const {drafts}=useWorkbench()
  const [items,setItems]=useState<Items>(()=>drafts?.get(draftKey)?.files??[])
  useEffect(()=>setItems(drafts?.get(draftKey)?.files??[]),[draftKey,drafts])
  const clear=useCallback(()=>{setItems([]);saveDraft(drafts,draftKey,{files:undefined})},[draftKey,drafts])
  const maxFiles=limits?.maxFiles??0
  const maxBytes=(limits?.maxTotalKiB??0)*1024
  const hint='最多 '+maxFiles+' 个文件，合计 '+limits?.maxTotalKiB+' KiB'
  const exceeds=(files:Items)=>files.length>maxFiles ||
    files.reduce((total,file)=>total+(file.size??0),0)>maxBytes
  useEffect(()=>{if(limits?.enabled===false)clear()},[limits?.enabled,clear])

  const props:AttachmentsProps|undefined=limits?.enabled ? {
    items,disabled,multiple:true,overflow:'wrap',
    placeholder:{title:'添加附件',description:hint+'，随消息一起发送。'},
    beforeUpload(file) {
      if (!file.size || file.size>maxBytes || file.name.length>160) {
        onError('请选择非空且符合大小限制的文件。文件名最多 160 字符。')
        return Upload.LIST_IGNORE
      }
      return false
    },
    onChange({fileList}) {
      const next=fileList.filter(file=>file.status!=='removed')
      if (exceeds(next)) {onError(hint+'。');return}
      onError('')
      const selected:Items=next.map(file=>({...file,status:'done'}))
      setItems(selected)
      saveDraft(drafts,draftKey,{files:selected})
    },
  } : undefined
  async function encode() {
    if (!items.length) return undefined
    if (!limits?.enabled) throw new Error('附件中转已停用或当前设备不支持。')
    if (exceeds(items)) throw new Error('附件超过当前限制，请移除部分文件后再发送。')
    return Promise.all(items.map(item=>{
      if (!item.originFileObj) throw new Error('请重新选择附件 '+item.name)
      return readFile(item.originFileObj)
    }))
  }
  return {props,encode,clear,hasFiles:items.length>0}
}
