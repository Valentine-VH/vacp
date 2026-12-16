import { BadRequestException, ForbiddenException, PayloadTooLargeException } from '@nestjs/common'
import { pool } from './database.js'
import type { PoolClient } from 'pg'

export type FileRelaySettings = { enabled: boolean; maxFiles: number; maxTotalKiB: number; maxConcurrent: number }
const columns = 'enabled,max_files AS "maxFiles",max_total_kib AS "maxTotalKiB",max_concurrent AS "maxConcurrent"'
let activeRelays=0

export function reserveFileRelay(maxConcurrent:number) {
  if (activeRelays>=maxConcurrent) return undefined
  activeRelays++
  let released=false
  return ()=>{
    if (released) return
    released=true
    activeRelays--
  }
}

export async function readFileRelaySettings(db:typeof pool|PoolClient=pool) {
  const { rows: [settings] } = await db.query<FileRelaySettings>(
    `SELECT ${columns} FROM vacp_file_relay_settings WHERE singleton`,
  )
  return settings
}

export async function updateFileRelaySettings(input: unknown, userId: string) {
  const body = input as Partial<FileRelaySettings> | null
  const { enabled, maxFiles, maxTotalKiB, maxConcurrent } = body ?? {}
  const integer = (value: unknown, max: number): value is number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
  if (typeof enabled !== 'boolean' || !integer(maxFiles, 3) || !integer(maxTotalKiB, 20480) || !integer(maxConcurrent, 16)) {
    throw new BadRequestException('请输入有效设置，文件数 1–3，单条大小 1–20480 KiB，并发数 1–16')
  }
  const { rows: [settings] } = await pool.query<FileRelaySettings>(`
    UPDATE vacp_file_relay_settings
    SET enabled=$1,max_files=$2,max_total_kib=$3,max_concurrent=$4
    WHERE singleton AND EXISTS (
      SELECT 1 FROM vacp_users WHERE id=$5 AND platform_role='super_admin' FOR SHARE
    )
    RETURNING ${columns}
  `, [enabled,maxFiles,maxTotalKiB,maxConcurrent,userId])
  if (!settings) throw new ForbiddenException('超管权限已撤销')
  return settings
}

export const validFilename = (name: unknown): name is string => typeof name === 'string' &&
  name.trim() !== '' && name.length <= 160 && !/[\\/\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(name) && name !== '.' && name !== '..'

export function promptFiles(input: unknown, settings: FileRelaySettings) {
  if (!Array.isArray(input)) throw new BadRequestException('附件格式无效')
  if (!settings.enabled) throw new ForbiddenException('系统已停用 DSH 附件中转')
  if (input.length > settings.maxFiles) throw new BadRequestException('每条消息最多发送 ' + settings.maxFiles + ' 个文件')
  const uploadLimit = settings.maxTotalKiB * 1024
  const error = '每条消息的文件总大小不能超过 ' + settings.maxTotalKiB + ' KiB'
  let bytes = 0
  return input.map(item => {
    const {name, data} = (item ?? {}) as Record<string,unknown>
    if (!validFilename(name) || typeof data !== 'string' || !data.length) {
      throw new BadRequestException('文件名或内容无效')
    }
    if (data.length > 4 * Math.ceil(uploadLimit / 3)) throw new PayloadTooLargeException(error)
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new BadRequestException('文件编码无效')
    const decoded = Buffer.from(data, 'base64')
    if (decoded.toString('base64') !== data) throw new BadRequestException('文件编码无效')
    bytes += decoded.length
    if (bytes > uploadLimit) throw new PayloadTooLargeException(error)
    return { name, data }
  })
}
