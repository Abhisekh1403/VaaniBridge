from __future__ import annotations

import os
from dataclasses import dataclass
from functools import lru_cache

from dotenv import find_dotenv, load_dotenv

# Walk up from the working directory so a .env at the repo root is found too.
load_dotenv(find_dotenv(usecwd=True))

AGENT_NAME = "vaanibridge-interpreter"
DATA_TOPIC = "vb"

# Each choice pairs a Deepgram Aura-2 English voice with a Cartesia Hindi voice.
# English translations are spoken by the Aura voice. Hindi translations are spoken by
# the Cartesia voice; if Cartesia fails or is out of credit, the Hindi is romanized and
# the Aura voice reads it instead.
# Scores: round-trip intelligibility of Hindi (synthesize -> Deepgram nova-3 hi ->
# character similarity). Cartesia reads Devanagari (0.88 for all six voices tried);
# Aura reads romanized Hindi (0.70-0.80).
VOICES: dict[str, dict[str, str | float]] = {
    "aura-2-apollo-en": {"label": "Apollo", "gender": "male", "hinglish": 0.80,
                         "hindi_voice": "910fb75e-1d20-4840-ac63-ac6b26a71bdc", "hindi_label": "Dev"},
    "aura-2-helena-en": {"label": "Helena", "gender": "female", "hinglish": 0.73,
                         "hindi_voice": "a81fccdc-5595-4dfc-ae76-4de6a515b8a2", "hindi_label": "Meera"},
    "aura-2-orion-en": {"label": "Orion", "gender": "male", "hinglish": 0.72,
                        "hindi_voice": "4877b818-c7fe-4c89-b1cf-eadf8e23da72", "hindi_label": "Rohan"},
    "aura-2-asteria-en": {"label": "Asteria", "gender": "female", "hinglish": 0.70,
                          "hindi_voice": "0f14d8cb-f039-41fe-a813-a9b4bee7eed8", "hindi_label": "Nisha"},
}
DEFAULT_VOICE = "aura-2-apollo-en"


def _env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or "").strip().strip('"').strip("'") or default


def _env_float(name: str, default: float, lo: float, hi: float) -> float:
    try:
        return min(hi, max(lo, float(_env(name, str(default)))))
    except ValueError:
        return default


@dataclass(frozen=True)
class Settings:
    port: int
    deepgram_api_key: str
    deepgram_stt_model: str
    deepgram_tts_voice: str
    cartesia_api_key: str
    cartesia_model: str
    groq_api_key: str
    groq_model: str
    groq_fallback_model: str
    livekit_url: str
    livekit_api_key: str
    livekit_api_secret: str
    endpointing_delay: float
    vad_min_silence: float

    @property
    def livekit_ready(self) -> bool:
        return bool(self.livekit_url and self.livekit_api_key and self.livekit_api_secret)

    def missing(self) -> list[str]:
        names = {
            "DEEPGRAM_API_KEY": self.deepgram_api_key,
            "CARTESIA_API_KEY": self.cartesia_api_key,
            "GROQ_API_KEY": self.groq_api_key,
            "LIVEKIT_URL": self.livekit_url,
            "LIVEKIT_API_KEY": self.livekit_api_key,
            "LIVEKIT_API_SECRET": self.livekit_api_secret,
        }
        return [k for k, v in names.items() if not v]


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    voice = _env("DEEPGRAM_TTS_VOICE", DEFAULT_VOICE)
    try:
        port = int(_env("PORT", "3000"))
    except ValueError:
        port = 3000
    return Settings(
        port=port,
        deepgram_api_key=_env("DEEPGRAM_API_KEY"),
        deepgram_stt_model=_env("DEEPGRAM_STT_MODEL", "nova-3"),
        deepgram_tts_voice=voice,
        cartesia_api_key=_env("CARTESIA_API_KEY"),
        cartesia_model=_env("CARTESIA_TTS_MODEL", "sonic-3"),
        groq_api_key=_env("GROQ_API_KEY"),
        groq_model=_env("GROQ_MODEL", "qwen/qwen3.8-27b"),
        groq_fallback_model=_env("GROQ_FALLBACK_MODEL", "openai/gpt-oss-120b"),
        livekit_url=_env("LIVEKIT_URL"),
        livekit_api_key=_env("LIVEKIT_API_KEY"),
        livekit_api_secret=_env("LIVEKIT_API_SECRET"),
        endpointing_delay=_env_float("ENDPOINTING_DELAY", 0.4, 0.1, 2.0),
        vad_min_silence=_env_float("VAD_MIN_SILENCE", 0.35, 0.1, 1.5),
    )
