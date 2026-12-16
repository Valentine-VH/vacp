import { ServiceUnavailableException } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'

function positiveInteger(name:string,fallback:number,max:number) {
  const value=Number(process.env[name]??fallback)
  if(!Number.isSafeInteger(value)||value<1||value>max)throw new Error(name+' must be between 1 and '+max)
  return value
}
export const defaultQuotaMiB=positiveInteger('VACP_TEAM_FILE_CACHE_MIB',256,65536)
export const defaultTTLHours=positiveInteger('VACP_TEAM_FILE_CACHE_HOURS',72,8760)

// Called inside the message transaction. The shared lock serializes admission
// across API replicas; duplicate message retries never reserve additional space.
export async function cacheTeamFiles(db:PoolClient,workspace:string,message:string,files:{name:string;data:string}[],task:string|null=null) {
  const bytes=files.reduce((sum,file)=>sum+Math.max(4096,Buffer.byteLength(file.data,'base64')),0)
  const policy=await reserveCacheBytes(db,workspace,bytes)
  // Several members can publish results for the same message. The workspace
  // policy lock above serializes their positions as well as their quota usage.
  const start=task ? (await db.query('SELECT COALESCE(max(position)+1,0) AS start FROM vacp_team_files WHERE message_id=$1',[message])).rows[0].start : 0
  for(const [position,file] of files.entries()){
    const id=randomUUID(),payload=Buffer.from(file.data,'base64')
    await db.query("INSERT INTO vacp_team_files(id,message_id,position,name,content,cached_bytes,task_id) VALUES($1,$2,$3,$4,''::bytea,$5,$6)",
      [id,message,start+position,file.name,payload.length,task])
    await db.query("INSERT INTO vacp_team_file_cache(file_id,expires_at,payload,workspace_id) VALUES($1,now()+$2*interval '1 hour',$3,$4)",[id,policy.ttl_hours,payload,workspace])
  }
}

export async function reserveCacheBytes(db:PoolClient,workspace:string,bytes:number) {
  await db.query(`INSERT INTO vacp_workspace_cache_policy VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,[workspace,defaultQuotaMiB,defaultTTLHours])
  const {rows:[policy]}=await db.query('SELECT * FROM vacp_workspace_cache_policy WHERE workspace_id=$1 FOR UPDATE',[workspace])
  await db.query('DELETE FROM vacp_team_file_cache WHERE workspace_id=$1 AND expires_at<=now()',[workspace])
  const {rows:[row]}=await db.query('SELECT COALESCE(sum(GREATEST(4096,octet_length(payload))),0) AS used FROM (SELECT payload FROM vacp_team_file_cache WHERE workspace_id=$1 UNION ALL SELECT payload FROM vacp_upload_parts WHERE workspace_id=$1 AND expires_at>now()) reserved',[workspace])
  if(Number(row.used)+bytes>policy.quota_mib*1024*1024)throw new ServiceUnavailableException('此工作空间附件缓存已满，请稍后重试或仅发送文字')
  return policy
}
