import { HttpException, HttpStatus } from '@nestjs/common'

// 进程内登录失败限速：同一账号在窗口内连续失败达到上限后，
// 按指数递增的时长锁定，阻止密码暴力破解。单实例部署下足够；
// 多实例部署时可改为共享表实现。
type Attempt = { failures: number, lockedUntil: number, firstFailure: number }
const attempts = new Map<string, Attempt>()

const windowMs = 15 * 60_000
const maxFailures = 5
const baseLockMs = 30_000
const maxLockMs = 15 * 60_000
const maxTracked = 10_000

function sweep(now: number) {
  if (attempts.size <= maxTracked) return
  for (const [key, state] of attempts) {
    if (state.lockedUntil < now && now - state.firstFailure > windowMs) attempts.delete(key)
  }
}

export function assertLoginAllowed(key: string) {
  sweep(Date.now())
  const state = attempts.get(key)
  if (!state || state.lockedUntil <= Date.now()) return
  const retrySeconds = Math.ceil((state.lockedUntil - Date.now()) / 1000)
  throw new HttpException(`尝试过于频繁，请 ${retrySeconds} 秒后再试`, HttpStatus.TOO_MANY_REQUESTS)
}

export function recordLoginFailure(key: string) {
  const now = Date.now()
  const state = attempts.get(key)
  if (!state || now - state.firstFailure > windowMs) {
    attempts.set(key, { failures: 1, lockedUntil: 0, firstFailure: now })
    return
  }
  state.failures += 1
  if (state.failures > maxFailures) {
    const exponent = state.failures - maxFailures - 1
    state.lockedUntil = now + Math.min(baseLockMs * 2 ** exponent, maxLockMs)
  }
}

export function recordLoginSuccess(key: string) {
  attempts.delete(key)
}
