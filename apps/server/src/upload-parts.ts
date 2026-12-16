import { BadRequestException, ConflictException, PayloadTooLargeException, ServiceUnavailableException } from '@nestjs/common'
import type {PoolClient} from 'pg'
import {inTransaction} from './database.js'
import {promptFiles,readFileRelaySettings,reserveFileRelay,validFilename,type FileRelaySettings} from './file-relay-settings.js'
import {reserveCacheBytes} from './team-file-cache.js'

const partSize=192*1024
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
export type UploadScope=[workspace:string|null,user:string,target:string]

export async function stagePart(scope:UploadScope,body:unknown) {
  const {uploadId,part,data}=(body??{}) as Record<string,unknown>
  const settings=await readFileRelaySettings()
  const limit=settings.maxTotalKiB*1024
  if(typeof uploadId!=='string'||!uuid.test(uploadId)||typeof part!=='number'||!Number.isInteger(part)||
    part<0||part>=Math.ceil(limit/partSize)||typeof data!=='string'||data.length>partSize/3*4)
    throw new BadRequestException('附件分片无效')
  const [file]=promptFiles([{name:'part',data}],settings)
  const bytes=Buffer.from(file!.data,'base64')
  if(part*partSize+bytes.length>limit)throw new PayloadTooLargeException('附件超过限制')
  const release=reserveFileRelay(settings.maxConcurrent)
  if(!release)throw new ServiceUnavailableException('附件中转繁忙')
  try {
    return await inTransaction(async db=>{
      // Serialize retries and quota admission across API processes.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[scope[1]])
      const args=[...scope,uploadId,part,bytes]
      await db.query('DELETE FROM vacp_upload_parts WHERE user_id=$1 AND upload_id=$2 AND expires_at<=now()',[scope[1],uploadId])
      const prior=await db.query(`SELECT 1 FROM vacp_upload_parts WHERE workspace_id IS NOT DISTINCT FROM $1
        AND user_id=$2 AND target=$3 AND upload_id=$4 AND part=$5 AND payload=$6 AND expires_at>now()`,args)
      if(prior.rowCount)return {part}
      const cost=Math.max(4096,bytes.length)
      if(scope[0]) await reserveCacheBytes(db,scope[0],cost)
      else {
        const {rows:[row]}=await db.query(`SELECT sum(GREATEST(4096,octet_length(payload))) used FROM vacp_upload_parts
          WHERE workspace_id IS NULL AND user_id=$1 AND expires_at>now()`,[scope[1]])
        if(Number(row.used)+cost>40*1024*1024)throw new PayloadTooLargeException('个人临时缓存已满')
      }
      const added=await db.query(`INSERT INTO vacp_upload_parts(workspace_id,user_id,target,upload_id,part,payload)
        VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,args)
      if(!added.rowCount) throw new ConflictException('分片编号已使用，请重新选择文件')
      return {part}
    })
  } finally {release()}
}

export async function resolveFiles(db:PoolClient,scope:UploadScope,input:unknown,settings:FileRelaySettings,consume:boolean) {
  if(!Array.isArray(input)||!input.some(item=>item?.uploadId))
    return promptFiles(input,{...settings,maxTotalKiB:Math.min(256,settings.maxTotalKiB)})
  if(!settings.enabled||input.length>settings.maxFiles)throw new BadRequestException('附件中转已停用或数量超限')
  let remaining=settings.maxTotalKiB*1024
  const files=[]
  for(const item of input) {
    const {uploadId,name,size}=item??{}
    if(!validFilename(name)||typeof uploadId!=='string'||!uuid.test(uploadId)||!Number.isSafeInteger(size)||size<=0||size>remaining)
      throw new BadRequestException('附件信息无效或总大小超限')
    remaining-=size
    const args=[...scope,uploadId]
    const where='workspace_id IS NOT DISTINCT FROM $1 AND user_id=$2 AND target=$3 AND upload_id=$4 AND expires_at>now()'
    const {rows}=await db.query(`SELECT part,payload FROM vacp_upload_parts WHERE ${where} AND part<$5 ORDER BY part FOR UPDATE`,
      [...args,Math.ceil(size/partSize)])
    if(rows.length!==Math.ceil(size/partSize)||rows.some((r,i)=>r.part!==i||r.payload.length!==Math.min(partSize,size-i*partSize)))
      throw new BadRequestException('附件不完整或已过期，请重新上传')
    files.push({name,data:Buffer.concat(rows.map(r=>r.payload)).toString('base64')})
    if(consume)await db.query('DELETE FROM vacp_upload_parts WHERE '+where,args)
  }
  return files
}
