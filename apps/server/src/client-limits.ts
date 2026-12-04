import { ConflictException } from '@nestjs/common'
import type { PoolClient } from 'pg'

type Db = Pick<PoolClient,'query'>
export function lockClientSlots(db: Db, user: string, client: string) {
  return db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['client-slots:'+client+':'+user])
}

// Called in the same transaction as issuing the grant, including authorization-code redemption.
export async function requireClientSlot(db: Db, user: string, client: 'android'|'dsh') {
  await lockClientSlots(db,user,client)
  const {rows:[limits]}=await db.query('SELECT max_apps_per_user,max_dsh_per_user FROM vacp_team_room_settings WHERE singleton FOR SHARE')
  const android=client==='android'
  const cap=android ? limits.max_apps_per_user : limits.max_dsh_per_user
  const usage=android
    ? 'SELECT count(*) AS used FROM vacp_mobile_sessions WHERE user_id=$1 AND expires_at>now()'
    : `SELECT (SELECT count(*) FROM vacp_plugin_accounts a LEFT JOIN vacp_plugin_account_instances i ON i.account_id=a.id
         WHERE a.user_id=$1 AND a.plugin='dsh' AND a.expires_at>now() AND i.closed_at IS NULL) +
       (SELECT count(*) FROM vacp_plugin_sessions WHERE user_id=$1 AND plugin='dsh' AND account_id IS NULL
         AND revoked_at IS NULL AND expires_at>now()) AS used`
  const {rows:[row]}=await db.query(usage,[user])
  if (Number(row.used)>=cap) throw new ConflictException(
    (android?'App 登录':'DSH Agent 接入')+'已达每人上限（'+cap+'）。请退出其他设备或联系超管。')
}
