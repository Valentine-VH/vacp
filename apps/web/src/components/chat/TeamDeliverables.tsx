import { createContext, lazy, Suspense, useContext, useEffect, useState, type ReactNode } from 'react'
import { Alert, Button, Modal, Spin } from 'antd'
import { FileCard } from '@ant-design/x'
import { useNativeBack } from '@vacp/mobile-ui'
import type { ComponentProps } from '@ant-design/x-markdown'
import { useWorkbench } from '../../mobile/transport'
import { InlineImage } from './InlineImage'
import { TextAttachmentBody } from './TextAttachmentBody'
import { isTextPreviewFile } from './LocalTextPreview'

export type TeamFile = {id:string;name:string;bytes:number;expired?:boolean;taskId?:string|null;image?:boolean;previewOnly?:boolean}
export type TeamDelivery = {files:TeamFile[];path:string}
const FileLinkContext=createContext<(name:string,label:string)=>void>(()=>{})
const DocumentPages=lazy(()=>import('./DocumentPages'))
const imageName=(name:string)=>/\.(?:png|jpe?g|gif|webp)$/i.test(name)

const isImage=(file:TeamFile)=>file.image ?? imageName(file.name)

export function TeamFileLink({children,href}:ComponentProps) {
  const open=useContext(FileLinkContext)
  const url=typeof href==='string'?href:''
  if (/^(?:https?:\/\/|mailto:|#)/i.test(url)) return <a href={url} target="_blank" rel="noopener noreferrer">{children}</a>
  let path=url.split(/[?#]/)[0]
  try {path=decodeURIComponent(path)} catch { /* A raw percent can be part of a filename. */ }
  // A sanitized Windows drive or file: URL may no longer have an href.
  return <button type="button" className="team-file-link" onClick={event=>open(path.split(/[\\/]/).pop()??'',event.currentTarget.textContent?.trim()??'')}>{children}</button>
}

export function TeamDeliverables({delivery,children}:{delivery:TeamDelivery;children:ReactNode}) {
  const {transport,compact}=useWorkbench()
  const [selected,setSelected]=useState<TeamFile>()
  const [notice,setNotice]=useState('')
  const [image,setImage]=useState('')
  const [documentBytes,setDocumentBytes]=useState<Uint8Array>()
  const [sizes,setSizes]=useState<Record<string,number>>({})
  const [text,setText]=useState<{text:string;truncated:boolean}>()
  const [retry,setRetry]=useState(0)
  const [error,setError]=useState('')
  const filePath=selected && delivery.path+'/'+selected.id
  const selectedBytes=selected && filePath ? sizes[filePath]??selected.bytes : 0
  useEffect(()=>{
    if(!selected || !filePath || selected.bytes || !selected.id.startsWith('files/') || sizes[filePath]!==undefined)return
    let active=true
    transport.api<{bytes:number}>(filePath+'/info').then(({bytes})=>{
      if(active && Number.isSafeInteger(bytes) && bytes>=0)setSizes(previous=>({...previous,[filePath]:bytes}))
    }).catch(()=>{})
    return ()=>{active=false}
  },[selected,filePath,transport,sizes])
  const textFile=selected && !selected.previewOnly && isTextPreviewFile(selected.name)
  const documentFile=selected && /\.(pdf|docx)$/i.test(selected.name)
  const preview=selected && (isImage(selected) || textFile || documentFile)
  const tooLarge=preview && !textFile && selectedBytes>256*1024
  const close=()=>{setSelected(undefined);setText(undefined);setDocumentBytes(undefined);setNotice('');setImage('');setError('')}
  useNativeBack('popup',compact && Boolean(selected || notice),close)
  function choose(file:TeamFile|undefined) {
    close()
    if (!file) setNotice('这条回复只保留了设备上的文件链接。请让原 Agent 在该会话中重新发布文件。')
    else if (file.expired) setNotice('文件缓存已过期，请让原 Agent 在该会话中重新发布文件。')
    else setSelected(file)
  }
  useEffect(()=>{
    if (!filePath || !preview || tooLarge) return
    let active=true
    transport.api<{type:string;data:string;text?:string;truncated?:boolean}>(filePath+'/preview').then(result=>{
      if (!active) return
      if (documentFile && ['application/pdf','application/vnd.openxmlformats-officedocument.wordprocessingml.document'].includes(result.type)){
        setDocumentBytes(Uint8Array.from(atob(result.data),c=>c.charCodeAt(0)));return
      }
      if (result.type==='text/plain' && typeof result.text==='string') {setText({text:result.text,truncated:result.truncated===true});return}
      if (!/^image\/(png|jpeg|gif|webp)$/.test(result.type)) throw new Error('无法预览此文件')
      setImage('data:'+result.type+';base64,'+result.data)
    }).catch(cause=>{if(active)setError(cause instanceof Error?cause.message:'预览失败，可重试或下载文件。')})
    return ()=>{active=false}
  },[filePath,preview,tooLarge,transport,retry,documentFile])
  return <FileLinkContext.Provider value={(name,label)=>choose(delivery.files.find(f=>f.name===name)??delivery.files.find(f=>f.name===label))}>
    {children}
    {delivery.files.filter(file=>!file.expired && file.bytes<=256*1024 && isImage(file)).map(file=>
      <InlineImage key={file.id} name={file.name} path={delivery.path+'/'+file.id+'/preview'}/>)}
    {delivery.files.some(file=>!file.previewOnly) && <div className="vacp-delivery-files">
      {delivery.files.filter(file=>!file.previewOnly).map(file=><button key={file.id} type="button"
        aria-label={'查看 '+file.name} onClick={()=>choose(file)}>
        <FileCard name={file.name} type="file" byte={sizes[delivery.path+'/'+file.id]??(file.bytes || undefined)}
          description={file.expired?'已过期':file.bytes || sizes[delivery.path+'/'+file.id]!==undefined ? undefined : '查看文件'}/>
      </button>)}
    </div>}
    <Modal open={Boolean(selected||notice)} title={selected?.name??'文件未就绪'} onCancel={close} footer={selected && !selected.previewOnly && filePath
      ? transport.download ? <Button onClick={()=>void transport.download!(filePath,selected.name).catch(()=>setError('下载失败，请检查连接和文件有效期。'))}>保存文件</Button>
        : <Button href={'/api/v1/'+filePath} download={selected.name}>下载文件</Button> : null}>
      {notice && <p>{notice}</p>}
      {selectedBytes>0 && <p>{selectedBytes.toLocaleString()} 字节</p>}
      {error && <Alert type="warning" title={error} action={preview && !tooLarge && <Button size="small" onClick={()=>{setError('');setImage('');setRetry(n=>n+1)}}>重试预览</Button>}/>}
      {tooLarge && <p>文件超过 256 KiB 预览上限，请下载后用设备上的应用打开。</p>}
      {preview && !tooLarge && !error && (documentBytes?<Suspense fallback={<Spin/>}><DocumentPages name={selected.name} bytes={documentBytes}/></Suspense>:text?<><TextAttachmentBody name={selected.name} text={text.text}/>{text.truncated && <p>预览仅显示前 64 KiB，下载可查看全文。</p>}</>:image?<img className="team-file-preview" src={image} alt={selected.name}
        onError={()=>setError('无法显示此图片，请下载查看。')}/>:<Spin aria-label="正在读取预览"/>)}
      {selected && !preview && <p>保存后可用设备上的应用打开。</p>}
    </Modal>
  </FileLinkContext.Provider>
}
