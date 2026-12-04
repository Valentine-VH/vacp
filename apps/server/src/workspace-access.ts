import { ForbiddenException, NotFoundException } from '@nestjs/common'
import { actor, uuid } from './identity.js'
import { pool } from './database.js'

export type WorkspaceRequest = { headers: { cookie?: string } }

export async function requireWorkspaceAccess(req: WorkspaceRequest, id: string, write: boolean | 'tools' = false) {
  const user = await actor(req)
  if (!uuid.test(id)) throw new NotFoundException()
  const { rows: [member] } = await pool.query<{ role: string }>(
    `SELECT CASE WHEN $3 THEN 'admin' ELSE m.role END AS role
      FROM vacp_workspaces w LEFT JOIN vacp_members m ON m.workspace_id=w.id AND m.user_id=$2
      WHERE w.id=$1 AND ($3 OR m.user_id IS NOT NULL)`, [id,user.id,user.platformRole === 'super_admin'],
  )
  if (!member) throw new NotFoundException()
  if (write && !['owner','admin'].includes(member.role) && !(write === 'tools' && member.role === 'maintainer')) throw new ForbiddenException()
  return user
}
