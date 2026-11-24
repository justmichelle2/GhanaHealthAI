/**
 * Microphone button beside the chat input.
 *
 * Uses a clean SVG microphone outline (no emoji) and moves through honest
 * recording states: idle, requesting permission, listening, processing,
 * complete and error. Delegates capture and transcription to the voice
 * service, which uploads audio to the backend Moonshine service.
 */

import { useCallback } from 'react'
import { useVoice } from '../../voice/voiceService'
import { Icon } from '../../components/ui/Icon'

interface MicButtonProps {
  /** Called when a finalized transcription is ready to insert into the draft. */
  onTranscription: (text: string) => void
  /** Disabled when the chat is busy. */
  disabled?: boolean
}

export function MicButton({ onTranscription, disabled = false }: MicButtonProps) {
  const { state, startSTT, stopSTT, cancelSTT } = useVoice()

  const listening = state.status === 'listening'
  const processing = state.status === 'processing'
  const requesting = state.status === 'requesting-permission'
  const hasError = state.status === 'error'

  const canInteract = !disabled && !processing && !requesting

  const start = useCallback(async () => {
    if (listening || processing || disabled) return
    await startSTT(onTranscription)
  }, [listening, processing, disabled, startSTT, onTranscription])

  const handleStop = useCallback(async () => {
    await stopSTT()
  }, [stopSTT])

  const handleCancel = useCallback(async () => {
    await cancelSTT()
  }, [cancelSTT])

  const handleReload = useCallback(() => {
    window.location.reload()
  }, [])

  return (
    <div className="mic-control" role="group" aria-label="Voice input">
      <div className="mic-button-group">
        {listening ? (
          <>
            <button
              className="mic-button mic-button-recording"
              type="button"
              onClick={handleStop}
              disabled={disabled}
              aria-label="Stop recording"
              title="Stop recording"
              aria-pressed="true"
            >
              <span className="mic-icon">
                <Icon name="stop-circle" size={17} label="Stop recording" />
              </span>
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
            </button>
            <button
              className="mic-button mic-button-cancel"
              type="button"
              onClick={handleCancel}
              disabled={disabled}
              aria-label="Cancel recording"
              title="Cancel recording"
            >
              <Icon name="close" size={16} label="Cancel recording" />
            </button>
          </>
        ) : (
          <button
            className="mic-button"
            type="button"
            onClick={start}
            disabled={!canInteract}
            aria-label={state.status === 'complete' ? 'Record again' : 'Start voice input'}
            title={state.status === 'complete' ? 'Record again' : 'Start voice input'}
          >
            <span className="mic-icon">
              <Icon name="mic" size={18} label={state.status === 'complete' ? 'Record again' : 'Start voice input'} />
            </span>
          </button>
        )}
        {requesting && <span className="mic-hint">Requesting microphone permission…</span>}
        {processing && <span className="mic-hint">Processing speech…</span>}
      </div>

      {hasError && state.error && (
        <div className="mic-error-block" role="alert">
          <div className="mic-error-line">
            <Icon name="alert" size={16} />
            <span className="mic-error-text">{state.error.message}</span>
            <button
              className="mic-retry"
              type="button"
              onClick={start}
              disabled={!canInteract}
              aria-label="Try again"
            >
              Try again
            </button>
            {state.error.kind === 'permission' && (
              <button
                className="mic-retry"
                type="button"
                onClick={handleReload}
                aria-label="Reload page"
              >
                Reload page
              </button>
            )}
          </div>
          <p className="mic-error-hint">Grant microphone access in your browser, then refresh this page and click Try again.</p>
          {state.error.detail && (
            <p className="mic-error-detail" aria-label="Technical detail">{state.error.detail}</p>
          )}
        </div>
      )}
      {!hasError && state.error && (
        <p className="mic-error" role="alert">{state.error.message}</p>
      )}
    </div>
  )
}
