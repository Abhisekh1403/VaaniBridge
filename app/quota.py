from __future__ import annotations

import asyncio
import json
import re
import time
from typing import Any

import aiohttp

from app.config import Settings

DEEPGRAM = "Deepgram"
CARTESIA = "Cartesia"
GROQ = "Groq"
LIVEKIT = "LiveKit Cloud"


def alert(service: str, level: str, message: str, hint: str = "", code: int | str | None = None) -> dict[str, Any]:
    return {"service": service, "level": level, "code": code, "message": message, "hint": hint}


def _short(body: str, limit: int = 220) -> str:
    try:
        data = json.loads(body)
        if isinstance(data, dict):
            err = data.get("error")
            if isinstance(err, dict):
                body = err.get("message") or body
            else:
                body = data.get("err_msg") or data.get("message") or data.get("reason") or err or body
    except (ValueError, TypeError):
        pass
    body = re.sub(r"\s+", " ", str(body)).strip()
    return body[:limit]


def deepgram_alert(status: int, body: str = "", what: str = "Deepgram") -> dict[str, Any]:
    detail = _short(body)
    if status == 402:
        return alert(DEEPGRAM, "error", f"{what}: your Deepgram credit is used up.",
                     "Add credit or a card in the Deepgram console under Billing, then restart the session.", 402)
    if status == 401:
        return alert(DEEPGRAM, "error", f"{what}: the Deepgram API key was rejected.",
                     "Check DEEPGRAM_API_KEY in .env.", 401)
    if status == 403:
        return alert(DEEPGRAM, "error", f"{what}: this key isn't allowed to use that model. {detail}",
                     "Create a key with Member access or pick another voice.", 403)
    if status == 429:
        return alert(DEEPGRAM, "warning", f"{what}: too many requests at once. {detail}",
                     "Deepgram limits concurrent streams per project; close other sessions.", 429)
    return alert(DEEPGRAM, "error", f"{what} failed ({status}). {detail}", "", status)


def cartesia_alert(status: int | None, body: str = "") -> dict[str, Any]:
    """Cartesia speaks Hindi; every Cartesia problem falls back to the Deepgram voice."""
    detail = _short(body)
    fallback = "Hindi is being spoken by the Deepgram voice (romanized) until this is fixed."
    text = f"{status or ''} {detail}".lower()
    if status == 402 or "credit" in text or "quota" in text or "payment" in text:
        return alert(CARTESIA, "error", "Cartesia credit is used up, so Hindi can't use the Cartesia voice.",
                     f"{fallback} Top up at play.cartesia.ai > Billing.", 402)
    if status in (401, 403):
        return alert(CARTESIA, "error", "The Cartesia API key was rejected.",
                     f"{fallback} Check CARTESIA_API_KEY in .env.", status)
    if status == 429:
        return alert(CARTESIA, "warning", f"Cartesia rate or concurrency limit reached. {detail}",
                     f"{fallback} It tries Cartesia again in a minute.", 429)
    return alert(CARTESIA, "warning", f"Cartesia voice failed ({status or 'connection'}). {detail}",
                 f"{fallback} It tries Cartesia again in a minute.", status or "connection")


_GROQ_WAIT = re.compile(r"try again in ([0-9hms.]*[0-9hms])", re.I)
_GROQ_BUCKET = re.compile(r"on (requests|tokens) per (minute|day) \((\w+)\)", re.I)


def groq_alert(status: int, body: str = "", model: str = "") -> dict[str, Any]:
    detail = _short(body, 400)
    if status == 429:
        bucket = _GROQ_BUCKET.search(detail)
        wait = _GROQ_WAIT.search(detail)
        what = f"{bucket.group(1)} per {bucket.group(2)}" if bucket else "rate limit"
        when = f" Resets in {wait.group(1)}." if wait else ""
        daily = bool(bucket and bucket.group(2).lower() == "day")
        return alert(GROQ, "error" if daily else "warning",
                     f"Groq free-tier quota reached for {model or 'the model'} ({what}).{when}",
                     "VaaniBridge switches to the fallback model automatically. "
                     "For more quota, upgrade on console.groq.com.", 429)
    if status == 401:
        return alert(GROQ, "error", "The Groq API key was rejected.", "Check GROQ_API_KEY in .env.", 401)
    if status == 404:
        return alert(GROQ, "error", f"Groq model '{model}' isn't available. {detail}",
                     "Set GROQ_MODEL in .env to a model listed on console.groq.com.", 404)
    if status in (498, 503):
        return alert(GROQ, "warning", "Groq is over capacity right now.", "It usually clears in a few seconds.", status)
    return alert(GROQ, "error", f"Groq translation failed ({status}). {detail}", "", status)


def groq_headroom(headers: Any, model: str) -> dict[str, Any] | None:
    """Warn when the daily request budget or the per-minute token budget is nearly gone."""
    def _num(key: str) -> float | None:
        try:
            return float(headers.get(key))
        except (TypeError, ValueError):
            return None

    req_left, req_limit = _num("x-ratelimit-remaining-requests"), _num("x-ratelimit-limit-requests")
    tok_left, tok_limit = _num("x-ratelimit-remaining-tokens"), _num("x-ratelimit-limit-tokens")
    if req_left is not None and req_limit and req_left / req_limit < 0.1:
        return alert(GROQ, "warning",
                     f"Groq: {int(req_left)} of {int(req_limit)} daily requests left for {model}.",
                     f"Resets in {headers.get('x-ratelimit-reset-requests', 'a while')}.", "low-requests")
    if tok_left is not None and tok_limit and tok_left / tok_limit < 0.15:
        return alert(GROQ, "warning",
                     f"Groq: {int(tok_left)} of {int(tok_limit)} tokens left this minute for {model}.",
                     "Speak a little slower; it refills within the minute.", "low-tokens")
    return None


def stt_tts_error_alert(source: str, err: Exception) -> dict[str, Any]:
    """Map an exception raised inside the LiveKit Deepgram plugins."""
    status = getattr(err, "status_code", None)
    body = str(getattr(err, "body", "") or getattr(err, "message", "") or err)
    what = "Speech recognition" if source == "stt" else "Voice"
    if isinstance(status, int) and status > 0:
        return deepgram_alert(status, body, what)
    text = str(err)
    for code in (402, 401, 403, 429):
        if str(code) in text:
            return deepgram_alert(code, text, what)
    return alert(DEEPGRAM, "error", f"{what} lost its connection to Deepgram. {_short(text)}",
                 "It retries on its own; if this repeats, check your network.", "connection")


# ---------------------------------------------------------------- pre-flight

_cache: dict[str, Any] = {"at": 0.0, "result": None}
_lock = asyncio.Lock()


async def _check_deepgram(http: aiohttp.ClientSession, s: Settings) -> list[dict[str, Any]]:
    if not s.deepgram_api_key:
        return [alert(DEEPGRAM, "error", "DEEPGRAM_API_KEY is missing.", "Add it to .env.", "missing")]
    headers = {"Authorization": f"Token {s.deepgram_api_key}"}
    out: list[dict[str, Any]] = []
    # A one-word synthesis is the only call that reports an empty balance (402).
    async with http.post(f"https://api.deepgram.com/v1/speak?model={s.deepgram_tts_voice}&encoding=linear16",
                         json={"text": "ok"}, headers=headers) as r:
        if r.status != 200:
            return [deepgram_alert(r.status, await r.text(), "Voice check")]
        await r.read()
    out.append(alert(DEEPGRAM, "ok", f"Deepgram key works; voice {s.deepgram_tts_voice} answered."))
    # Balance needs an owner/admin key; members get 403, which is fine.
    try:
        async with http.get("https://api.deepgram.com/v1/projects", headers=headers) as r:
            projects = (await r.json()).get("projects", []) if r.status == 200 else []
        for p in projects[:1]:
            async with http.get(f"https://api.deepgram.com/v1/projects/{p['project_id']}/balances",
                                headers=headers) as r:
                if r.status != 200:
                    continue
                for b in (await r.json()).get("balances", []):
                    amount = float(b.get("amount", 0))
                    unit = b.get("units", "usd").upper()
                    level = "error" if amount <= 0 else "warning" if amount < 5 else "ok"
                    out.append(alert(DEEPGRAM, level, f"Deepgram balance: {amount:.2f} {unit}.",
                                     "Top up in the Deepgram console under Billing." if level != "ok" else "",
                                     "balance"))
    except (aiohttp.ClientError, KeyError, ValueError):
        pass
    return out


async def _check_cartesia(http: aiohttp.ClientSession, s: Settings) -> list[dict[str, Any]]:
    if not s.cartesia_api_key:
        return [alert(CARTESIA, "warning", "CARTESIA_API_KEY is missing: Hindi will use the Deepgram voice.",
                      "Add the key to .env for native Hindi voices.", "missing")]
    from app.config import DEFAULT_VOICE, VOICES

    voice = VOICES.get(s.deepgram_tts_voice, VOICES[DEFAULT_VOICE])
    body = {"model_id": s.cartesia_model, "transcript": "नमस्ते", "language": "hi",
            "voice": {"mode": "id", "id": voice["hindi_voice"]},
            "output_format": {"container": "raw", "encoding": "pcm_s16le", "sample_rate": 16000}}
    headers = {"X-API-Key": s.cartesia_api_key, "Cartesia-Version": "2025-04-16"}
    async with http.post("https://api.cartesia.ai/tts/bytes", json=body, headers=headers) as r:
        if r.status != 200:
            return [cartesia_alert(r.status, await r.text())]
        await r.read()
    return [alert(CARTESIA, "ok", f"Cartesia {s.cartesia_model} ready for Hindi ({voice['hindi_label']}).")]


async def _check_groq(http: aiohttp.ClientSession, s: Settings) -> list[dict[str, Any]]:
    if not s.groq_api_key:
        return [alert(GROQ, "error", "GROQ_API_KEY is missing.",
                      "Create a free key at console.groq.com and add it to .env.", "missing")]
    out: list[dict[str, Any]] = []
    for model in (s.groq_model, s.groq_fallback_model):
        from app.translator import GroqTranslator

        payload = {"model": model, "max_tokens": 8, "messages": [{"role": "user", "content": "Say ok"}],
                   **GroqTranslator._model_params(model)}
        async with http.post("https://api.groq.com/openai/v1/chat/completions", json=payload,
                             headers={"Authorization": f"Bearer {s.groq_api_key}"}) as r:
            if r.status != 200:
                out.append(groq_alert(r.status, await r.text(), model))
                continue
            await r.read()
            low = groq_headroom(r.headers, model)
            left = r.headers.get("x-ratelimit-remaining-requests")
            out.append(low or alert(GROQ, "ok", f"Groq {model} ready ({left or '?'} requests left today)."))
    return out


async def _check_livekit(s: Settings) -> list[dict[str, Any]]:
    if not s.livekit_ready:
        return [alert(LIVEKIT, "error", "LiveKit Cloud isn't configured.",
                      "Add LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET to .env "
                      "(free project at cloud.livekit.io).", "missing")]
    from livekit import api

    lk = api.LiveKitAPI(s.livekit_url, s.livekit_api_key, s.livekit_api_secret)
    try:
        await lk.room.list_rooms(api.ListRoomsRequest())
        return [alert(LIVEKIT, "ok", "LiveKit Cloud credentials work.")]
    except Exception as exc:  # TwirpError carries .code / .status
        status = getattr(exc, "status", None)
        if status in (401, 403):
            return [alert(LIVEKIT, "error", "LiveKit Cloud rejected the API key or secret.",
                          "Copy them again from cloud.livekit.io > Settings > Keys.", status)]
        if status == 429:
            return [alert(LIVEKIT, "error", "LiveKit Cloud quota reached for this project.",
                          "Free projects include a monthly allowance; check usage at cloud.livekit.io.", 429)]
        return [alert(LIVEKIT, "warning", f"Couldn't reach LiveKit Cloud: {_short(str(exc))}", "", "connection")]
    finally:
        await lk.aclose()


async def preflight(s: Settings, max_age: float = 300.0, force: bool = False) -> list[dict[str, Any]]:
    async with _lock:
        if not force and _cache["result"] is not None and time.time() - _cache["at"] < max_age:
            return _cache["result"]
        timeout = aiohttp.ClientTimeout(total=10)
        async with aiohttp.ClientSession(timeout=timeout) as http:
            results = await asyncio.gather(
                _check_deepgram(http, s), _check_cartesia(http, s), _check_groq(http, s), _check_livekit(s),
                return_exceptions=True,
            )
        names = (DEEPGRAM, CARTESIA, GROQ, LIVEKIT)
        flat: list[dict[str, Any]] = []
        for name, res in zip(names, results):
            if isinstance(res, BaseException):
                flat.append(alert(name, "warning", f"Couldn't check {name}: {_short(str(res))}", "", "connection"))
            else:
                flat.extend(res)
        _cache.update(at=time.time(), result=flat)
        return flat
