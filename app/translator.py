from __future__ import annotations

import json
import re
import time
from collections import deque
from collections.abc import AsyncIterator, Callable
from typing import Any

import aiohttp

from app.config import Settings
from app import quota

GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"

HI_TO_EN = "hi>en"
EN_TO_HI = "en>hi"

PROMPTS = {
    HI_TO_EN: (
        "You are a live interpreter. Translate what the speaker says in Hindi or Hinglish "
        "into natural spoken English. Keep names, numbers and meaning exact and keep the "
        "speaker's tone. Reply with the English translation only: no quotes, notes or "
        "explanations. If the input is already English, repeat it cleaned up."
    ),
    EN_TO_HI: (
        "You are a live interpreter. Translate what the speaker says in English into "
        "natural, everyday spoken Hindi written in Devanagari, the way people in India "
        "actually talk. English words Indians normally use (office, meeting, phone) may stay, "
        "but write them in Devanagari too (ऑफिस, मीटिंग, फ़ोन). Keep names and numbers exact. "
        "Reply with the Hindi translation only: no Roman script, quotes, notes or explanations."
    ),
}

_DEVANAGARI = re.compile(r"[ऀ-ॿ]")
_LATIN_WORD = re.compile(r"[A-Za-z']+")
# Common romanized Hindi words, for when the recognizer writes Hindi in Latin letters.
_HINDI_ROMAN = set(
    """hai hain ho hoon hun tha thi the nahi nahin kya kyun kaise kab kahan kaun mera meri mere
    tera teri tum aap hum main mai mujhe tujhe humein unko usko yeh ye woh wo voh aur bhi bahut
    accha acha theek thik haan ji kar karo karna kiya raha rahi rahe gaya gayi jayega chahiye
    abhi kal aaj subah shaam raat baje wala wali kuch sab sabse kitna kitne liye se ko ka ki ke
    mein par pe tak lekin agar toh to bas zara dekho chalo achha""".split()
)


def detect_direction(text: str, stt_language: str | None = None) -> str:
    if _DEVANAGARI.search(text):
        return HI_TO_EN
    lang = (stt_language or "").lower()
    if lang.startswith("hi"):
        return HI_TO_EN
    words = [w.lower() for w in _LATIN_WORD.findall(text)]
    if words:
        hindi = sum(1 for w in words if w in _HINDI_ROMAN)
        if hindi / len(words) >= 0.3:
            return HI_TO_EN
    return EN_TO_HI


class TranslationError(Exception):
    def __init__(self, alert: dict[str, Any]):
        super().__init__(alert["message"])
        self.alert = alert


class GroqTranslator:
    """One per session: keeps a little context and remembers which models are rate-limited."""

    def __init__(self, settings: Settings, on_alert: Callable[[dict[str, Any]], None]):
        self._s = settings
        self._on_alert = on_alert
        self._http: aiohttp.ClientSession | None = None
        self._blocked_until: dict[str, float] = {}
        self._history: deque[tuple[str, str, str]] = deque(maxlen=3)  # (direction, source, target)
        self._last_low_warning = 0.0
        self.last_model = settings.groq_model

    async def aclose(self) -> None:
        if self._http is not None:
            await self._http.close()

    def _session(self) -> aiohttp.ClientSession:
        if self._http is None or self._http.closed:
            self._http = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=30, sock_read=15))
        return self._http

    def _models(self) -> list[str]:
        now = time.time()
        models = [m for m in (self._s.groq_model, self._s.groq_fallback_model) if m]
        usable = [m for m in dict.fromkeys(models) if self._blocked_until.get(m, 0) <= now]
        return usable or list(dict.fromkeys(models))[-1:]

    @staticmethod
    def _model_params(model: str) -> dict[str, Any]:
        # Both current Groq chat families reason by default; reasoning only adds latency here.
        if model.startswith("openai/gpt-oss"):
            return {"reasoning_effort": "low", "include_reasoning": False}
        if "qwen3" in model:
            return {"reasoning_effort": "none"}
        return {}

    def _messages(self, text: str, direction: str) -> list[dict[str, str]]:
        msgs = [{"role": "system", "content": PROMPTS[direction]}]
        for d, src, dst in self._history:
            if d == direction:
                msgs += [{"role": "user", "content": src}, {"role": "assistant", "content": dst}]
        msgs.append({"role": "user", "content": text})
        return msgs

    async def stream(self, text: str, direction: str) -> AsyncIterator[str]:
        if not self._s.groq_api_key:
            raise TranslationError(quota.alert(quota.GROQ, "error", "GROQ_API_KEY is missing.",
                                               "Create a free key at console.groq.com and add it to .env.",
                                               "missing"))
        last_alert: dict[str, Any] | None = None
        for model in self._models():
            payload = {
                "model": model,
                "messages": self._messages(text, direction),
                "temperature": 0.2,
                "max_tokens": 400,
                "stream": True,
                **self._model_params(model),
            }
            headers = {"Authorization": f"Bearer {self._s.groq_api_key}"}
            try:
                async with self._session().post(GROQ_URL, json=payload, headers=headers) as resp:
                    if resp.status != 200:
                        body = await resp.text()
                        last_alert = quota.groq_alert(resp.status, body, model)
                        if resp.status == 429:
                            retry = resp.headers.get("retry-after")
                            wait = float(retry) if retry and retry.replace(".", "", 1).isdigit() else 60.0
                            self._blocked_until[model] = time.time() + wait
                            self._on_alert(last_alert)
                            continue
                        if resp.status in (498, 500, 502, 503):
                            self._on_alert(last_alert)
                            continue
                        raise TranslationError(last_alert)

                    low = quota.groq_headroom(resp.headers, model)
                    if low and time.time() - self._last_low_warning > 60:
                        self._last_low_warning = time.time()
                        self._on_alert(low)

                    self.last_model = model
                    pieces: list[str] = []
                    async for raw in resp.content:
                        line = raw.decode("utf-8", "ignore").strip()
                        if not line.startswith("data:"):
                            continue
                        data = line[5:].strip()
                        if data == "[DONE]":
                            break
                        try:
                            chunk = json.loads(data)
                        except ValueError:
                            continue
                        if chunk.get("error"):
                            raise TranslationError(quota.groq_alert(500, json.dumps(chunk), model))
                        choices = chunk.get("choices") or [{}]
                        delta = (choices[0].get("delta") or {}).get("content")
                        if delta:
                            pieces.append(delta)
                            yield delta
                    self._history.append((direction, text, "".join(pieces).strip()))
                    return
            except aiohttp.ClientError as exc:
                last_alert = quota.alert(quota.GROQ, "warning", f"Couldn't reach Groq ({exc.__class__.__name__}).",
                                         "Check your internet connection.", "connection")
                self._on_alert(last_alert)
                continue
        raise TranslationError(last_alert or quota.alert(quota.GROQ, "error", "Translation failed.", "", None))
