from __future__ import annotations

import json
import secrets
from datetime import timedelta
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from livekit import api
from pydantic import BaseModel

from app import quota
from app.config import AGENT_NAME, DEFAULT_VOICE, VOICES, get_settings

PUBLIC_DIR = Path(__file__).resolve().parent.parent / "public"

app = FastAPI(title="VaaniBridge", version="3.0.0")


class SessionRequest(BaseModel):
    voice: str = DEFAULT_VOICE
    speak: bool = True


@app.get("/api/health")
async def health() -> dict:
    return {"ok": True}


@app.get("/api/config")
async def config() -> dict:
    s = get_settings()
    return {
        "voices": [{"id": k, **v} for k, v in VOICES.items()],
        "defaultVoice": s.deepgram_tts_voice if s.deepgram_tts_voice in VOICES else DEFAULT_VOICE,
        "stt": s.deepgram_stt_model,
        "translator": s.groq_model,
        "fallbackTranslator": s.groq_fallback_model,
        "missing": s.missing(),
    }


@app.get("/api/status")
async def status(force: bool = False) -> dict:
    alerts = await quota.preflight(get_settings(), force=force)
    return {"alerts": alerts, "ok": not any(a["level"] == "error" for a in alerts)}


@app.post("/api/session")
async def create_session(req: SessionRequest) -> JSONResponse:
    s = get_settings()
    if not s.livekit_ready:
        a = quota.alert(quota.LIVEKIT, "error", "LiveKit Cloud isn't configured.",
                        "Add LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET to .env, then restart.", "missing")
        return JSONResponse({"alerts": [a]}, status_code=503)

    room = f"vb-{secrets.token_hex(4)}"
    identity = f"speaker-{secrets.token_hex(3)}"
    prefs = {"voice": req.voice if req.voice in VOICES else DEFAULT_VOICE, "speak": req.speak}
    token = (
        api.AccessToken(s.livekit_api_key, s.livekit_api_secret)
        .with_identity(identity)
        .with_name("You")
        .with_metadata(json.dumps(prefs))
        .with_ttl(timedelta(hours=1))
        .with_grants(api.VideoGrants(room_join=True, room=room, can_publish=True,
                                     can_subscribe=True, can_publish_data=True))
        # Ask LiveKit Cloud to dispatch our interpreter into the room as soon as it's created.
        .with_room_config(api.RoomConfiguration(agents=[api.RoomAgentDispatch(agent_name=AGENT_NAME)]))
        .to_jwt()
    )
    return JSONResponse({"url": s.livekit_url, "token": token, "room": room, "identity": identity})


@app.get("/")
async def index() -> FileResponse:
    return FileResponse(PUBLIC_DIR / "index.html")


app.mount("/", StaticFiles(directory=PUBLIC_DIR), name="public")
