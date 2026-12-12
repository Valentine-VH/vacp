import { createElement, useCallback, useEffect, useRef, useState } from 'react'
import { saveDraft, useWorkbench } from '../../mobile/transport'
import { Upload } from 'antd'
import type { AttachmentsProps } from '@ant-design/x'
import { isTextPreviewFile, LocalTextPreview } from './LocalTextPreview'
import { mergeAttachmentSelection } from './attachment-selection'

export type ChatFileLimits = {enabled:boolean;maxFiles:number;maxTotalKiB:number}
type Items = NonNullable<AttachmentsProps['items']>

function shrinkable(file: {type?:string}) {
  return ['image/jpeg','image/png'].includes(file.type ?? '')
}

async function fitPhoto(file:File, budget:number):Promise<File> {
  if (file.size<=budget) return file
  const photo=new Image()
  const url=URL.createObjectURL(file)
  try {
    photo.src=url
    await photo.decode()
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
      if (blob && blob.size<=budget) return new File([blob],file.name.replace(/\.[^.]*$/,'').slice(0,156)+'.jpg',{type:blob.type})
      if (side<=320) break
    }
    throw new Error('图片压缩后仍超过限额，请减少附件或裁剪图片。')
  } finally { URL.revokeObjectURL(url) }
}

async function prepareFiles(items:Items,maxBytes:number) {
  const originals=items.map(item=>{
    if (!item.originFileObj) throw new Error('请重新选择附件 '+item.name)
    return item.originFileObj
  })
  let remaining=maxBytes
  const prepared=new Map<File,File>()
  for (const file of originals.filter(file=>!shrinkable(file))) remaining-=file.size
  const photos=originals.filter(shrinkable).sort((a,b)=>a.size-b.size)
  for (const [index,file] of photos.entries()) {
    const result=await fitPhoto(file,Math.floor(remaining/(photos.length-index)))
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
  const [items,setItems]=useState<Items>(()=>drafts?.get(draftKey)?.files??[])
  useEffect(()=>setItems(drafts?.get(draftKey)?.files??[]),[draftKey,drafts])
  const clear=useCallback(()=>{setItems([]);saveDraft(drafts,draftKey,{files:undefined})},[draftKey,drafts])
  const maxFiles=limits?.maxFiles??0
  const maxBytes=(limits?.maxTotalKiB??0)*1024
  const preparation=useRef<{items:Items;budget:number;files:Promise<File[]>}|null>(null)
  const [cards,setCards]=useState<Record<string,{file:File;src?:string}>>({})
  const [prepareError,setPrepareError]=useState('')
  useEffect(()=>{
    let active=true
    const urls:string[]=[]
    setCards({})
    setPrepareError('')
    if (!items.length || !maxBytes) return
    const files=prepareFiles(items.filter(item=>item.originFileObj),maxBytes)
    preparation.current={items,budget:maxBytes,files}
    files.then(prepared=>{
      if (!active) return
      const originals=items.filter(item=>item.originFileObj)
      setCards(Object.fromEntries(prepared.map((file,index)=>{
        const src=/^image\/(jpeg|png|webp|gif|avif|bmp)$/i.test(file.type)?URL.createObjectURL(file):undefined
        if (src) urls.push(src)
        return [originals[index].uid,{file,src}]
      })))
    }).catch(error=>{if(active)setPrepareError(error instanceof Error?error.message:'无法准备附件')})
    return ()=>{active=false;preparation.current=null;urls.forEach(url=>URL.revokeObjectURL(url))}
  },[items,maxBytes])
  const hint='最多 '+maxFiles+' 个文件，合计 '+limits?.maxTotalKiB+' KiB'
  const exceeds=(files:Items)=>files.length>maxFiles ||
    files.reduce((total,file)=>total+(shrinkable(file)?1:file.size??0),0)>maxBytes
  useEffect(()=>{if(limits?.enabled===false)clear()},[limits?.enabled,clear])

  const props:AttachmentsProps|undefined=limits?.enabled ? {
    items:items.map(({originFileObj,...item})=>{
      const card=cards[item.uid]
      const description=card ? isTextPreviewFile(card.file.name) ? createElement(LocalTextPreview,{file:card.file})
        : Math.ceil(card.file.size/1024)+' KiB' : !originFileObj?'需重新选择':prepareError||'准备中…'
      return {...item,src:card?.src,name:card?.file.name??item.name,
        status:card?'done':!originFileObj || prepareError?'error':'uploading',
        cardType:card?.src?'image':'file',description}
    }),disabled,multiple:true,overflow:'wrap',
    placeholder:{title:'添加附件',description:hint+'。超限的 JPG、PNG 会自动压缩。'},
    beforeUpload(file) {
      if (!file.size || (file.size>maxBytes && !shrinkable(file)) || file.name.length>160) {
        onError('请选择非空且符合大小限制的文件。文件名最多 160 字符。')
        return Upload.LIST_IGNORE
      }
      return false
    },
    onChange({fileList}) {
      const selected=mergeAttachmentSelection(items,fileList)
      if (exceeds(selected)) {onError(hint+'。');return}
      onError('')
      setItems(selected)
      saveDraft(drafts,draftKey,{files:selected})
    },
  } : undefined
  async function encode() {
    if (!items.length) return undefined
    if (!limits?.enabled) throw new Error('附件中转已停用或当前设备不支持。')
    if (exceeds(items)) throw new Error('附件超过当前限制，请移除部分文件后再发送。')
    if(items.some(item=>!item.originFileObj)) throw new Error('请重新选择或移除上次的附件。')
    const batch=preparation.current
    if (!batch || batch.items!==items || batch.budget!==maxBytes) throw new Error('正在准备附件，请稍后重试。')
    return Promise.all((await batch.files).map(readFile))
  }
  return {props,encode,clear,hasFiles:items.length>0,hasImages:items.some(item=>item.type?.startsWith('image/'))}
}
