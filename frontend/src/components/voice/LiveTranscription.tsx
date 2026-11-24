/**
 * Live transcription / recording indicator shown while the patient speaks.
 *
 * Displays a recording indicator with an audio-level visualization while the
 * microphone is active, and the final recognized text once transcription is
 * complete so the patient can confirm it before sending.
 */

import { useVoice } from '../../voice/voiceService'

export function LiveTranscription() {
  const { state } = useVoice()

  if (state.status === 'listening') {
    return (
      <div className="live-transcription live-transcription-listening" role="status" aria-live="polite">
        <span className="live-transcription-label">Listening…</span>
        <span className="mic-visualizer" aria-hidden="true">
          {[1, 2, 3, 4, 5].map((index) => (
            <span
              key={index}
              className="mic-bar"
              style={{
                height: `${Math.max(18, Math.min(100, state.audioLevel * 110 + (index - 3) * 8))}%`,
              }}
            />
          ))}
        </span>
        <span className="live-transcription-hint">Speak now, then tap stop</span>
      </div>
    )
  }

  if (state.status === 'complete' && state.transcription) {
    return (
      <div className="live-transcription live-transcription-complete" role="status" aria-live="polite">
        <span className="live-transcription-label">Transcription</span>
        <span className="live-transcription-text">{state.transcription}</span>
      </div>
    )
  }

  return null
}
