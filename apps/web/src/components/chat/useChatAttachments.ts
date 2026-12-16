import { createElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { chatRequestId, saveDraft, useWorkbench, type Api } from '../../mobile/transport'
import { uploadParts } from './upload-parts'
import { Upload } from 'antd'
import type { AttachmentsProps } from '@ant-design/x'
import { isTextPreviewFile, LocalTextPreview } from './LocalTextPreview'
import { exceedsAttachmentLimits, mergeAttachmentSelection, shrinkable } from './attachment-selection'

export type ChatFileLimits = {enabled:boolean;maxFiles:number;maxTotalKiB:number}
type Items = NonNullable<AttachmentsProps['items']>
const empty:Items=[]

async function fitPhoto(file:File, budget:number, signal:AbortSignal):Promise<File> {
  signal.throwIfAborted()
  if (file.size<=budget) return file
  const photo=new Image()
  const url=URL.createObjectURL(file)
  try {
    photo.src=url
    await photo.decode()
    signal.throwIfAborted()
    const canvas=document.createElement('canvas')
    const longest=Math.max(photo.naturalWidth,photo.naturalHeight)
    for (let side=Math.min(longest,2048); side>=1; side=Math.floor(side*0.72)) {
      canvas.width=Math.max(1,Math.round(photo.naturalWidth*side/longest))
      canvas.height=Math.max(1,Math.round(photo.naturalHeight*side/longest))
      const ctx=canvas.getContext('2d')
      if (!ctx) break
      ctx.fillStyle='white'
      ctx.fillRect(0,0,canvas.width,canvas.height)
      ctx.drawImage(photo,0,0,canvas.width,canvas.height)
      const blob=await new Promise<Blob|null>(resolve=>canvas.toBlob(resolve,'image/jpeg',0.85))
      signal.throwIfAborted()
      if (blob && blob.size<=budget) return new File([blob],file.name.replace(/\.[^.]*$/,'').slice(0,156)+'.jpg',{type:blob.type})
      if (side<=320) break
    }
    throw new Error('图片压缩后仍超过限额，请减少附件或裁剪图片。')
  } finally { URL.revokeObjectURL(url) }
}

async function prepareFiles(items:Items,maxBytes:number,signal:AbortSignal) {
  const originals=items.map(item=>{
    if (!item.originFileObj) throw new Error('请重新选择附件 '+item.name)
    return item.originFileObj
  })
  let remaining=maxBytes
  const prepared=new Map<File,File>()
  for (const file of originals.filter(file=>!shrinkable(file))) remaining-=file.size
  const photos=originals.filter(shrinkable).sort((a,b)=>a.size-b.size)
  for (const [index,file] of photos.entries()) {
    const result=await fitPhoto(file,Math.floor(remaining/(photos.length-index)),signal)
    prepared.set(file,result)
    remaining-=result.size
  }
  return originals.map(file=>prepared.get(file)??file)
}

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
  const [items,setItems]=useState<Items>(()=>drafts?.get(draftKey)?.files??empty)
  const latest=useRef(items)
  const mixedBatch=useRef<WeakSet<File>|null>(null)
  useLayoutEffect(()=>{
    latest.current=drafts?.get(draftKey)?.files??empty
    mixedBatch.current=null
    setItems(latest.current)
  },[draftKey,drafts])
  const clear=useCallback(()=>{
    latest.current=empty
    mixedBatch.current=null
    setItems(latest.current)
    saveDraft(drafts,draftKey,{files:undefined})
  },[draftKey,drafts])
  const maxFiles=limits?.maxFiles??0
  const maxBytes=(limits?.maxTotalKiB??0)*1024
  const overLimit=exceedsAttachmentLimits(items,maxFiles,maxBytes)
  const preparation=useRef<{items:Items;budget:number;files:Promise<File[]>}|null>(null)
  const [prepared,setPrepared]=useState<{items:Items;budget:number;cards?:Map<string,{file:File;src?:string}>;error?:string}>()
  useEffect(()=>{
    setPrepared(undefined)
    if (!items.length || !maxBytes || overLimit) return
    const controller=new AbortController()
    const urls:string[]=[]
    const originals=items.filter(item=>item.originFileObj)
    const files=prepareFiles(originals,maxBytes,controller.signal)
    preparation.current={items,budget:maxBytes,files}
    files.then(batch=>{
      if (controller.signal.aborted) return
      const cards=new Map(batch.map((file,index)=>{
        const src=/^image\/(jpeg|png|webp|gif|avif|bmp)$/i.test(file.type)?URL.createObjectURL(file):undefined
        if (src) urls.push(src)
        return [originals[index].uid,{file,src}] as const
      }))
      setPrepared({items,budget:maxBytes,cards})
    }).catch(error=>{
      if(!controller.signal.aborted)setPrepared({items,budget:maxBytes,error:error instanceof Error?error.message:'无法准备附件'})
    })
    return ()=>{controller.abort();preparation.current=null;urls.forEach(url=>URL.revokeObjectURL(url))}
  },[items,maxBytes,overLimit])
  const hint='最多 '+maxFiles+' 个文件，合计 '+limits?.maxTotalKiB+' KiB'
  useEffect(()=>{if(limits?.enabled===false)clear()},[limits?.enabled,clear])

  // Ant X rebuilds its FileCard list whenever this array changes. Keep it
  // stable while typing and only show previews from the current budget/batch.
  const cards=useMemo<Items>(()=>{
    const result=prepared?.items===items && prepared.budget===maxBytes && !overLimit?prepared:undefined
    const prepareError=overLimit?'超过附件限额，请移除部分文件':result?.error
    return items.map(({originFileObj,...item})=>{
      const card=result?.cards?.get(item.uid)
      const description=card ? isTextPreviewFile(card.file.name) ? createElement(LocalTextPreview,{file:card.file})
        : Math.ceil(card.file.size/1024)+' KiB' : !originFileObj?'需重新选择':prepareError||'准备中…'
      return {...item,src:card?.src,name:card?.file.name??item.name,
        status:card?'done':!originFileObj || prepareError?'error':'uploading',
        cardType:card?.src?'image':'file',description}
    })
  },[items,maxBytes,overLimit,prepared])
  const props:AttachmentsProps|undefined=limits?.enabled ? {
    items:cards,disabled,multiple:true,overflow:'wrap',
    placeholder:{title:'添加附件',description:hint+'。超限的 JPG、PNG 会自动压缩。'},
    beforeUpload(file,batch) {
      if (!file.size || (file.size>maxBytes && !shrinkable(file)) || file.name.length>160) {
        // LIST_IGNORE omits the rejected row from onChange. The valid rows
        // in the same picker result must not clear this warning.
        if(!mixedBatch.current?.has(file))mixedBatch.current=new WeakSet(batch)
        onError('已跳过无效附件。请选择非空且符合大小限制的文件，文件名最多 160 字符。')
        return Upload.LIST_IGNORE
      }
      return false
    },
    onChange({file,fileList}) {
      if(disabled)return
      const selected=mergeAttachmentSelection(latest.current,fileList,file)
      if(selected===latest.current)return
      const exceeds=exceedsAttachmentLimits(selected,maxFiles,maxBytes)
      // A restored draft may exceed newly lowered limits. Removing one file
      // must still work when the remaining files also exceed the new limit.
      if(exceeds && file.status!=='removed') {onError(hint+'。');return}
      if(exceeds)onError(hint+'，请继续移除附件。')
      else if(!fileList.some(row=>row.originFileObj && mixedBatch.current?.has(row.originFileObj)))onError('')
      latest.current=selected
      setItems(selected)
      saveDraft(drafts,draftKey,{files:selected})
    },
  } : undefined
  const [upload,setUpload]=useState<{key:string;percent:number}>()
  async function encode(api:Api,path:string) {
    if (!items.length) return undefined
    if (!limits?.enabled) throw new Error('附件中转已停用或当前设备不支持。')
    if (overLimit) throw new Error('附件超过当前限制，请移除部分文件后再发送。')
    if(items.some(item=>!item.originFileObj)) throw new Error('请重新选择或移除上次的附件。')
    const batch=preparation.current
    if (!batch || batch.items!==items || batch.budget!==maxBytes) throw new Error('正在准备附件，请稍后重试。')
    const files=await batch.files
    if(files.reduce((sum,file)=>sum+file.size,0)<=256*1024) return Promise.all(files.map(readFile))
    const progress=(percent:number)=>setUpload({key:draftKey,percent})
    progress(0)
    try {
      return await uploadParts(files,api,path+'/uploads',chatRequestId,
        async blob=>(await readFile(new File([blob],'附件'))).data,progress)
    } finally {setUpload(undefined)}
  }
  const progress=upload?.key===draftKey ? (upload.percent===100?'正在提交附件…':'附件上传中 '+upload.percent+'%') : undefined
  return {props,encode,clear,progress,hasFiles:items.length>0,hasImages:items.some(item=>item.type?.startsWith('image/'))}
}
