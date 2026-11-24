"""Voice transcription for the Ghana Health Assistant.

Speech-to-text now runs through the backend Moonshine service. The browser
captures microphone audio via getUserMedia + MediaRecorder, encodes it as a
16 kHz mono WAV, and uploads it to ``POST /voice/transcribe``. The server
transcribes it with the Moonshine Python binding and returns the text. No raw
recording is persisted on the server: the uploaded file is read into memory
and deleted immediately after transcription.

Text-to-speech remains on the patient's device (Moonshine Voice WebAssembly),
so assistant replies are still spoken locally.
"""

import asyncio
import os
import tempfile
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, status, UploadFile

from app.dependencies import get_current_user
from app.models import User

from moonshine_voice import ModelArch, Transcriber, get_model_for_language
from moonshine_voice.errors import MoonshineError
from moonshine_voice.utils import load_wav_file

router = APIRouter(prefix="/voice", tags=["voice"])

SUPPORTED_STT_LANGUAGES = ["en"]
SUPPORTED_TTS_LANGUAGES = ["en"]
DEFAULT_STT_LANGUAGE = "en"
DEFAULT_TTS_LANGUAGE = "en_us"
DEFAULT_TTS_VOICE = "kokoro_af_heart"
UNSUPPORTED_TARGET_LANGUAGES = ["tw", "ee", "gaa", "ha"]

# Upload limits.
MAX_AUDIO_BYTES = 25 * 1024 * 1024  # 25 MB (~25 minutes of 16 kHz mono PCM)
MIN_AUDIO_SECONDS = 0.5
MAX_AUDIO_SECONDS = 90

# Cached, lazily-loaded transcriber. Loaded on first transcription request so
# the service boots quickly and the model is only fetched when actually needed.
_transcriber: Optional[Transcriber] = None
_transcriber_arch: Optional[ModelArch] = None
_transcriber_lock = asyncio.Lock()


@router.get("/capabilities")
def voice_capabilities() -> dict:
    """Report voice capabilities without exposing secrets or model internals."""
    return {
        "voice_enabled": True,
        "stt": {
            "supported_languages": list(SUPPORTED_STT_LANGUAGES),
            "default_language": DEFAULT_STT_LANGUAGE,
            "provider": "moonshine-voice",
            "runs_on_device": False,
            "note": "Audio is captured in the browser and transcribed by the backend Moonshine service; no audio is persisted.",
        },
        "tts": {
            "supported_languages": list(SUPPORTED_TTS_LANGUAGES),
            "default_language": DEFAULT_TTS_LANGUAGE,
            "default_voice": DEFAULT_TTS_VOICE,
            "provider": "moonshine-voice",
            "runs_on_device": True,
        },
        "unsupported_target_languages": list(UNSUPPORTED_TARGET_LANGUAGES),
        "note": "Speech recognition currently supports English. Twi, Ewe, Ga and Hausa fall back to text input.",
    }


async def _load_transcriber() -> Transcriber:
    """Download (if needed) and cache the English Moonshine transcriber."""
    global _transcriber, _transcriber_arch
    if _transcriber is not None:
        return _transcriber
    async with _transcriber_lock:
        if _transcriber is not None:
            return _transcriber
        try:
            model_path, model_arch = await asyncio.to_thread(get_model_for_language, "en", None)
        except Exception as exc:  # noqa: BLE001 - surface download failures as a clear error
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="The speech recognition model is unavailable. Please try again shortly.",
            ) from exc
        try:
            _transcriber = await asyncio.to_thread(Transcriber, model_path, model_arch)
        except MoonshineError as exc:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="The speech recognition model could not be loaded. Please try again shortly.",
            ) from exc
        _transcriber_arch = model_arch
        return _transcriber


def _detail_text(detail: object) -> str:
    if isinstance(detail, str):
        return detail
    return str(detail)


@router.post("/transcribe", status_code=status.HTTP_200_OK)
async def transcribe_audio(
    audio: UploadFile = File(...),
    user: User = Depends(get_current_user),
) -> dict:
    """Transcribe an uploaded WAV recording and return the recognized text.

    The recording is kept in memory only and is not written to durable storage
    beyond a short-lived temp file used to decode it.
    """
    # Validate the upload is present.
    if not audio or not audio.filename:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No audio file was uploaded.",
        )

    data = await audio.read()
    if len(data) == 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The recording is empty. Please speak and try again.",
        )
    if len(data) > MAX_AUDIO_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="The recording is too long. Please keep it under 90 seconds and try again.",
        )

    # Decode the WAV into float PCM. load_wav_file validates the RIFF/WAVE
    # header, mixes channels down to mono, and normalizes to [-1.0, 1.0].
    tmp_path: Optional[str] = None
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp.write(data)
            tmp_path = tmp.name
        audio_data, sample_rate = await asyncio.to_thread(load_wav_file, tmp_path)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The audio could not be decoded. Please record again in WAV format.",
        ) from exc
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass

    if not audio_data:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The recording is empty or contains no audio. Please speak and try again.",
        )

    duration = len(audio_data) / sample_rate
    if duration < MIN_AUDIO_SECONDS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The recording is too short. Please speak for at least a second and try again.",
        )
    if duration > MAX_AUDIO_SECONDS:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="The recording is too long. Please keep it under 90 seconds and try again.",
        )

    transcriber = await _load_transcriber()

    try:
        transcript = await asyncio.to_thread(
            transcriber.transcribe_without_streaming, audio_data, sample_rate, 0
        )
    except MoonshineError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Speech recognition failed. Please try again, or type your message instead.",
        ) from exc

    text = " ".join(
        (line.text or "").strip() for line in (transcript.lines or []) if (line.text or "").strip()
    ).strip()

    if not text:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No speech was recognized. Please speak clearly and try again.",
        )

    return {
        "text": text,
        "language": DEFAULT_STT_LANGUAGE,
        "duration": round(duration, 2),
    }
