import { useEffect, useRef } from 'react'

export type PollingOptions = {
  /** 轮询间隔（毫秒） */
  interval: number
  /** 为 false 时暂停轮询 */
  enabled?: boolean
  /** 页面隐藏时暂停，重新可见后立即刷新一次 */
  pauseWhenHidden?: boolean
  /** 失败退避倍数：连续失败时按此倍数延长间隔，成功后恢复；默认 1（不退避） */
  backoff?: number
  /** 任务抛错时的回调（默认静默，与手写轮询行为一致） */
  onError?: (error: unknown) => void
  /** 挂载后是否立即执行一次，默认 true */
  immediate?: boolean
  /** 变化时取消当前计时并立即重新执行一次（用于操作后强制刷新） */
  restartKey?: unknown
}

/**
 * 统一轮询 hook：替代散落各处的手写 active flag + setTimeout 循环。
 * 任务通过 ref 引用，任务闭包变化不会重置计时器；间隔扣除执行耗时以避免漂移。
 */
export function usePolling(task: (signal: AbortSignal) => Promise<void>, { interval, enabled = true, pauseWhenHidden = false,
  backoff = 1, onError, immediate = true, restartKey }: PollingOptions) {
  const taskRef = useRef(task)
  taskRef.current = task
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const restartKeyRef = useRef(restartKey)
  useEffect(() => {
    if (!enabled) return
    const restart = !Object.is(restartKey, restartKeyRef.current)
    restartKeyRef.current = restartKey
    let current: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let delay = interval
    async function poll() {
      if (pauseWhenHidden && document.hidden) return
      const request = current = new AbortController()
      const startedAt = Date.now()
      let failed = false
      try { await taskRef.current(request.signal) }
      catch (error) { failed = true; if (!request.signal.aborted) onErrorRef.current?.(error) }
      if (request.signal.aborted) return
      delay = failed ? Math.min(delay * backoff, interval * 64) : interval
      timer = setTimeout(poll, Math.max(250, delay - (Date.now() - startedAt)))
    }
    if (immediate || restart) void poll()
    else timer = setTimeout(poll, interval)
    function onVisibility() {
      current?.abort()
      clearTimeout(timer)
      if (!document.hidden) void poll()
    }
    if (pauseWhenHidden) document.addEventListener('visibilitychange', onVisibility)
    return () => {
      current?.abort()
      clearTimeout(timer)
      if (pauseWhenHidden) document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [enabled, interval, backoff, immediate, pauseWhenHidden, restartKey])
}
