import { useCallback, useEffect, useRef, useState } from 'react'

type MessageId = string | number
type Playback = { id: MessageId; status: 'running' | 'error' }

// The system speech queue belongs to the window, including other open chat panels.
let stopActiveSpeech: (() => void) | undefined

export function useMessageSpeech(messages: readonly { id: MessageId }[]) {
  const [voice, setVoice] = useState<SpeechSynthesisVoice>()
  const [playback, setPlayback] = useState<Playback>()
  const current = useRef<{ id: MessageId; utterance: SpeechSynthesisUtterance } | undefined>(undefined)

  const stop = useCallback(() => {
    if (!current.current) return
    const { utterance } = current.current
    current.current = undefined
    utterance.onend = null
    utterance.onerror = null
    stopActiveSpeech = undefined
    window.speechSynthesis.cancel()
    setPlayback(undefined)
  }, [])

  useEffect(() => {
    const synth = window.speechSynthesis
    if (!synth || !window.SpeechSynthesisUtterance) return
    function refresh() {
      const local = synth.getVoices().filter(item => item.localService)
      const language = document.documentElement.lang.split('-')[0] || navigator.language.split('-')[0]
      setVoice(local.find(item => item.lang.split('-')[0] === language) ?? local.find(item => item.default) ?? local[0])
    }
    function visibilityChanged() { if (document.hidden) stop() }
    refresh()
    synth.addEventListener('voiceschanged', refresh)
    document.addEventListener('visibilitychange', visibilityChanged)
    window.addEventListener('pagehide', stop)
    return () => {
      synth.removeEventListener('voiceschanged', refresh)
      document.removeEventListener('visibilitychange', visibilityChanged)
      window.removeEventListener('pagehide', stop)
      stop()
    }
  }, [stop])

  useEffect(() => {
    const active = current.current
    if (active && !messages.some(message => message.id === active.id)) stop()
  }, [messages, stop])

  function toggle(id: MessageId, text: string) {
    if (!voice) return
    const wasPlaying = current.current?.id === id
    stopActiveSpeech?.()
    if (wasPlaying) return
    // Some system voices truncate long utterances. Queue each part after the
    // previous one ends so cancellation never leaves the rest queued.
    const chunks = text.match(/[\s\S]{1,180}(?:[。！？.!?\n]|$)|[\s\S]{1,180}/gu)
    if (!chunks?.length) return
    stopActiveSpeech = stop
    setPlayback({ id, status: 'running' })
    const speak = (index: number) => {
      const utterance = new SpeechSynthesisUtterance(chunks[index])
      utterance.voice = voice
      utterance.lang = voice.lang
      current.current = { id, utterance }
      function finish(failed: boolean) {
        if (current.current?.utterance !== utterance) return
        current.current = undefined
        stopActiveSpeech = undefined
        setPlayback(failed ? { id, status: 'error' } : undefined)
      }
      utterance.onend = () => {
        if (current.current?.utterance !== utterance) return
        if (index + 1 < chunks.length) speak(index + 1)
        else finish(false)
      }
      utterance.onerror = () => finish(true)
      try { window.speechSynthesis.speak(utterance) } catch { finish(true) }
    }
    speak(0)
  }
  return { available: Boolean(voice), playback, toggle }
}
