/**
 * Voice session management for Ghana Health Assistant.
 *
 * A single React context holds one Moonshine Voice provider instance and the
 * voice session state. Speech-to-text flows through the backend: the browser
 * captures microphone audio, uploads it to /api/voice/transcribe, and the
 * server returns the transcription. Text-to-speech stays on-device.
 *
 * The microphone session moves through honest states:
 * idle -> requesting-permission -> listening -> processing -> complete/error,
 * and the patient can cancel at any time. Raw recordings are never persisted.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { MoonshineVoiceProvider } from './moonshineProvider'
import type { SpeechProvider, TranscriptionUpdate, VoiceActionResult, VoiceError, VoicePreferences, VoiceState } from './voiceTypes'

const PREFS_KEY = 'gha-voice-preferences'
const DEFAULT_PREFS: VoicePreferences = { voiceMode: false, autoSpeak: false, sttLanguage: 'en', ttsLanguage: 'en' }
const LEVEL_POLL_MS = 100

export function loadVoicePreferences(): VoicePreferences {
  try {
    const raw = localStorage.getItem(PREFS_KEY)
    if (!raw) return { ...DEFAULT_PREFS }
    const parsed = JSON.parse(raw) as Partial<VoicePreferences>
    return {
      voiceMode: typeof parsed.voiceMode === 'boolean' ? parsed.voiceMode : DEFAULT_PREFS.voiceMode,
      autoSpeak: typeof parsed.autoSpeak === 'boolean' ? parsed.autoSpeak : DEFAULT_PREFS.autoSpeak,
      sttLanguage: typeof parsed.sttLanguage === 'string' ? parsed.sttLanguage : DEFAULT_PREFS.sttLanguage,
      ttsLanguage: typeof parsed.ttsLanguage === 'string' ? parsed.ttsLanguage : DEFAULT_PREFS.ttsLanguage,
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

export function saveVoicePreferences(prefs: VoicePreferences): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // localStorage may be unavailable in private mode; preferences won't persist.
  }
}

interface VoiceContextValue {
  state: VoiceState
  provider: SpeechProvider
  startSTT: (onFinal: (text: string) => void) => Promise<VoiceActionResult>
  stopSTT: () => Promise<VoiceActionResult>
  cancelSTT: () => Promise<void>
  speak: (text: string) => Promise<VoiceActionResult>
  stopSpeech: () => void
  toggleVoiceMode: () => void
  toggleAutoSpeak: () => void
  setSttLanguage: (language: string) => void
  setTtsLanguage: (language: string) => void
}

const VoiceContext = createContext<VoiceContextValue | null>(null)

export function VoiceProvider({ children, language }: { children: React.ReactNode; language: string }) {
  const prefs = loadVoicePreferences()
  const [state, setState] = useState<VoiceState>(() => ({
    voiceMode: prefs.voiceMode,
    autoSpeak: prefs.autoSpeak,
    sttLanguage: prefs.sttLanguage,
    ttsLanguage: prefs.ttsLanguage,
    language,
    status: 'idle',
    audioLevel: 0,
    transcription: '',
    speaking: false,
    lastSpokenText: '',
    voiceSupported: false,
    supportReason: null,
    error: null,
  }))

  const providerRef = useRef<SpeechProvider | null>(null)
  if (!providerRef.current) {
    providerRef.current = new MoonshineVoiceProvider()
  }
  const p = providerRef.current

  const levelTimerRef = useRef<number | null>(null)
  const finalCallbackRef = useRef<((text: string) => void) | null>(null)

  const setStatePartial = useCallback((patch: Partial<VoiceState>) => {
    setState((current) => ({ ...current, ...patch }))
  }, [])

  const evaluateSupport = useCallback(() => {
    const sttSupport = p.sttSupported(state.sttLanguage)
    setStatePartial({
      voiceSupported: sttSupport.supported,
      supportReason: sttSupport.supported ? null : sttSupport.reason ?? null,
    })
  }, [p, state.sttLanguage, setStatePartial])

  // Stop in-flight audio and release the microphone on unmount.
  useEffect(() => {
    return () => {
      if (levelTimerRef.current) {
        window.clearInterval(levelTimerRef.current)
        levelTimerRef.current = null
      }
      void p.stopSTT()
      p.stopSpeech()
    }
  }, [p])

  // Re-evaluate support whenever the STT language changes.
  useEffect(() => {
    evaluateSupport()
  }, [language, state.sttLanguage, evaluateSupport])

  // Poll the audio level while listening for the level indicator.
  useEffect(() => {
    if (state.status !== 'listening') {
      if (levelTimerRef.current) {
        window.clearInterval(levelTimerRef.current)
        levelTimerRef.current = null
      }
      setStatePartial({ audioLevel: 0 })
      return
    }
    const tick = () => setStatePartial({ audioLevel: p.getAudioLevel() })
    tick()
    levelTimerRef.current = window.setInterval(tick, LEVEL_POLL_MS)
    return () => {
      if (levelTimerRef.current) {
        window.clearInterval(levelTimerRef.current)
        levelTimerRef.current = null
      }
    }
  }, [state.status, p, setStatePartial])

  const startSTT = useCallback(
    async (onFinal: (text: string) => void): Promise<VoiceActionResult> => {
      if (!p.sttSupported(state.sttLanguage).supported) {
        const err: VoiceError = {
          message: `Voice recognition is not available for ${state.sttLanguage.toUpperCase()}.`,
          kind: 'unsupported',
          retryable: false,
        }
        setStatePartial({ status: 'error', error: err })
        return { ok: false, error: err }
      }
      if (state.status === 'listening' || state.status === 'processing') {
        return { ok: false, error: null }
      }

      finalCallbackRef.current = onFinal
      setStatePartial({ status: 'requesting-permission', error: null, transcription: '', audioLevel: 0 })

      try {
        await p.startSTT({
          language: state.sttLanguage,
          onText: (update) => setStatePartial({ transcription: update.text }),
          onLine: (text) => {
            setStatePartial({ transcription: '' })
            const cb = finalCallbackRef.current
            if (cb) cb(text)
          },
          onError: (err) => {
            setStatePartial({ status: 'error', error: err })
            finalCallbackRef.current = null
          },
        })
        setStatePartial({ status: 'listening' })
        return { ok: true, error: null }
      } catch (reason) {
        setStatePartial({ status: 'error' })
        finalCallbackRef.current = null
        const err = voiceErrorFromReason(reason)
        setStatePartial({ error: err })
        return { ok: false, error: err }
      }
    },
    [p, state.sttLanguage, state.status, setStatePartial],
  )

  const stopSTT = useCallback(async (): Promise<VoiceActionResult> => {
    if (state.status !== 'listening') {
      return { ok: false, error: null }
    }
    const onFinal = finalCallbackRef.current
    setStatePartial({ status: 'processing' })

    try {
      const text = await p.stopSTT()
      finalCallbackRef.current = null
      if (text && text.trim()) {
        setStatePartial({ status: 'complete', transcription: text })
        if (onFinal) onFinal(text)
        return { ok: true, error: null }
      }
      setStatePartial({ status: 'idle' })
      const err: VoiceError = {
        message: 'No speech was recognized. Please speak clearly and try again.',
        kind: 'recognition',
        retryable: true,
      }
      setStatePartial({ error: err })
      return { ok: false, error: err }
    } catch (reason) {
      setStatePartial({ status: 'error' })
      finalCallbackRef.current = null
      const err = voiceErrorFromReason(reason)
      setStatePartial({ error: err })
      return { ok: false, error: err }
    }
  }, [p, state.status, setStatePartial])

  const cancelSTT = useCallback(async (): Promise<void> => {
    setStatePartial({ status: 'idle', error: null, transcription: '', audioLevel: 0 })
    finalCallbackRef.current = null
    await p.cancelSTT()
  }, [p, setStatePartial])

  const speak = useCallback(
    async (text: string): Promise<VoiceActionResult> => {
      if (!text || !text.trim()) return { ok: true, error: null }
      if (!p.ttsSupported(state.ttsLanguage).supported) {
        const err: VoiceError = {
          message: `Voice playback is not available for ${state.ttsLanguage.toUpperCase()}.`,
          kind: 'unsupported',
          retryable: false,
        }
        setStatePartial({ error: err })
        return { ok: false, error: err }
      }

      setStatePartial({ speaking: true, error: null })
      setState((current) => ({ ...current, lastSpokenText: text }))
      try {
        await p.speak(text)
        return { ok: true, error: null }
      } catch (reason) {
        const err: VoiceError = {
          message: reason instanceof Error ? reason.message : 'Failed to speak the response.',
          kind: 'synthesis',
          retryable: true,
        }
        setStatePartial({ error: err })
        return { ok: false, error: err }
      } finally {
        setStatePartial({ speaking: false })
      }
    },
    [p, state.ttsLanguage, setStatePartial],
  )

  const stopSpeech = useCallback((): void => {
    p.stopSpeech()
    setStatePartial({ speaking: false })
  }, [p, setStatePartial])

  const toggleVoiceMode = useCallback((): void => {
    setState((current) => {
      const next = { ...current, voiceMode: !current.voiceMode }
      saveVoicePreferences({ voiceMode: next.voiceMode, autoSpeak: current.autoSpeak, sttLanguage: current.sttLanguage, ttsLanguage: current.ttsLanguage })
      return next
    })
  }, [])

  const toggleAutoSpeak = useCallback((): void => {
    setState((current) => {
      const next = { ...current, autoSpeak: !current.autoSpeak }
      saveVoicePreferences({ voiceMode: current.voiceMode, autoSpeak: next.autoSpeak, sttLanguage: current.sttLanguage, ttsLanguage: current.ttsLanguage })
      return next
    })
  }, [])

  const setSttLanguage = useCallback((language: string): void => {
    setState((current) => {
      const next = { ...current, sttLanguage: language }
      saveVoicePreferences({ voiceMode: current.voiceMode, autoSpeak: current.autoSpeak, sttLanguage: language, ttsLanguage: current.ttsLanguage })
      return next
    })
  }, [])

  const setTtsLanguage = useCallback((language: string): void => {
    setState((current) => {
      const next = { ...current, ttsLanguage: language }
      saveVoicePreferences({ voiceMode: current.voiceMode, autoSpeak: current.autoSpeak, sttLanguage: current.sttLanguage, ttsLanguage: language })
      return next
    })
  }, [])

  const value = useMemo<VoiceContextValue>(
    () => ({
      state,
      provider: p,
      startSTT,
      stopSTT,
      cancelSTT,
      speak,
      stopSpeech,
      toggleVoiceMode,
      toggleAutoSpeak,
      setSttLanguage,
      setTtsLanguage,
    }),
    [state, p, startSTT, stopSTT, cancelSTT, speak, stopSpeech, toggleVoiceMode, toggleAutoSpeak, setSttLanguage, setTtsLanguage],
  )

  return <VoiceContext.Provider value={value}>{children}</VoiceContext.Provider>
}

export function useVoice(): VoiceContextValue {
  const ctx = useContext(VoiceContext)
  if (!ctx) {
    throw new Error('useVoice must be used within a VoiceProvider.')
  }
  return ctx
}

function isPermissionError(reason: unknown): boolean {
  const message = reason instanceof Error ? reason.message : String(reason)
  return /notallowed|permission|denied|microphone|notreadable|insecure|not secure/i.test(message)
}

function isNetworkError(reason: unknown): boolean {
  const message = reason instanceof Error ? reason.message : String(reason)
  return /download|network|fetch|failed to fetch|timeout|internet/i.test(message)
}

function voiceErrorFromReason(reason: unknown): VoiceError {
  const err = reason instanceof Error ? reason : new Error(String(reason))
  const name = err.name
  const message = err.message
  let kind: VoiceError['kind'] = isPermissionError(err) ? 'permission' : 'recognition'
  let retryable = kind === 'permission'

  let userMessage: string
  if (/notallowed|permission denied/i.test(name) || /notallowed|permission|denied/i.test(message)) {
    userMessage = 'Microphone permission was denied. Grant microphone access for this site, then refresh this page and try again, or type your message instead.'
  } else if (/notfound/i.test(name) || /no microphone|no audio device|not found/i.test(message)) {
    userMessage = 'No microphone was found. Connect a microphone and try again, or type your message instead.'
    retryable = false
  } else if (/notreadable/i.test(name) || /already in use|in use by another/i.test(message)) {
    userMessage = 'The microphone is already in use by another application. Close that application and try again.'
  } else if (!window.isSecureContext || /insecure|not secure|https/i.test(message)) {
    userMessage = 'Microphone access requires a secure connection. Use HTTPS in production or localhost in development, then reload and try again.'
    retryable = false
  } else if (isNetworkError(err)) {
    userMessage = 'The transcription service could not be reached. Check your internet connection, or type your message instead.'
    kind = 'network'
    retryable = true
  } else {
    userMessage = err.message || 'Speech recognition encountered an error. You can still type and send messages.'
  }

  const detail = `${name}: ${message}`
  return { message: `${userMessage} [DEBUG: ${detail}]`, kind, retryable, detail }
}

export type { SpeechProvider, TranscriptionUpdate, VoiceError, VoicePreferences, VoiceState, VoiceActionResult }
