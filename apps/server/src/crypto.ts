import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ServiceUnavailableException } from '@nestjs/common'

/** SHA-256 十六进制摘要，用于令牌/凭据哈希。 */
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')

/** 按魔数嗅探常见图片格式，无法识别时返回 null。 */
export function sniffImageType(content: Buffer): 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null {
  if (content.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (content.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  if (/^GIF8[79]a$/.test(content.toString('ascii', 0, 6))) return 'image/gif'
  if (content.toString('ascii', 0, 4) === 'RIFF' && content.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

/**
 * 读取本地加密密钥：优先环境变量（64 位十六进制），开发环境回落到仓库根目录的密钥文件
 * （首次调用时以 0600 权限创建）。生产环境缺少配置时抛出 ServiceUnavailableException。
 */
export function localEncryptionKey(envVar: string, fileName: string, labels: { env: string; unavailable: string; create?: boolean }) {
  const supplied = process.env[envVar]
  if (supplied !== undefined) {
    if (!/^[a-f0-9]{64}$/i.test(supplied)) throw new ServiceUnavailableException(labels.env)
    return Buffer.from(supplied, 'hex')
  }
  if (process.env.NODE_ENV === 'production') throw new ServiceUnavailableException(labels.unavailable)
  const path = fileURLToPath(new URL('../../../' + fileName, import.meta.url))
  try {
    if (labels.create !== false) {
      try { writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }) }
      catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      }
    }
    const saved = readFileSync(path, 'utf8')
    if (!/^[a-f0-9]{64}$/i.test(saved)) throw Error('invalid local key')
    return Buffer.from(saved, 'hex')
  } catch { throw new ServiceUnavailableException(labels.unavailable) }
}
