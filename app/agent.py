from __future__ import annotations

import asyncio
import json
import logging
import time
from collections import deque
from collections.abc import AsyncIterable, AsyncIterator
from typing import Any

from livekit import rtc
from livekit.agents import (
    Agent,
    APIConnectOptions,
    ModelSettings,
    AgentServer,
    AgentSession,
    JobContext,
    JobProcess,
    StopResponse,
    cli,
    llm,
    room_io,
)
from livekit.agents import tts as agents_tts
from livekit.plugins import cartesia, deepgram, noise_cancellation, silero

from app import quota
from app.config import AGENT_NAME, DATA_TOPIC, VOICES, get_settings
from app.translator import EN_TO_HI, GroqTranslator, TranslationError, detect_direction
from app.transliterate import StreamingRomanizer

# Fail over fast: a retry would leave the listener in silence.
FAST_FAIL = APIConnectOptions(max_retry=0, timeout=8.0)

logger = logging.getLogger("vaanibridge.agent")


class Interpreter(Agent):
    def __init__(self, bridge: "Bridge") -> None:
        super().__init__(instructions="Interpret between English and Hindi.")
        self.bridge = bridge

    async def on_user_turn_completed(self, turn_ctx: llm.ChatContext, new_message: llm.ChatMessage) -> None:
        text = (new_message.text_content or "").strip()
        if text:
            self.bridge.start_turn(text)
        raise StopResponse()  # no LLM reply; the bridge speaks the translation itself

    async def tts_node(self, text: AsyncIterable[str], model_settings: ModelSettings) -> AsyncIterator[rtc.AudioFrame]:
        """Pick the voice per phrase: Cartesia for Hindi (Deepgram fallback), Deepgram for English."""
        b = self.bridge
        turn_id, direction = b.next_voice_plan()

        # Read the text into a queue we own, so a failed Cartesia attempt never loses words.
        chunks: asyncio.Queue[str | None] = asyncio.Queue()

        async def pump() -> None:
            try:
                async for c in text:
                    await chunks.put(c)
            finally:
                await chunks.put(None)

        pump_task = asyncio.create_task(pump())
        seen: list[str] = []
        eof = False

        async def from_queue() -> AsyncIterator[str]:
            nonlocal eof
            while not eof:
                c = await chunks.get()
                if c is None:
                    eof = True
                    return
                seen.append(c)
                yield c

        try:
            if direction == EN_TO_HI and b.cartesia_available():
                b.send({"t": "voice", "id": turn_id, "engine": "Cartesia", "voice": b.hindi_label()})
                produced = False
                try:
                    async for frame in _synthesize(b.cartesia, from_queue()):
                        produced = True
                        yield frame
                    return
                except Exception as exc:  # credit, auth, rate limit, network
                    b.cartesia_failed(exc)
                    if produced:
                        return  # part of the phrase was already heard; don't repeat it in another voice

                # Same phrase, romanized, in the Deepgram voice: what Cartesia already read
                # from the queue first, then the rest as it streams in.
                async def replay() -> AsyncIterator[str]:
                    for c in list(seen):
                        yield c
                    async for c in from_queue():
                        yield c

                b.send({"t": "voice", "id": turn_id, "engine": "Deepgram", "voice": b.english_label(), "fallback": True})
                async for frame in _synthesize(b.deepgram_tts, _romanized(replay())):
                    yield frame
                return

            if direction == EN_TO_HI:  # Cartesia already known to be down
                b.send({"t": "voice", "id": turn_id, "engine": "Deepgram", "voice": b.english_label(), "fallback": True})
                source = _romanized(from_queue())
            else:
                b.send({"t": "voice", "id": turn_id, "engine": "Deepgram", "voice": b.english_label()})
                source = from_queue()
            async for frame in _synthesize(b.deepgram_tts, source):
                yield frame
        finally:
            pump_task.cancel()


async def _romanized(text: AsyncIterable[str]) -> AsyncIterator[str]:
    r = StreamingRomanizer()
    async for c in text:
        if out := r.push(c):
            yield out
    if out := r.flush():
        yield out


async def _synthesize(engine: agents_tts.TTS, text: AsyncIterable[str]) -> AsyncIterator[rtc.AudioFrame]:
    async with engine.stream(conn_options=FAST_FAIL) as stream:

        async def feed() -> None:
            async for c in text:
                stream.push_text(c)
            stream.end_input()

        feeder = asyncio.create_task(feed())
        try:
            async for ev in stream:
                yield ev.frame
            await feeder  # surface errors from the text side too
        finally:
            feeder.cancel()


class Bridge:
    """Per-room state: wires session events to the browser and runs translations."""

    def __init__(self, ctx: JobContext, session: AgentSession, prefs: dict[str, Any]) -> None:
        self.ctx = ctx
        self.session = session
        self.settings = get_settings()
        self.speak = bool(prefs.get("speak", True))
        self.voice = prefs.get("voice") if prefs.get("voice") in VOICES else self.settings.deepgram_tts_voice
        self.translator = GroqTranslator(self.settings, self.send_alert)
        self.turn_no = 0
        self.finals: list[str] = []
        self.last_lang: str | None = None
        self.speech_end_at: float | None = None
        self.awaiting_start: deque[tuple[str, float]] = deque()
        self.tasks: set[asyncio.Task] = set()
        self.alerted: dict[str, float] = {}
        self.chain: asyncio.Future | None = None  # keeps spoken order == spoken-turn order
        self.voice_plan: deque[tuple[str, str]] = deque()  # (turn id, direction), in say() order
        self.deepgram_tts: deepgram.TTS | None = None
        self.cartesia: cartesia.TTS | None = None
        self.cartesia_down_until = 0.0

    # ---------------------------------------------------------------- voices
    def english_label(self) -> str:
        return str(VOICES[self.voice]["label"])

    def hindi_label(self) -> str:
        return str(VOICES[self.voice]["hindi_label"])

    def next_voice_plan(self) -> tuple[str, str]:
        return self.voice_plan.popleft() if self.voice_plan else ("", "")

    def cartesia_available(self) -> bool:
        return self.cartesia is not None and time.time() >= self.cartesia_down_until

    def cartesia_failed(self, exc: Exception) -> None:
        status = getattr(exc, "status_code", None)
        a = quota.cartesia_alert(status if isinstance(status, int) and status > 0 else None,
                                 str(getattr(exc, "body", "") or exc))
        # Credit or key problems won't fix themselves mid-session; transient ones might.
        self.cartesia_down_until = time.time() + (600 if a["code"] in (401, 402, 403) else 60)
        logger.warning("Cartesia failed (%s); using Deepgram for Hindi", status or exc.__class__.__name__)
        self.send_alert(a)

    # ---------------------------------------------------------------- outbound
    def send(self, payload: dict[str, Any]) -> None:
        room = self.ctx.room
        if not room.isconnected():
            return
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        task = asyncio.create_task(room.local_participant.publish_data(data, reliable=True, topic=DATA_TOPIC))
        task.add_done_callback(lambda t: t.exception())

    def send_alert(self, a: dict[str, Any]) -> None:
        key = f"{a.get('service')}:{a.get('code')}:{a.get('message')}"
        now = time.time()
        if now - self.alerted.get(key, 0) < 20:  # don't flood the UI with the same problem
            return
        self.alerted[key] = now
        log = logger.error if a.get("level") == "error" else logger.warning
        log("%s: %s", a.get("service"), a.get("message"))
        self.send({"t": "alert", **a})

    # ---------------------------------------------------------------- inbound
    def on_transcribed(self, ev) -> None:
        text = (ev.transcript or "").strip()
        if ev.language:
            self.last_lang = str(ev.language)
        if ev.is_final:
            if text:
                self.finals.append(text)
            self.send({"t": "live", "text": " ".join(self.finals), "final": True, "lang": self.last_lang})
        else:
            joined = " ".join([*self.finals, text]).strip()
            self.send({"t": "live", "text": joined, "final": False, "lang": self.last_lang})

    def on_user_state(self, ev) -> None:
        if ev.new_state == "speaking":
            self.send({"t": "vad", "state": "speaking"})
        elif ev.old_state == "speaking":
            self.speech_end_at = ev.speech_timestamp or ev.created_at
            self.send({"t": "vad", "state": "listening"})

    def on_agent_state(self, ev) -> None:
        if ev.new_state == "speaking" and self.awaiting_start:
            turn_id, ended = self.awaiting_start.popleft()
            self.send({"t": "say", "id": turn_id, "state": "start",
                       "mouthToEarMs": round((time.time() - ended) * 1000)})

    def on_error(self, ev) -> None:
        source = "tts" if "TTS" in type(ev.source).__name__ else "stt"
        err = getattr(ev.error, "error", ev.error)
        a = quota.stt_tts_error_alert(source, err)
        if not getattr(ev.error, "recoverable", False):
            a["level"] = "error"
        self.send_alert(a)

    def on_close(self, ev) -> None:
        if ev.error is not None:
            err = getattr(ev.error, "error", ev.error)
            a = quota.stt_tts_error_alert("tts" if "tts" in str(ev.error.type) else "stt", err)
            a["message"] += " The interpreter stopped."
            a["level"] = "error"
            self.send_alert(a)
        self.send({"t": "closed", "reason": str(ev.reason)})

    def on_data(self, packet: rtc.DataPacket) -> None:
        if packet.topic != DATA_TOPIC:
            return
        try:
            msg = json.loads(packet.data.decode("utf-8"))
        except ValueError:
            return
        if msg.get("t") == "prefs":
            if "speak" in msg:
                self.speak = bool(msg["speak"])
            if msg.get("voice") in VOICES and msg["voice"] != self.voice:
                self.voice = msg["voice"]
                if self.deepgram_tts is not None:
                    self.deepgram_tts.update_options(model=self.voice)
                if self.cartesia is not None:
                    self.cartesia.update_options(voice=str(VOICES[self.voice]["hindi_voice"]))
            self.send({"t": "prefs", "speak": self.speak, "voice": self.voice})
        elif msg.get("t") == "text" and str(msg.get("text", "")).strip():
            self.start_turn(str(msg["text"]).strip(), typed=True)

    # ---------------------------------------------------------------- the work
    def start_turn(self, text: str, typed: bool = False) -> None:
        self.turn_no += 1
        turn_id = f"t{self.turn_no}"
        lang = None if typed else self.last_lang
        direction = detect_direction(text, lang)
        ended = time.time() if typed or self.speech_end_at is None else self.speech_end_at
        self.finals = []
        self.speech_end_at = None
        self.send({"t": "turn", "id": turn_id, "text": text, "dir": direction, "lang": lang, "typed": typed})

        queue: asyncio.Queue[str | None] = asyncio.Queue()
        task = asyncio.create_task(self._translate(turn_id, text, direction, ended, queue))
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

        if self.speak:
            prev, done = self.chain, asyncio.get_running_loop().create_future()
            self.chain = done
            speak = asyncio.create_task(self._speak(turn_id, direction, queue, ended, prev, done))
            self.tasks.add(speak)
            speak.add_done_callback(self.tasks.discard)

    async def _translate(self, turn_id: str, text: str, direction: str, ended: float,
                         queue: asyncio.Queue[str | None]) -> None:
        started = time.time()
        first_at: float | None = None
        out: list[str] = []
        try:
            async for piece in self.translator.stream(text, direction):
                if first_at is None:
                    first_at = time.time()
                out.append(piece)
                await queue.put(piece)
                self.send({"t": "tr", "id": turn_id, "delta": piece})
        except TranslationError as exc:
            self.send_alert(exc.alert)
            self.send({"t": "tr_fail", "id": turn_id, "message": exc.alert["message"]})
        except Exception as exc:  # keep the room alive whatever happens
            logger.exception("translation failed")
            self.send({"t": "tr_fail", "id": turn_id, "message": str(exc)})
        finally:
            await queue.put(None)
        if out:
            self.send({
                "t": "tr_done", "id": turn_id, "text": "".join(out).strip(),
                "firstTokenMs": round(((first_at or started) - started) * 1000),
                "totalMs": round((time.time() - started) * 1000),
                "sinceSpeechEndMs": round(((first_at or started) - ended) * 1000),
                "model": self.translator.last_model,
            })

    async def _speak(self, turn_id: str, direction: str, queue: asyncio.Queue[str | None], ended: float,
                     prev: asyncio.Future | None, done: asyncio.Future) -> None:
        try:
            # Wait for the first token so an empty/failed translation never takes a speech slot,
            # and for the previous turn's say() so voices stay in spoken order.
            first = await queue.get()
            if prev is not None:
                await prev
            if first is None:
                return

            async def text_stream():
                yield first
                while (piece := await queue.get()) is not None:
                    yield piece

            self.awaiting_start.append((turn_id, ended))
            self.voice_plan.append((turn_id, direction))
            handle = self.session.say(text_stream(), allow_interruptions=False, add_to_chat_ctx=False)
            if not done.done():
                done.set_result(None)  # next turn may queue its say() behind this one
            await handle.wait_for_playout()
            if (turn_id, ended) in self.awaiting_start:  # voice never started (e.g. TTS failed)
                self.awaiting_start.remove((turn_id, ended))
            self.send({"t": "say", "id": turn_id, "state": "end", "interrupted": handle.interrupted})
        finally:
            if not done.done():
                done.set_result(None)

    async def aclose(self) -> None:
        for task in list(self.tasks):
            task.cancel()
        await self.translator.aclose()


# One warm job runner is plenty for a personal interpreter; the default starts one per CPU core,
# each loading Silero.
server = AgentServer(num_idle_processes=1)


def prewarm(proc: JobProcess) -> None:
    s = get_settings()
    proc.userdata["vad"] = silero.VAD.load(min_silence_duration=s.vad_min_silence)


server.setup_fnc = prewarm


@server.rtc_session(agent_name=AGENT_NAME)
async def entrypoint(ctx: JobContext) -> None:
    s = get_settings()
    await ctx.connect()
    participant = await ctx.wait_for_participant()
    try:
        prefs = json.loads(participant.metadata or "{}")
    except ValueError:
        prefs = {}

    voice = prefs.get("voice") if prefs.get("voice") in VOICES else s.deepgram_tts_voice
    english_tts = deepgram.TTS(model=voice, api_key=s.deepgram_api_key)
    hindi_tts = (
        cartesia.TTS(api_key=s.cartesia_api_key, model=s.cartesia_model, language="hi",
                     voice=str(VOICES[voice]["hindi_voice"]), sample_rate=24000)
        if s.cartesia_api_key else None
    )
    session = AgentSession(
        vad=ctx.proc.userdata["vad"],
        stt=deepgram.STT(
            model=s.deepgram_stt_model,
            language="multi",
            language_hint=["en", "hi"],
            interim_results=True,
            smart_format=True,
            punctuate=True,
            endpointing_ms=25,
            api_key=s.deepgram_api_key,
        ),
        tts=english_tts,
        turn_handling={
            "turn_detection": "vad",
            "endpointing": {"min_delay": s.endpointing_delay, "max_delay": 2.5},
            # An interpreter never stops mid-sentence because you started the next one;
            # your new words are still heard and queued.
            "interruption": {"enabled": False, "discard_audio_if_uninterruptible": False},
            "preemptive_generation": {"enabled": False},
        },
        user_away_timeout=None,
    )
    bridge = Bridge(ctx, session, {**prefs, "voice": voice})
    bridge.deepgram_tts, bridge.cartesia = english_tts, hindi_tts
    if hindi_tts is not None:
        hindi_tts.prewarm()  # open the Cartesia socket now, not on the first Hindi phrase

    session.on("user_input_transcribed", bridge.on_transcribed)
    session.on("user_state_changed", bridge.on_user_state)
    session.on("agent_state_changed", bridge.on_agent_state)
    session.on("error", bridge.on_error)
    session.on("close", bridge.on_close)
    ctx.room.on("data_received", bridge.on_data)
    ctx.add_shutdown_callback(bridge.aclose)

    await session.start(
        agent=Interpreter(bridge),
        room=ctx.room,
        room_options=room_io.RoomOptions(
            audio_input=room_io.AudioInputOptions(noise_cancellation=noise_cancellation.BVC()),
            text_input=False,
            participant_identity=participant.identity,
        ),
    )
    bridge.send({"t": "ready", "voice": bridge.voice, "speak": bridge.speak,
                 "stt": s.deepgram_stt_model, "translator": s.groq_model,
                 "hindiVoice": "Cartesia" if hindi_tts else "Deepgram (romanized)",
                 "fallbackTranslator": s.groq_fallback_model})


if __name__ == "__main__":
    cli.run_app(server)
