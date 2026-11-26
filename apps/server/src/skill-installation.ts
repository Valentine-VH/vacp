import type { PoolClient } from 'pg'
import { ConflictException } from '@nestjs/common'
import { randomUUID } from 'node:crypto'
import type { SkillOrigin } from './skill-imports.js'

export async function activateSkillInstallation(db:PoolClient,workspace:string,skill:string,release:string) {
  await db.query(`
    DELETE FROM vacp_skill_installs i USING vacp_skill_releases old
    WHERE i.workspace_id=$1 AND i.release_id=old.id AND old.skill_id=$2 AND old.id<>$3
  `,[workspace,skill,release])
  await db.query(`
    INSERT INTO vacp_skill_installs(workspace_id,release_id) VALUES($1,$2) ON CONFLICT DO NOTHING
  `,[workspace,release])
}

export async function queueSkillInstallation(db:PoolClient, workspace:string, skill:string, user:string, candidate:{
  name:string;description:string;content:string;origin:SkillOrigin|null;version:string;digest:string
}) {
  const {version,digest,content,origin,name,description}=candidate
  const {rows:[existing]}=await db.query<{id:string;digest:string;status:string}>(`
    SELECT id,digest,review_status AS status FROM vacp_skill_releases
    WHERE skill_id=$1 AND version=$2 FOR UPDATE
  `,[skill,version])
  const {rowCount:otherPending}=await db.query(`
    SELECT 1 FROM vacp_skill_releases WHERE skill_id=$1 AND version<>$2 AND install_requested AND review_status='pending'
  `,[skill,version])
  if (otherPending) throw new ConflictException('已有版本正在扫描或审核，请先处理该版本')
  const release=existing?.id??randomUUID()
  if (existing) {
    if (existing.digest!==digest) throw new ConflictException('同一版本内容不同，请使用新版本')
    if (existing.status==='approved') {
      await activateSkillInstallation(db,workspace,skill,release)
    } else if (existing.status==='pending') {
      await db.query(`UPDATE vacp_skill_releases SET install_requested=true,review_mode='auto' WHERE id=$1`,[release])
      await db.query(`UPDATE vacp_skill_scan_jobs SET status='queued',generation=NULL,lease_until=NULL,report=NULL,
        error=NULL,attempts=0,finished_at=NULL,created_at=now()
        WHERE release_id=$1 AND status='passed' AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(report->'findings','[]')) f
          WHERE f->>'severity' IN ('CRITICAL','HIGH','MEDIUM')
        )`,[release])
    } else throw new ConflictException('此版本已驳回或撤销，请使用新版本')
  } else {
    await db.query(`
      INSERT INTO vacp_skill_releases(id,skill_id,version,name,description,content,submitted_by,digest,checked_at,origin,review_mode,install_requested)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,now(),$9,'auto',true)
    `,[release,skill,version,name,description,content,user,digest,origin])
    await db.query('INSERT INTO vacp_skill_scan_jobs(release_id,digest) VALUES($1,$2)',[release,digest])
  }
  return {id:release,version,status:existing?.status==='approved'?'installed':'pending'}
}
