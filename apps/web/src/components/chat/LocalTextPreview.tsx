import { useEffect, useState } from 'react'
import { Alert, Button, Modal, Spin } from 'antd'
import { useNativeBack } from '@vacp/mobile-ui'
import { useWorkbench } from '../../mobile/transport'
import { TextAttachmentBody } from './TextAttachmentBody'

export const isTextPreviewFile=(name:string)=>/\.(?:txt|md|json|csv|tsv|log|ya?ml)$/i.test(name)
const limit=64*1024

export function LocalTextPreview({file}:{file:File}) {
  const {compact}=useWorkbench()
  const [open,setOpen]=useState(false)
  const [text,setText]=useState<string>()
  const [error,setError]=useState('')
  useNativeBack('popup',compact && open,()=>setOpen(false))
  useEffect(()=>{
    if (!open) return
    let active=true
    setText(undefined)
    setError('')
    file.slice(0,limit).arrayBuffer().then(buffer=>{
      const bytes=new Uint8Array(buffer)
      if (bytes.includes(0)) throw new Error()
      const result=new TextDecoder('utf-8',{fatal:true}).decode(bytes,{stream:file.size>limit})
      if (active) setText(result)
    }).catch(()=>{if (active) setError('无法读取 UTF-8 文本预览。')})
    return ()=>{active=false}
  },[open,file])
  return <>
    <span>{Math.ceil(file.size/1024)} KiB</span>
    <Button type="link" size="small" aria-label={'预览 '+file.name} onClick={()=>setOpen(true)}>预览</Button>
    <Modal open={open} title={file.name} onCancel={()=>setOpen(false)} footer={null}>
      {error ? <Alert type="warning" title={error}/> : text===undefined ? <Spin aria-label="正在读取预览"/>
        : <><TextAttachmentBody name={file.name} text={text}/>{file.size>limit && <p>预览仅显示前 64 KiB。</p>}</>}
    </Modal>
  </>
}
