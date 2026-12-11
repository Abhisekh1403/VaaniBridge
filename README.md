# VaaniBridge: live English ⇄ Hindi interpreter

Talk in Hindi, Hinglish or English. Your words appear as you say them. When you pause, an interpreter answers out loud in the other language and keeps listening while it speaks.

- Hindi / Hinglish → English
- English → Hindi (spoken by a native Cartesia Hindi voice)

The direction is decided per phrase, so you can switch languages mid-conversation.

## How it fits together

```
Browser (public/: vanilla JS + livekit-client)
  mic ──WebRTC──►  LiveKit Cloud room  ◄──WebRTC── interpreter voice
                        │   ▲
                        ▼   │  "vb" data packets: captions, translation tokens, alerts
               Python worker (app/agent.py, livekit-agents)
                 Krisp BVC noise cancellation   (LiveKit Cloud)
                 Silero VAD                     start / end of each phrase
                 Deepgram nova-3, multi + en/hi hints   live captions
                 Groq qwen3.8-27b (streamed)    translation; gpt-oss-120b when rate-limited
                 English voice: Deepgram Aura-2
                 Hindi voice:   Cartesia sonic-3 (Devanagari)
                                └─ on any Cartesia failure: romanized Hindi, read by Deepgram Aura-2

FastAPI (app/main.py): serves the page, mints LiveKit tokens, checks credit and quota
```

| File | Does |
| --- | --- |
| `app/agent.py` | The LiveKit agent. Turns each finished phrase into a streamed translation and speaks it, in order, without stopping when you start the next phrase. Its `tts_node` picks the voice per phrase and handles the Cartesia → Deepgram fallback. |
| `app/transliterate.py` | Devanagari → Roman Hindi for the fallback voice. |
| `app/translator.py` | Groq streaming client, direction detection, prompts, automatic fallback model. |
| `app/quota.py` | Maps Deepgram, Cartesia, Groq and LiveKit errors (401, 402, 429…) to plain alerts; pre-flight credit and quota check. |
| `app/main.py` | `GET /api/config`, `GET /api/status`, `POST /api/session`, static files. |
| `app/config.py` | Settings from `.env`, plus the voice list. |
| `app.py` | Starts the web server and the worker together. |

## Setup

1. Python 3.11, then `pip install -r requirements.txt`.
2. Copy `.env.example` to `.env` (here or at the repo root) and fill in:
   - `DEEPGRAM_API_KEY`: [console.deepgram.com](https://console.deepgram.com). Paid per use; new accounts get free credit.
   - `CARTESIA_API_KEY`: [play.cartesia.ai](https://play.cartesia.ai). Optional: without it Hindi uses the Deepgram fallback voice.
   - `GROQ_API_KEY`: free at [console.groq.com](https://console.groq.com).
   - `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`: free project at [cloud.livekit.io](https://cloud.livekit.io). Krisp noise cancellation only works on LiveKit Cloud.
3. `python app.py` (or `python app.py dev` for detailed logs; restart after editing code), then open http://localhost:3000.

The worker log should say `registered worker`. If the page says the interpreter didn't join, the worker isn't running or LiveKit Cloud refused it.

## Voices

Each choice in the voice menu pairs a Cartesia Hindi voice with a Deepgram English voice:

| Menu | Hindi (Cartesia) | English (Deepgram) |
| --- | --- | --- |
| Male (default) | Dev | `aura-2-apollo-en` |
| Female | Meera | `aura-2-helena-en` |
| Male | Rohan | `aura-2-orion-en` |
| Female | Nisha | `aura-2-asteria-en` |

Deepgram has no Hindi voice (Aura-2 covers en, es, de, fr, it, ja, nl), so Hindi goes to Cartesia. Voices were compared by speaking three Hindi sentences, transcribing them back with Deepgram nova-3 (Hindi) and scoring similarity with the original:
- the Cartesia Hindi voices tried all scored 0.88 reading Devanagari;
- the best Deepgram English voices scored 0.70–0.80 reading romanized Hindi.

**Fallback.** If a Hindi phrase fails on Cartesia before any sound plays (credit used up, bad key, rate limit, network), the same phrase is romanized and read by the Deepgram voice, and a notice says why. Cartesia is skipped for 10 minutes after a credit or key error, or 1 minute after anything else, then tried again. Each phrase in the conversation shows which voice spoke it.

## Credit and quota alerts

Problems show as notices at the top of the page, naming the service and saying what to do.

| When | Where it comes from |
| --- | --- |
| Page load, and "Check again" | `GET /api/status`. Synthesizes one word with Deepgram (the only call that reports an empty balance, 402) and one Hindi word with Cartesia. Sends a 1-token request to each Groq model to read its rate-limit headers. Lists LiveKit rooms to test the keys. Shows the Deepgram balance when the key has billing access. Cached 5 minutes. |
| During a session | Cartesia failures (402 credit, 401 key, 429 limits) as the fallback starts. The agent also forwards Deepgram STT/TTS errors (402 credit used up, 401 bad key, 429 too many streams). Groq 429s name the exhausted bucket (requests/tokens per minute/day) and when it resets, then the smaller model is used. A warning appears when under 10 % of daily Groq requests or 15 % of per-minute tokens remain. |
| Connecting | LiveKit token, quota or connection failures, a blocked microphone or autoplay, and an interpreter that never joins (20 s). |

## Settings

| Variable | Default | |
| --- | --- | --- |
| `DEEPGRAM_STT_MODEL` | `nova-3` | Runs in `multi` mode with `en`, `hi` hints. |
| `DEEPGRAM_TTS_VOICE` | `aura-2-apollo-en` | Picks the default voice pair. |
| `CARTESIA_TTS_MODEL` | `sonic-3` | |
| `GROQ_MODEL` | `qwen/qwen3.8-27b` | Fastest on Groq here, about 0.4 s to the first word. Its reasoning is switched off. |
| `GROQ_FALLBACK_MODEL` | `openai/gpt-oss-120b` | Used while the main model is rate-limited (low reasoning effort). Groq retired the Llama 3 models. |
| `ENDPOINTING_DELAY` | `0.4` | Seconds of silence before a phrase is translated. |
| `VAD_MIN_SILENCE` | `0.35` | Silero's end-of-speech silence. |
| `PORT` | `3000` | |

## Docker

```
docker compose up --build
```

The container runs both the web server and the worker. It needs the same `.env`.
