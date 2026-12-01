import { BadRequestException, ForbiddenException } from '@nestjs/common'
import { pool } from './database.js'

let cached: { expires: number; result: Promise<{enabled:boolean}> } | undefined

export async function androidUpdateSettings() {
  const {rows:[row]} = await pool.query<{enabled:boolean}>(
    'SELECT enabled FROM vacp_android_update_settings WHERE singleton',
  )
  return {enabled:row?.enabled === true}
}

export function androidUpdatesEnabled() {
  if (cached && cached.expires > Date.now()) return cached.result
  const result = androidUpdateSettings()
  const entry = {result,expires:Date.now()+30_000}
  cached = entry
  void result.catch(() => { if (cached === entry) cached = undefined })
  return result
}

export async function saveAndroidUpdateSettings(body:unknown, userId:string) {
  const enabled = (body as {enabled?:unknown} | null)?.enabled
  if (typeof enabled !== 'boolean') throw new BadRequestException('请选择是否启用 App 自动更新检查')
  const {rows:[row]} = await pool.query<{enabled:boolean}>(`
    UPDATE vacp_android_update_settings SET enabled=$1 WHERE singleton AND EXISTS (
      SELECT 1 FROM vacp_users WHERE id=$2 AND platform_role='super_admin' FOR SHARE
    ) RETURNING enabled
  `,[enabled,userId])
  if (!row) throw new ForbiddenException('超管权限已撤销')
  cached = undefined
  return row
}
