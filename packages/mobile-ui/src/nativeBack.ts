import { useEffect, useRef } from 'react'

// Android asks the visible overlay first, then the detail route and its parent.
export function useNativeBack(layer: 'popup' | 'overlay' | 'detail' | 'list' | 'page', enabled: boolean, close: () => void) {
  const callback = useRef(close)
  callback.current = close
  useEffect(() => {
    if (!enabled) return
    const type = 'vacp-back-' + layer
    const handle = (event: Event) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      callback.current()
    }
    window.addEventListener(type, handle)
    return () => window.removeEventListener(type, handle)
  }, [enabled, layer])
}
