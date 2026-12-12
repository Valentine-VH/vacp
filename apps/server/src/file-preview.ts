import { BadRequestException, PayloadTooLargeException, StreamableFile } from '@nestjs/common'
import { sniffImageType } from './crypto.js'

export const previewMaxBytes = 256 * 1024
type Attachment = {name:string;content:Buffer;bytes:number}

export function previewAttachment({name,content,bytes}:Attachment) {
  if (/\.(?:txt|md|json|csv|tsv|log|ya?ml)$/i.test(name)) {
    const limit=64*1024
    const part=content.subarray(0,limit)
    try {
      if (part.includes(0)) throw new Error()
      const truncated=bytes>part.length
      const text=new TextDecoder('utf-8',{fatal:true}).decode(part,{stream:truncated})
      return {type:'text/plain',text,truncated}
    } catch {throw new BadRequestException('无法预览此编码，请下载后打开。')}
  }
  if (bytes>previewMaxBytes) throw new PayloadTooLargeException('文件超过 '+Math.floor(previewMaxBytes/1024)+' KiB 预览上限，请下载后打开。')
  if (/\.pdf$/i.test(name) && content.subarray(0,5).toString()==='%PDF-')
    return {type:'application/pdf',data:content.toString('base64')}
  if (/\.docx$/i.test(name) && content.subarray(0,4).toString('hex')==='504b0304')
    return {type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',data:content.toString('base64')}
  const type=sniffImageType(content)
  if (!type) throw new BadRequestException('无法预览此文件，请下载后打开。')
  return {type,data:content.toString('base64')}
}

export function downloadAttachment({name,content}:Attachment) {
  const filename=encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))
  return new StreamableFile(content,{type:'application/octet-stream',length:content.length,
    disposition:"attachment; filename*=UTF-8''"+filename})
}
