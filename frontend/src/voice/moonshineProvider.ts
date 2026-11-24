/**
 * Moonshine Voice provider for Ghana Health Assistant.
 *
 * Speech-to-text runs through the backend Moonshine service: the browser
 * captures microphone audio via getUserMedia + MediaRecorder, encodes it as a
 * 16 kHz mono WAV, uploads it to /api/voice/transcribe, and the Python
 * backend returns the transcription. No raw recording is persisted on the
 * server or in the browser beyond the in-memory upload payload.
 *
 * Text-to-speech remains on-device via the Moonshine Voice WebAssembly
 * binding (loaded from the CDN), so assistant replies are still spoken
 * locally without uploading text.
 */

import type { TextToSpeech } from '@moonshine-ai/moonshine-wasm'
import type { LanguageSupport, SpeechProvider, TranscriptionUpdate, VoiceError } from './voiceTypes'

const CDN_URL = 'https://cdn.jsdelivr.net/npm/@moonshine-ai/moonshine-wasm@0.1.6/dist/index.js'
const STT_LANGUAGE = 'en'
const TTS_LANGUAGE = 'en_us'
const TTS_VOICE = 'kokoro_af_heart'

const API = (import.meta.env.VITE_API_BASE_URL || '/api').replace(/\/$/, '')
const TARGET_SAMPLE_RATE = 16000
const MIN_RECORDING_SECONDS = 0.3
const MAX_RECORDING_SECONDS = 90

type MoonshineModule = typeof import('@moonshine-ai/moonshine-wasm')

let moonshineModule: MoonshineModule | null = null

async function loadMoonshineBrowser(): Promise<MoonshineModule> {
  if (!moonshineModule) {
    moonshineModule = (await import(CDN_URL)) as MoonshineModule
  }
  return moonshineModule
}

function csrfToken(): string {
  const token = document.cookie.split('; ').find((cookie) => cookie.startsWith('gha_csrf='))
  return token ? decodeURIComponent(token.slice('gha_csrf='.length)) : ''
}

function voiceError(message: string, kind: VoiceError['kind'], retryable: boolean): VoiceError {
  return { message, kind, retryable }
}

function isNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /download|network|fetch|failed to fetch|timeout|internet/i.test(message)
}

function ttsErrorToVoiceError(error: unknown): VoiceError {
  const err = error instanceof Error ? error : new Error(String(error))
  const kind = isNetworkError(err) ? 'network' : 'recognition'
  return voiceError(
    kind === 'network'
      ? 'The voice model could not be downloaded. Check your internet connection, or type your message instead.'
      : 'Speech playback encountered an error.',
    kind,
    kind === 'network',
  )
}

/* ------------------------------------------------------------------ Audio */

/** Resample Float32 PCM from `fromRate` to `toRate` using linear interpolation. */
function resample(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return samples
  const ratio = fromRate / toRate
  const length = Math.max(1, Math.round(samples.length / ratio))
  const result = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    const src = i * ratio
    const idx = Math.floor(src)
    const frac = src - idx
    if (idx + 1 < samples.length) {
      result[i] = samples[idx] * (1 - frac) + samples[idx + 1] * frac
    } else {
      result[i] = samples[idx]
    }
  }
  return result
}

/** Convert Float32 samples in [-1, 1] to Int16 PCM. */
function toInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    out[i] = s < 0 ? s * 32768 : s * 32767
  }
  return out
}

function writeString(view: DataView, offset: number, value: string): void {
  for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
}

/** Encode Int16 mono PCM as a WAV blob. */
function createWavBlob(samples: Int16Array, sampleRate: number): Blob {
  const bytesPerSample = 2
  const numChannels = 1
  const blockAlign = numChannels * bytesPerSample
  const byteRate = sampleRate * blockAlign
  const dataSize = samples.length * bytesPerSample
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  writeString(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeString(view, 8, 'WAVE')
  writeString(view, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true)
  writeString(view, 36, 'data')
  view.setUint32(40, dataSize, true)

  for (let i = 0; i < samples.length; i++) {
    view.setInt16(44 + i * 2, samples[i], true)
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

/* ------------------------------------------------------------------ Provider */

export class MoonshineVoiceProvider implements SpeechProvider {
  private tts?: InstanceType<typeof TextToSpeech>
  private lastSpokenText = ''
  private lineListeners = new Set<(text: string) => void>()
  private errorListeners = new Set<(error: VoiceError) => void>()

  private stream?: MediaStream
  private recorder?: MediaRecorder
  private audioContext?: AudioContext
  private analyser?: AnalyserNode
  private chunks: Blob[] = []
  private levelInterval: number | null = null
  private audioLevel = 0

  sttSupported(language: string): LanguageSupport {
    if (language === STT_LANGUAGE) {
      return { supported: true, language: STT_LANGUAGE }
    }
    return {
      supported: false,
      language,
      reason: `Speech recognition is not available for "${language.toUpperCase()}". Voice input currently supports English; ${language.toUpperCase()} transcription falls back to text input.`,
    }
  }

  ttsSupported(language: string): LanguageSupport {
    if (language === STT_LANGUAGE) {
      return { supported: true, language: TTS_LANGUAGE }
    }
    return {
      supported: false,
      language,
      reason: `Speech playback is not available for "${language.toUpperCase()}". Moonshine Voice supports English only; ${language.toUpperCase()} responses fall back to text.`,
    }
  }

  supportedSttLanguages(): string[] {
    return [STT_LANGUAGE]
  }

  supportedTtsLanguages(): string[] {
    return [STT_LANGUAGE]
  }

  isListening(): boolean {
    return this.recorder?.state === 'recording'
  }

  isSpeaking(): boolean {
    return this.tts?.isTalking ?? false
  }

  getAudioLevel(): number {
    return this.audioLevel
  }

  private ttsError(error: unknown): void {
    const vErr = ttsErrorToVoiceError(error)
    this.errorListeners.forEach((cb) => cb(vErr))
  }

  private startLevelPolling(): void {
    this.clearLevelPolling()
    const analyser = this.analyser
    if (!analyser) return
    this.levelInterval = window.setInterval(() => {
      const data = new Uint8Array(analyser.frequencyBinCount)
      analyser.getByteFrequencyData(data)
      let max = 0
      for (let i = 0; i < data.length; i++) if (data[i] > max) max = data[i]
      this.audioLevel = max / 255
    }, 100)
  }

  private clearLevelPolling(): void {
    if (this.levelInterval !== null) {
      window.clearInterval(this.levelInterval)
      this.levelInterval = null
    }
    this.audioLevel = 0
  }

  async startSTT(opts: {
    language: string
    onText: (update: TranscriptionUpdate) => void
    onLine: (text: string) => void
    onError: (error: VoiceError) => void
  }): Promise<void> {
    const support = this.sttSupported(opts.language)
    if (!support.supported) {
      const err = voiceError(support.reason ?? 'Voice recognition unavailable for this language.', 'unsupported', false)
      opts.onError(err)
      return
    }

    this.lineListeners.add(opts.onLine)
    this.errorListeners.add(opts.onError)

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true })

      const AudioContext = window.AudioContext
      if (!AudioContext) {
        throw new Error('Your browser does not support the Web Audio API.')
      }
      const ctx = new AudioContext()
      if (ctx.state === 'suspended') {
        await ctx.resume()
      }
      this.audioContext = ctx

      this.analyser = ctx.createAnalyser()
      this.analyser.fftSize = 256
      const source = ctx.createMediaStreamSource(this.stream)
      source.connect(this.analyser)

      this.chunks = []
      const mimeType =
        MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : MediaRecorder.isTypeSupported('audio/wav')
          ? 'audio/wav'
          : undefined
      this.recorder = new MediaRecorder(this.stream, mimeType ? { mimeType } : undefined)
      this.recorder.ondataavailable = (event) => {
        if (event.data && event.data.size) this.chunks.push(event.data)
      }
      this.startLevelPolling()
      this.recorder.start()
    } catch (error) {
      this.clearLevelPolling()
      throw error
    }
  }

  async stopSTT(): Promise<string | null> {
    const recorder = this.recorder
    const stream = this.stream
    if (!recorder || !stream) return null

    const stopped = new Promise<void>((resolve) => {
      const handler = () => {
        recorder.removeEventListener('stop', handler)
        resolve()
      }
      recorder.addEventListener('stop', handler)
    })
    recorder.stop()
    await stopped

    const audioContext = this.audioContext
    stream.getTracks().forEach((track) => track.stop())
    this.clearLevelPolling()
    this.stream = undefined
    this.recorder = undefined

    if (this.chunks.length === 0) {
      if (audioContext) await audioContext.close()
      this.audioContext = undefined
      this.chunks = []
      return null
    }

    if (!audioContext) {
      this.chunks = []
      return null
    }

    const blob = new Blob(this.chunks, { type: undefined })
    this.chunks = []
    const arrayBuffer = await blob.arrayBuffer()
    let audioBuffer: AudioBuffer
    try {
      audioBuffer = await audioContext.decodeAudioData(arrayBuffer)
    } finally {
      await audioContext.close()
    }
    this.audioContext = undefined

    let pcm = audioBuffer.getChannelData(0)
    if (audioBuffer.sampleRate !== TARGET_SAMPLE_RATE) {
      pcm = resample(pcm, audioBuffer.sampleRate, TARGET_SAMPLE_RATE)
    }

    const duration = pcm.length / TARGET_SAMPLE_RATE
    if (!isFinite(duration) || duration < MIN_RECORDING_SECONDS) {
      throw voiceError(
        'The recording is too short or empty. Please speak for at least a second and try again.',
        'recognition',
        true,
      )
    }
    if (duration > MAX_RECORDING_SECONDS) {
      throw voiceError(
        'The recording is too long. Please keep it under 90 seconds and try again.',
        'recognition',
        false,
      )
    }

    const wavBlob = createWavBlob(toInt16(pcm), TARGET_SAMPLE_RATE)

    const formData = new FormData()
    formData.append('audio', wavBlob, 'recording.wav')

    const headers: Record<string, string> = {}
    const csrf = csrfToken()
    if (csrf) headers['X-CSRF-Token'] = csrf

    let response: Response
    try {
      response = await fetch(`${API}/voice/transcribe`, {
        method: 'POST',
        headers,
        body: formData,
        credentials: 'include',
      })
    } catch {
      throw voiceError(
        'The transcription service could not be reached. Check your internet connection, or type your message instead.',
        'network',
        true,
      )
    }

    let body: { text?: string; detail?: unknown } | null = null
    try {
      body = (await response.json()) as { text?: string; detail?: unknown } | null
    } catch {
      // Ignore malformed error bodies.
    }

    if (!response.ok) {
      const detail = body?.detail
      const detailText = typeof detail === 'string' ? detail : String(detail ?? '')
      if (response.status === 413 || /too long/i.test(detailText)) {
        throw voiceError(
          'The recording is too long. Please keep it under 90 seconds and try again.',
          'recognition',
          false,
        )
      }
      if (/too short|empty/i.test(detailText)) {
        throw voiceError(
          'The recording is too short or empty. Please speak for at least a second and try again.',
          'recognition',
          true,
        )
      }
      if (/no speech|could not be recognized|could not transcribe/i.test(detailText)) {
        throw voiceError(
          'No speech was recognized. Please speak clearly and try again.',
          'recognition',
          true,
        )
      }
      if (response.status === 401) {
        throw voiceError(
          'Your session has expired. Please sign in again to use voice input.',
          'recognition',
          false,
        )
      }
      if (response.status === 503 || /model|unavailable/i.test(detailText)) {
        throw voiceError(
          'The transcription service is temporarily unavailable. Please try again shortly, or type your message instead.',
          'network',
          true,
        )
      }
      throw voiceError(
        detailText || 'Speech recognition failed. You can still type and send messages.',
        'recognition',
        true,
      )
    }

    const transcript = typeof body?.text === 'string' ? body.text.trim() : ''
    if (!transcript) {
      throw voiceError(
        'No speech was recognized. Please speak clearly and try again.',
        'recognition',
        true,
      )
    }
    return transcript
  }

  async cancelSTT(): Promise<void> {
    const recorder = this.recorder
    const stream = this.stream
    if (recorder) {
      try {
        const stopped = new Promise<void>((resolve) => {
          const handler = () => {
            recorder.removeEventListener('stop', handler)
            resolve()
          }
          recorder.addEventListener('stop', handler)
        })
        recorder.stop()
        await stopped
      } catch {
        // Ignore teardown errors.
      }
    }
    stream?.getTracks().forEach((track) => track.stop())
    this.clearLevelPolling()
    if (this.audioContext) {
      try {
        await this.audioContext.close()
      } catch {
        // Ignore.
      }
    }
    this.stream = undefined
    this.recorder = undefined
    this.audioContext = undefined
    this.analyser = undefined
    this.chunks = []
  }

  async speak(text: string): Promise<void> {
    const support = this.ttsSupported(STT_LANGUAGE)
    if (!support.supported) {
      const err = voiceError(support.reason ?? 'Speech playback unavailable for this language.', 'unsupported', false)
      this.errorListeners.forEach((cb) => cb(err))
      return
    }

    if (!text || !text.trim()) return

    try {
      const mod = await loadMoonshineBrowser()
      if (!this.tts) {
        this.tts = new mod.TextToSpeech().language(TTS_LANGUAGE).voice(TTS_VOICE)
        await this.tts.load()
      }
      this.lastSpokenText = text
      await this.tts.say(text)
    } catch (error) {
      this.ttsError(error)
      throw error
    }
  }

  stopSpeech(): void {
    try {
      this.tts?.stop()
    } catch {
      // Ignore teardown errors.
    }
  }

  replayLast(): void {
    if (this.lastSpokenText) {
      void this.speak(this.lastSpokenText)
    }
  }

  getLastSpokenText(): string {
    return this.lastSpokenText
  }

  close(): void {
    this.stopSpeech()
    this.cancelSTT()
    try {
      this.tts?.close()
    } catch {
      // Ignore.
    }
    this.tts = undefined
    this.lastSpokenText = ''
    this.lineListeners.clear()
    this.errorListeners.clear()
  }
}
