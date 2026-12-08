import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { constants } from 'node:os'

// Use the native bindings shipped with DSH's JSONL persistence backend.
async function loadKoffi(home) {
  try {
    return (await import('koffi')).default
  } catch {
    return createRequire(path.join(home, 'profiles', 'package.json'))('koffi')
  }
}

function windowsProbe(koffi) {
  const kernel = koffi.load('kernel32.dll')
  const nt = koffi.load('ntdll.dll')
  const openSemaphore = kernel.func('__stdcall', 'OpenSemaphoreW', 'intptr', ['uint', 'int', 'str16'])
  const closeHandle = kernel.func('__stdcall', 'CloseHandle', 'int', ['intptr'])
  const lastError = kernel.func('__stdcall', 'GetLastError', 'uint', [])
  const querySemaphore = nt.func('__stdcall', 'NtQuerySemaphore', 'int', ['intptr', 'int', 'void*', 'uint', 'void*'])
  return lockPath => {
    // Match DSH's case-folded, path-derived semaphore name. Query its count
    // without waiting on it, creating one, or consuming a permit.
    const hash = createHash('sha256').update(path.resolve(lockPath).toLowerCase()).digest('hex')
    const handle = openSemaphore(1, 0, `Local\\dsh-session-lock-${hash}`)
    if (!handle) return lastError() === 2 ? false : undefined
    try {
      const info = Buffer.alloc(8)
      if (querySemaphore(handle, 0, info, info.length, null) !== 0) return undefined
      return info.readInt32LE(0) === 0
    } finally {
      closeHandle(handle)
    }
  }
}

function posixProbe(koffi) {
  const flock = koffi.load(null).func('int flock(int fd, int operation)')
  return async lockPath => {
    let file
    try {
      file = await open(lockPath, 'r')
    } catch (error) {
      return error?.code === 'ENOENT' ? false : undefined
    }
    try {
      // An exclusive DSH lock conflicts with a nonblocking shared lock.
      if (flock(file.fd, 1 | 4) === 0) {
        flock(file.fd, 8)
        return false
      }
      const errno = koffi.errno()
      return [constants.errno.EAGAIN, constants.errno.EWOULDBLOCK].includes(errno) ? true : undefined
    } finally {
      await file.close()
    }
  }
}

export function createSessionOwnershipProbe(home) {
  let load
  return async location => {
    if (location?.kind !== 'jsonl' || !path.isAbsolute(location.path ?? '')) return undefined
    load ??= loadKoffi(home).then(process.platform === 'win32' ? windowsProbe : posixProbe).catch(() => null)
    const probe = await load
    try {
      return await probe?.(path.join(path.dirname(location.path), 'session.lock'))
    } catch {
      return undefined
    }
  }
}

// The prepared Session returned by sessionQuery balances interrupted turns in
// memory. Use the raw durable log to distinguish an open turn from an idle writer.
export async function readStoredSession(persistence, projections, sessionId) {
  const handle = await persistence.open(sessionId, 'read')
  try {
    const { events } = await handle.read()
    const lastTurn = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    let values
    try {
      values = projections?.restore?.({}, events, 0, handle.header, handle.inheritedEventCount)?.snapshot?.values
    } catch {
      // A projection failure doesn't invalidate the observed turn state.
    }
    return { running: lastTurn?.type === 'turn/start', values }
  } finally {
    await handle.close()
  }
}
