import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common'
import type { PoolClient } from 'pg'
import { inTransaction, pool } from './database.js'

const commonDomains = [
  'qq.com', 'foxmail.com', 'vip.qq.com', '163.com', '126.com', 'yeah.net',
  '139.com', '189.cn', 'sina.com', 'sohu.com', 'aliyun.com', 'gmail.com',
  'outlook.com', 'hotmail.com', 'live.com', 'icloud.com', 'yahoo.com', 'proton.me',
]
type Settings = { enabled:boolean; domains:string[] | null }
type VersionedSettings = Settings & { revision:number }

export function normalizeRegistrationDomains(value:unknown) {
  if (!Array.isArray(value) || !value.length) throw new BadRequestException('请至少保留一个邮箱域')
  const domains = new Set<string>()
  for (const [index, input] of value.entries()) {
    const domain = typeof input === 'string' ? input.trim().replace(/^@/, '').toLowerCase() : ''
    const labels = domain.split('.')
    if (domain.length > 253 || labels.length < 2 || /^\d+$/.test(labels.at(-1)!) ||
        labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      throw new BadRequestException(`第 ${index+1} 个邮箱域格式无效，请填写如 example.com 的完整域名，不支持通配符`)
    }
    domains.add(domain)
  }
  return [...domains]
}

export async function registrationDomains() {
  const { rows:[row] } = await pool.query<VersionedSettings>('SELECT enabled,domains,revision FROM vacp_registration_settings WHERE singleton')
  return { ...row, domains:row.domains ?? commonDomains, commonDomains }
}

export async function saveRegistrationDomains(body:unknown, userId:string) {
  const { enabled, domains, revision } = (body ?? {}) as { enabled?:unknown; domains?:unknown; revision?:unknown }
  if ((enabled !== undefined && typeof enabled !== 'boolean') || (enabled === undefined && domains === undefined)) {
    throw new BadRequestException('请指定注册邮箱域白名单开关或域名列表')
  }
  const entries = domains === undefined ? null : normalizeRegistrationDomains(domains)
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1 || revision > 2147483647) {
    throw new BadRequestException('缺少有效的白名单版本，请刷新页面后重试')
  }
  return inTransaction(async db => {
    const admin = await db.query("SELECT 1 FROM vacp_users WHERE id=$1 AND platform_role='super_admin' FOR SHARE", [userId])
    if (!admin.rowCount) throw new ForbiddenException('超管权限已撤销')
    // Freeze the presets on first use. Toggling the switch must never replace an edited list.
    const { rows:[row] } = await db.query<VersionedSettings>(`
      UPDATE vacp_registration_settings SET enabled=COALESCE($1,enabled),
        domains=COALESCE($2::text[],domains,$3::text[]), revision=revision+1
      WHERE singleton AND revision=$4
      RETURNING enabled,domains,revision
    `, [enabled, entries, commonDomains, revision])
    if (!row) throw new ConflictException('其他窗口已更新注册邮箱域白名单，请刷新后核对')
    return { ...row, commonDomains }
  })
}

export async function checkRegistrationDomain(db:PoolClient, email:string) {
  // Hold the policy through the insert so an in-flight sign-up cannot race a settings change.
  const { rows:[row] } = await db.query<Settings>(
    'SELECT enabled,domains FROM vacp_registration_settings WHERE singleton FOR SHARE',
  )
  if (row.enabled && !row.domains?.includes(email.slice(email.lastIndexOf('@') + 1))) {
    throw new ForbiddenException('该邮箱域不在注册白名单中，请更换邮箱或联系管理员。')
  }
}
