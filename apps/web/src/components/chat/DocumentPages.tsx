import { useEffect, useRef, useState } from 'react'
import { Alert, Button, Spin } from 'antd'
import { Unzip, UnzipInflate } from 'fflate'
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy } from 'pdfjs-dist'
import worker from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&url'

GlobalWorkerOptions.workerSrc=worker

function wordText(bytes:Uint8Array) {
  let found=false, size=0
  const decoder=new TextDecoder('utf-8',{fatal:true}), chunks:string[]=[]
  const zip=new Unzip(file=>{
    if(file.name!=='word/document.xml' || found)return
    found=true
    file.ondata=(error,data,final)=>{
      if(error)throw error
      size+=data.length
      if(size>4*1024*1024)throw Error('Word 正文超过预览上限，请下载查看。')
      chunks.push(decoder.decode(data,{stream:!final}))
    }
    file.start()
  })
  zip.register(UnzipInflate)
  for(let i=0;i<bytes.length;i+=1024)zip.push(bytes.subarray(i,i+1024),i+1024>=bytes.length)
  const xml=new DOMParser().parseFromString(chunks.join(''),'application/xml')
  if(!found || xml.querySelector('parsererror'))throw Error('无法读取 Word 正文')
  const paragraphs=Array.from(xml.getElementsByTagNameNS('*','p'),p=>
    Array.from(p.getElementsByTagNameNS('*','t'),t=>t.textContent).join(''))
  return paragraphs.join('\n') || '文档没有可预览的文本。'
}

export default function DocumentPages({name,bytes}:{name:string;bytes:Uint8Array}) {
  const [pdf,setPdf]=useState<PDFDocumentProxy>(),[text,setText]=useState<string>(),[error,setError]=useState('')
  const [page,setPage]=useState(1)
  const canvas=useRef<HTMLCanvasElement>(null)
  useEffect(()=>{
    let active=true
    setPage(1);setPdf(undefined);setText(undefined);setError('')
    if(/\.docx$/i.test(name)){
      try{setText(wordText(bytes))}catch(e){setError(e instanceof Error?e.message:'文档预览失败')}
      return
    }
    const task=getDocument({data:bytes.slice()})
    task.promise.then(doc=>{if(active)setPdf(doc)}).catch(()=>{if(active)setError('无法读取 PDF，文件可能已加密或损坏。')})
    return ()=>{active=false;void task.destroy()}
  },[bytes,name])
  useEffect(()=>{
    if(!pdf || !canvas.current)return
    const target=canvas.current
    let active=true, stop:(()=>void)|undefined
    pdf.getPage(page).then(async p=>{
      if(!active)return
      const box=p.getViewport({scale:1})
      const viewport=p.getViewport({scale:Math.min(2,1200/box.width,1800/box.height)})
      target.width=Math.ceil(viewport.width);target.height=Math.ceil(viewport.height)
      const render=p.render({canvas:target,viewport})
      stop=()=>render.cancel()
      await render.promise
    }).catch(()=>{if(active)setError('无法渲染此页')})
    return ()=>{active=false;stop?.()}
  },[pdf,page])
  if(error)return <Alert type="warning" title={error}/>
  if(text!==undefined)return <pre className="vacp-file-text-preview">{text}</pre>
  if(!pdf)return <Spin aria-label="正在读取文档"/>
  return <><div><Button disabled={page<=1} onClick={()=>setPage(page-1)}>上一页</Button> {page} / {pdf.numPages} <Button disabled={page>=pdf.numPages} onClick={()=>setPage(page+1)}>下一页</Button></div>
    <canvas ref={canvas} aria-label={'PDF 第 '+page+' 页'} style={{maxWidth:'100%',height:'auto'}}/></>
}
