import {plannerRelease} from './official-skills.js'
import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Req, BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { pool } from './database.js'
import { field, uuid } from './identity.js'
import { requireWorkspaceAccess, type WorkspaceRequest } from './workspace-access.js'
import { detectExternalVersion, external, externalCoordinates, type SkillOrigin } from './skill-imports.js'
import { activateSkillInstallation, queueSkillInstallation } from './skill-installation.js'

type Request = WorkspaceRequest
type Draft = {name:string;description:string;content:string;origin:SkillOrigin|null}
const isExternal=(origin:SkillOrigin|null)=>origin?.kind==='skillhub' || origin?.kind==='clawhub'
function checkId(id: string) {
  if (!uuid.test(id)) throw new NotFoundException()
}

function checkSnapshot(content: string) {
  if (!content.trim() || Buffer.byteLength(content) > 64000 ||
      Array.from(content).some(char => char.charCodeAt(0) < 32 && !'\t\r\n'.includes(char))) {
    throw new BadRequestException('SKILL.md 为空、超出 64 KB 或包含无效控制字符')
  }
  return createHash('sha256').update(content).digest('hex')
}

function installationVersion(draft:Draft,body:unknown) {
  if (isExternal(draft.origin)) {
    if (!draft.origin?.version) throw new BadRequestException('缺少上游版本，请重新从市场导入')
    if (checkSnapshot(draft.content)!==draft.origin.digest) throw new ConflictException('草稿正文已修改，请恢复市场原文或保存为自有技能')
    return draft.origin.version
  }
  const version=field(body,'version',5,32)
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) throw new BadRequestException('版本格式为 1.0.0')
  return version
}

@Controller('api/v1/workspaces/:workspaceId/skills')
export class SkillsController {
  @Get('repository')
  async repository(@Req() req: Request, @Param('workspaceId') workspaceId: string) {
    await requireWorkspaceAccess(req, workspaceId)
    const [drafts, installed] = await Promise.all([
      pool.query(`SELECT s.id,s.name,s.description,s.content,s.origin,
        COALESCE((SELECT json_agg(r.version ORDER BY r.published_at DESC)
        FROM vacp_skill_releases r WHERE r.skill_id=s.id AND r.review_status='approved'), '[]') AS versions,
        (SELECT r.version FROM vacp_skill_installs i JOIN vacp_skill_releases r ON r.id=i.release_id
          WHERE i.workspace_id=s.workspace_id AND r.skill_id=s.id AND r.review_status='approved'
          ORDER BY r.published_at DESC,r.id DESC LIMIT 1) AS "installedVersion",
        latest.id AS "latestReleaseId",latest.status AS "latestReviewStatus",latest.scan_status AS "latestScanStatus"
        FROM vacp_skills s LEFT JOIN LATERAL (
          SELECT r.id,r.review_status AS status,j.status AS scan_status FROM vacp_skill_releases r
          LEFT JOIN vacp_skill_scan_jobs j ON j.release_id=r.id
          WHERE r.skill_id=s.id ORDER BY r.published_at DESC,r.id DESC LIMIT 1
        ) latest ON true WHERE s.workspace_id=$1 ORDER BY s.name`, [workspaceId]),
      pool.query(`SELECT r.id,s.id AS "skillId",r.name,r.description,r.version,r.origin,r.review_status AS "reviewStatus",
        CASE WHEN r.review_status='approved' THEN r.content END AS content,w.name AS publisher
        FROM vacp_skill_installs i JOIN vacp_skill_releases r ON r.id=i.release_id
        JOIN vacp_skills s ON s.id=r.skill_id JOIN vacp_workspaces w ON w.id=s.workspace_id
        WHERE i.workspace_id=$1 ORDER BY r.name,r.version`, [workspaceId]),
    ])
    return { official:[plannerRelease], drafts:drafts.rows, installed:installed.rows }
  }

  @Post('repository')
  async create(@Req() req: Request, @Param('workspaceId') workspaceId: string, @Body() body: unknown) {
    await requireWorkspaceAccess(req, workspaceId, 'tools')
    const values = this.fields(body)
    const { rows:[skill] } = await pool.query(`
      INSERT INTO vacp_skills(id,workspace_id,name,description,content) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(workspace_id,name) DO NOTHING RETURNING id
    `, [randomUUID(),workspaceId,...values])
    if (!skill) throw new ConflictException('技能名称已存在')
    return skill
  }

  @Put('repository/:id')
  async edit(@Req() req: Request, @Param('workspaceId') workspaceId: string, @Param('id') id: string, @Body() body: unknown) {
    await requireWorkspaceAccess(req, workspaceId, 'tools')
    checkId(id)
    const values = this.fields(body)
    const result = await pool.query(`
      UPDATE vacp_skills SET name=$3,description=$4,content=$5 WHERE workspace_id=$1 AND id=$2
    `, [workspaceId,id,...values]).catch(error => {
      if (error.code === '23505') throw new ConflictException('技能名称已存在')
      throw error
    })
    if (!result.rowCount) throw new NotFoundException()
    return { id }
  }

  @Delete('repository/:id')
  @HttpCode(204)
  async deleteSkill(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string) {
    const user=await requireWorkspaceAccess(req,workspace,'tools')
    checkId(id)
    const db=await pool.connect()
    try {
      await db.query('BEGIN')
      const skill=await db.query(`
        SELECT s.id FROM vacp_skills s WHERE s.id=$1 AND s.workspace_id=$2 AND vacp_can_maintain_workspace($2,$3) FOR UPDATE OF s
      `,[id,workspace,user.id])
      if (!skill.rowCount) throw new NotFoundException()
      const {rows:releases}=await db.query<{id:string}>(
        'SELECT id FROM vacp_skill_releases WHERE skill_id=$1 ORDER BY id FOR UPDATE',[id],
      )
      const versions=releases.map(release=>release.id)
      if (versions.length) {
        const dependent=await db.query(`
          SELECT 1 FROM vacp_skill_installs i JOIN vacp_skill_releases r ON r.id=i.release_id
          WHERE r.id=ANY($1::uuid[]) AND r.review_status='approved' AND i.workspace_id<>$2 LIMIT 1
        `,[versions,workspace])
        if (dependent.rowCount) throw new ConflictException('其他工作空间仍在使用此技能，请先撤销对应已发布版本或由对方卸载')
        await db.query(`
          UPDATE vacp_plugin_profiles SET skill_ids=ARRAY(
            SELECT item FROM unnest(skill_ids) WITH ORDINALITY AS bound(item,position)
            WHERE NOT (item=ANY($1::uuid[])) ORDER BY position
          ) WHERE skill_ids && $1::uuid[]
        `,[versions])
      }
      await db.query('DELETE FROM vacp_skills WHERE id=$1 AND workspace_id=$2',[id,workspace])
      await db.query('COMMIT')
    } catch(error) {
      await db.query('ROLLBACK')
      throw error
    } finally {db.release()}
  }

  @Post('repository/:id/releases')
  async publish(@Req() req: Request, @Param('workspaceId') workspaceId: string, @Param('id') id: string, @Body() body: unknown) {
    const user = await requireWorkspaceAccess(req, workspaceId, 'tools')
    checkId(id)
    const input = (body ?? {}) as {reviewMode?:unknown}
    const mode = input.reviewMode ?? 'manual'
    if (mode!=='auto' && mode!=='manual') throw new BadRequestException('无效审核方式')
    const { rows:[draft] } = await pool.query<Draft>(
      'SELECT name,description,content,origin FROM vacp_skills WHERE id=$1 AND workspace_id=$2', [id,workspaceId],
    )
    if (!draft) throw new NotFoundException()
    const version=installationVersion(draft,body)
    const digest = checkSnapshot(draft.content)
    const { rows:[release] } = await pool.query(`
      WITH submitted AS (
        INSERT INTO vacp_skill_releases(id,skill_id,version,name,description,content,submitted_by,digest,checked_at,origin,review_mode)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9,$10) RETURNING id,version
      ), scheduled AS (
        INSERT INTO vacp_skill_scan_jobs(release_id,digest) SELECT id,$8 FROM submitted
      )
      SELECT id,version FROM submitted
    `, [randomUUID(),id,version,draft.name,draft.description,draft.content,user.id,digest,draft.origin,mode]).catch(error => {
      if (error.code === '23505') throw new ConflictException('该版本号已使用')
      if (error.code === '23503') throw new NotFoundException('仓库技能已删除')
      throw error
    })
    if (!release) throw new NotFoundException()
    return release
  }

  @Get('repository/:id/update')
  async detectUpdate(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string) {
    await requireWorkspaceAccess(req,workspace,'tools')
    checkId(id)
    const {rows:[row]}=await pool.query<{origin:SkillOrigin|null;currentVersion:string|null}>(`
      SELECT s.origin,COALESCE(active.version,s.origin->>'version') AS "currentVersion"
      FROM vacp_skills s LEFT JOIN LATERAL (
        SELECT r.version FROM vacp_skill_installs i JOIN vacp_skill_releases r ON r.id=i.release_id
        WHERE i.workspace_id=s.workspace_id AND r.skill_id=s.id AND r.review_status='approved'
        ORDER BY r.published_at DESC,r.id DESC LIMIT 1
      ) active ON true WHERE s.id=$1 AND s.workspace_id=$2
    `,[id,workspace])
    if (!row) throw new NotFoundException()
    const latestVersion=await detectExternalVersion(row.origin)
    return {currentVersion:row.currentVersion,latestVersion,updateAvailable:latestVersion!==row.currentVersion}
  }

  @Post('repository/:id/install')
  async installDraft(@Req() req:Request,@Param('workspaceId') workspace:string,@Param('id') id:string,@Body() body:unknown) {
    const user=await requireWorkspaceAccess(req,workspace,'tools')
    checkId(id)
    const updateVersion=(body as {updateVersion?:unknown}|null)?.updateVersion
    const readDraft='SELECT name,description,content,origin FROM vacp_skills WHERE id=$1 AND workspace_id=$2'
    const {rows:[original]}=await pool.query<Draft>(readDraft,[id,workspace])
    if (!original) throw new NotFoundException()
    if (updateVersion!==undefined && (typeof updateVersion!=='string'||!updateVersion)) throw new BadRequestException('市场版本无效')
    const candidate=updateVersion===undefined ? undefined :
      await external({...externalCoordinates(original.origin),version:updateVersion},true)
    const db=await pool.connect()
    try {
      await db.query('BEGIN')
      const {rows:[draft]}=await db.query<Draft>(readDraft+' FOR UPDATE',[id,workspace])
      if (!draft) throw new NotFoundException()
      if (candidate && (original.origin?.label!==draft.origin?.label || original.origin?.kind!==draft.origin?.kind)) {
        throw new ConflictException('仓库技能来源已变化，请重新检测')
      }
      const origin=candidate?.origin ?? draft.origin
      const content=candidate?.content ?? draft.content
      const version=installationVersion({...draft,origin,content},body)
      const digest=checkSnapshot(content)
      const result=await queueSkillInstallation(db,workspace,id,user.id,{...draft,origin,content,version,digest})
      await db.query('COMMIT')
      return result
    } catch(error) {
      await db.query('ROLLBACK')
      throw error
    } finally {db.release()}
  }

  @Get('reviews')
  async reviews(@Req() req: Request, @Param('workspaceId') workspaceId: string) {
    const user = await requireWorkspaceAccess(req, workspaceId, 'tools')
    const { rows } = await pool.query(`
      SELECT r.id,r.name,r.version,r.content,r.digest,r.origin,r.review_status AS status,
        r.review_mode AS "reviewMode",r.install_requested AS "installRequested",
        CASE WHEN event.action IS NOT NULL THEN CASE WHEN event.actor_id IS NULL THEN 'scanner' ELSE 'human' END END AS "decisionSource",
        (r.submitted_by IS DISTINCT FROM $2 OR $3::boolean) AS "canApprove", event.reason AS reason,
        j.status AS "scanStatus",j.report AS "scanReport",j.error AS "scanError"
      FROM vacp_skill_releases r JOIN vacp_skills s ON s.id=r.skill_id
      LEFT JOIN vacp_skill_scan_jobs j ON j.release_id=r.id
      LEFT JOIN LATERAL (
        SELECT reason,actor_id,action FROM vacp_skill_review_events WHERE release_id=r.id
        ORDER BY created_at DESC,id DESC LIMIT 1
      ) event ON true
      WHERE s.workspace_id=$1 ORDER BY r.published_at DESC,r.id DESC
    `, [workspaceId,user.id,process.env.NODE_ENV !== 'production' && process.env.VACP_ALLOW_SKILL_SELF_REVIEW === '1'])
    return rows
  }

  @Post('reviews/:id/rescan')
  @HttpCode(204)
  async rescan(@Req() req: Request, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    await requireWorkspaceAccess(req, workspaceId, 'tools')
    checkId(id)
    const reset = await pool.query(`
      UPDATE vacp_skill_scan_jobs j SET status='queued',generation=NULL,lease_until=NULL,report=NULL,error=NULL,
        finished_at=NULL,created_at=now(),attempts=0
      FROM vacp_skill_releases r JOIN vacp_skills s ON s.id=r.skill_id
      WHERE j.release_id=r.id AND r.id=$1 AND s.workspace_id=$2 AND r.review_status='pending'
        AND j.status='failed' AND j.error IS DISTINCT FROM 'invalid_skill_metadata'
    `, [id,workspaceId])
    if (!reset.rowCount) throw new ConflictException('该版本当前无法重新扫描')
  }

  @Post('reviews/:id')
  @HttpCode(200)
  async decide(@Req() req: Request, @Param('workspaceId') workspaceId: string, @Param('id') id: string, @Body() body: unknown) {
    const user = await requireWorkspaceAccess(req, workspaceId, 'tools')
    checkId(id)
    const action = field(body,'action',7,8)
    if (!['approved','rejected','revoked'].includes(action)) throw new BadRequestException('无效审核操作')
    const reason = field(body,'reason',1,500)
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      const { rows:[version] } = await db.query<{status:string;content:string;submitted_by:string|null;skill_id:string;install_requested:boolean}>(`
        SELECT r.review_status AS status,r.content,r.submitted_by,r.skill_id,r.install_requested
        FROM vacp_skill_releases r JOIN vacp_skills s ON s.id=r.skill_id
        WHERE r.id=$1 AND s.workspace_id=$2 FOR UPDATE OF r
      `, [id,workspaceId])
      if (!version) throw new NotFoundException()
      if (version.status !== (action === 'revoked' ? 'approved' : 'pending')) throw new ConflictException('审核状态已变化')
      if (action === 'approved' && version.submitted_by === user.id &&
        (process.env.NODE_ENV === 'production' || process.env.VACP_ALLOW_SKILL_SELF_REVIEW !== '1')) {
        throw new ForbiddenException('请由另一位管理员审核')
      }
      if (action === 'approved') {
        const digest = checkSnapshot(version.content)
        const { rows:[scan] } = await db.query(
          "SELECT digest FROM vacp_skill_scan_jobs WHERE release_id=$1 AND status='passed'", [id],
        )
        if (scan?.digest !== digest) throw new ConflictException('该版本尚未通过扫描')
        await db.query('UPDATE vacp_skill_releases SET digest=$2,checked_at=now() WHERE id=$1', [id,digest])
      }
      await db.query('UPDATE vacp_skill_releases SET review_status=$2 WHERE id=$1', [id,action])
      if (action==='approved' && version.install_requested) await activateSkillInstallation(db,workspaceId,version.skill_id,id)
      await db.query('INSERT INTO vacp_skill_review_events(id,release_id,actor_id,action,reason) VALUES($1,$2,$3,$4,$5)',
        [randomUUID(),id,user.id,action,reason])
      await db.query('COMMIT')
      return { id,status:action }
    } catch (error) {
      await db.query('ROLLBACK')
      throw error
    } finally {
      db.release()
    }
  }

  @Get('market')
  async market(@Req() req: Request, @Param('workspaceId') workspaceId: string) {
    await requireWorkspaceAccess(req, workspaceId)
    const { rows } = await pool.query(`
      SELECT r.id,r.name,r.description,r.version,r.origin,w.name AS publisher,
        (s.workspace_id=$1) AS "ownedByWorkspace",(i.release_id IS NOT NULL) AS installed
      FROM vacp_skill_releases r JOIN vacp_skills s ON s.id=r.skill_id
      JOIN vacp_workspaces w ON w.id=s.workspace_id
      LEFT JOIN vacp_skill_installs i ON i.release_id=r.id AND i.workspace_id=$1
      WHERE r.review_status='approved'
      ORDER BY r.published_at DESC,r.id DESC
    `, [workspaceId])
    return rows
  }

  @Get('market/:id')
  async preview(@Req() req: Request, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    await requireWorkspaceAccess(req, workspaceId)
    checkId(id)
    const { rows:[release] } = await pool.query(`
      SELECT id,name,version,content FROM vacp_skill_releases WHERE id=$1 AND review_status='approved'
    `, [id])
    if (!release) throw new NotFoundException()
    return release
  }

  @Put('installations/:id')
  async install(@Req() req: Request, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    await requireWorkspaceAccess(req, workspaceId, 'tools')
    checkId(id)
    const result = await pool.query(`
      INSERT INTO vacp_skill_installs(workspace_id,release_id)
      SELECT $1,r.id FROM vacp_skill_releases r WHERE r.id=$2 AND r.review_status='approved' FOR SHARE OF r
      ON CONFLICT(workspace_id,release_id) DO UPDATE SET release_id=excluded.release_id
      RETURNING release_id
    `, [workspaceId,id])
    if (!result.rowCount) throw new NotFoundException()
    return { id }
  }

  @Delete('installations/:id')
  @HttpCode(204)
  async uninstall(@Req() req: Request, @Param('workspaceId') workspaceId: string, @Param('id') id: string) {
    await requireWorkspaceAccess(req, workspaceId, 'tools')
    checkId(id)
    await pool.query('DELETE FROM vacp_skill_installs WHERE workspace_id=$1 AND release_id=$2', [workspaceId,id])
  }

  private fields(body: unknown) {
    return [field(body,'name',1,80),field(body,'description',1,250),field(body,'content',1,32000)]
  }
}
