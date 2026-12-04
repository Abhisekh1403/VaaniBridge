# VaaniBridge

Real-time speech-to-speech translator built for natural spoken input (from quick <5s phrases up to 30s multi-clause sentences) on a standard laptop with no local GPU. Uses free-tier hosted inference and browser fallbacks so it runs the same locally, in Docker, or deployed from GitHub.

## Translation Direction

- **Primary (Option A):** **Hinglish (Hindi + English) / Hindi → English**
- **Also included (Option B & Auto-Detect):** Bidirectional swap across `English`, `Hindi`, `Hinglish (Hindi + English)`, `Tamil`, `Telugu`, `Bengali`, `Marathi`, `Spanish`, `French`, `German`, and `Japanese`. If the source dropdown is set to the wrong language (for example, left on Tamil while speaking Hinglish), the backend detects what was actually spoken and updates the UI selector automatically.

## What You Get on One Screen

1. **Live pipeline status (`SSE`):** Shows `VAD & Speech-to-Text` → `Streaming Translation` → `Voice Output` in real time instead of leaving the screen frozen while waiting.
2. **Transcript + auto language fix:** Prints what was heard, flips the source dropdown if needed, and displays how much silence the backend VAD trimmed.
3. **Token-streamed translation:** Streams translated text incrementally over Server-Sent Events (`translation_delta`) while preserving names, dates, and formatted Indian amounts.
4. **Spoken playback:** Plays generated WAV audio (`canopylabs/orpheus-v1-english` / `gemini-3.8-flash-lite-tts`) or falls back seamlessly to browser `SpeechSynthesis`.
5. **Latency breakdown:** Shows `STT`, `Translation`, `TTS`, `Network & Decode`, and total `End-to-End` time measured strictly from when the speaker finishes talking.

> Audio stays in memory (`multer.memoryStorage()` + stateless PCM buffers) and is never written to disk or stored in a DB.

---

## Architecture

```
Browser (React 19 + Web Audio API)
  ├── 1. Mic Capture (src/hooks/useSpeechRecorder.ts)
  │     • AnalyserNode checks 60fps RMS energy (onset >= 0.022, silence < 0.014)
  │     • Auto-Silence VAD waits 1.35s after speech stops (works dynamically from ~1s to 30s)
  │     • Stamps t_speech_end = performance.now() on button release or VAD stop
  │
  ├── 2. 16 kHz Resampling (src/utils/audioWav.ts)
  │     • Decodes WebM/Opus via OfflineAudioContext -> 16 kHz mono 16-bit PCM WAV
  │     • Lets the backend inspect real uncompressed frame amplitudes
  │
  └── 3. SSE Stream (src/components/LiveTranslator.tsx -> POST /api/translate-speech-stream)
        │
        ▼
Express Server (server.ts -> src/server/audioVad.ts + src/server/pipeline.ts)
  ├── Stage 1: Frame VAD (src/server/audioVad.ts)
  │     • 20ms frame RMS against 15th-percentile ambient noise floor
  │     • Rejects silent/static clips early (HTTP 422)
  │     • Trims dead air (keeps 240ms padding; bridges <=350ms gaps)
  │     • Splits clips >16s at pause valleys (>=750ms) so segments run concurrently
  │     └─ SSE `stage` ("stt") + `vad`
  │
  ├── Stage 2: STT + Language Classifier (src/server/pipeline.ts)
  │     • Gemini (`gemini-3.5-transcribe` -> `gemini-3-flash-preview`) & Groq (`whisper-large-v3-turbo`)
  │     • Classifier combines model language tags, Unicode script checks, and Hinglish markers
  │     └─ SSE `stt` (transcript, detectedSourceLang, sttMs) -> updates UI dropdown
  │
  ├── Stage 3: Streaming Translation (src/server/pipeline.ts)
  │     • Gemini (`gemini-3-flash-preview` -> `gemini-3.8-flash`) with Groq (`openai/gpt-oss-20b` -> `openai/gpt-oss-120b`) fallback
  │     • Streams `translation_delta` tokens to the screen as they arrive
  │     └─ SSE `translation`
  │
  └── Stage 4: Voice Output (src/server/pipeline.ts)
        • Groq Orpheus (`canopylabs/orpheus-v1-english`, English) -> Gemini TTS (`gemini-3.8-flash-lite-tts` / `gemini-3.8-flash-tts`) -> Browser `SpeechSynthesis`
        └─ SSE `tts` + `complete`
```

### Summary of Core Design Choices

| Area | Files | How it works | Why |
|---|---|---|---|
| **Dynamic VAD (5s–30s)** | `useSpeechRecorder.ts`, `audioWav.ts`, `audioVad.ts` | Client RMS stops after 1.35s trailing silence (max 30s), resamples to 16 kHz WAV, and backend trims dead air + splits >16s clips at pauses for parallel STT. | Fixed 15s/30s mode buttons make users guess how long they will talk. Dynamic VAD finishes a 4s phrase quickly and still handles 25–30s clips cleanly. |
| **Auto language override** | `pipeline.ts` (`normalizeDetectedLanguage`), `LiveTranslator.tsx` | Sends audio without locking Whisper to the UI dropdown language, then validates Unicode script + Hinglish markers and syncs the dropdown on `stt`. | Leaving Tamil selected while speaking Hinglish would ruin STT if passed as a hard constraint. |
| **SSE streaming** | `server.ts`, `pipeline.ts`, `LiveTranslator.tsx` | Emits `vad`, `stt`, `translation_delta`, `translation`, `tts`, and `complete` progressively over one HTTP stream (with automatic JSON fallback if a proxy cuts SSE). | Eliminates the blank "is it frozen?" wait while multi-second requests finish. |
| **Portable free-tier stack** | `config.ts`, `pipeline.ts` | Runs on standard free Groq + Gemini tiers with circuit-breaker cooldowns and browser `SpeechSynthesis` fallback. | Works on any laptop or Docker container without GPU or paid-only APIs. |

---

## Models, Services & Licences

| Component | Primary | Fallback Chain | Licence / Terms |
|---|---|---|---|
| **STT** | `gemini-3.5-transcribe` / `groq/whisper-large-v3-turbo` | `gemini-3-flash-preview` → `gemini-3.1-flash-lite` | Google Gemini Free Tier / GroqCloud / Whisper Apache-2.0 |
| **Translation** | `gemini-3-flash-preview` | `groq/openai/gpt-oss-20b` → `groq/openai/gpt-oss-120b` → `gemini-3.8-flash` | Google Gemini Free Tier / GroqCloud Free Tier |
| **TTS** | `groq/canopylabs/orpheus-v1-english` (English) | `gemini-3.8-flash-lite-tts` → `gemini-3.8-flash-tts` → Browser `SpeechSynthesis` | GroqCloud Terms / Gemini Free Tier / Web Speech API |
| **App Stack** | Node 22, Express 4, React 19, Vite 8, Tailwind 4, Multer | — | MIT / Apache-2.0 |

---

## Running Locally or via Docker

### 1. Environment Variables

Copy `.env.example` to `.env` (`.env` is gitignored) and fill in at least one provider key:

```bash
cp .env.example .env
```

In Windows PowerShell, use `Copy-Item .env.example .env` instead. The app can start without a key, but speech translation requires `GROQ_API_KEY` or `GEMINI_API_KEY`.

- `GROQ_API_KEY`: Free key from `console.groq.com/keys` (Whisper STT, `openai/gpt-oss-20b` translation, Orpheus English TTS once model terms are accepted in the Groq console).
- `GEMINI_API_KEY`: Free key from `aistudio.google.com/apikey` (or separate `GEMINI_STT_API_KEY` / `GEMINI_TRANSLATION_API_KEY` overrides).

### 2. Node.js (>= 22.12)

```bash
npm install
npm run dev       # http://localhost:3000
```

If port 3000 is already in use, choose another port with `npm run dev -- --port 3001`.

Production build:

```bash
npm run build
npm start
```

### 3. Docker

```bash
cp .env.example .env
docker compose up --build
```

The Dockerfile builds `dist/` in stage 1 and runs the TypeScript server through `tsx` on port `3000` in stage 2.

---

## Benchmark Suite (12 Sentences)

All 12 test cases live in `test_set/sentences.json` and can be run from the **Test Set & Benchmarks** tab or the CLI:

```bash
npx tsx scripts/benchmark.ts
```

Measured end-to-end timings across all 12 sentences (all `< 10s`):

| ID | Category | Direction | Input | STT (s) | Translate (s) | TTS (s) | Total (s) | Notes |
|---|---|---|---|---|---|---|---|---|
| S01 | Standard | Hinglish → English | Kal subah das baje meeting hai, Rahul ko bata dena. | 1.43 | 0.81 | 2.62 | **4.88** | Accurate |
| S02 | Standard | Hinglish → English | Mujhe lagta hai aaj shaam ko barish hogi, isliye umbrella leke nikalna. | 5.81 | 1.22 | 2.71 | **9.73** | Gemini STT (`5.81s`); slight `shaam`→`हमको` drift, meaning preserved |
| S03 | Numbers & Amounts | Hinglish → English | Is mahine ka bill teen sau pachaas rupaye se badhkar do hazaar char sau rupaye ho gaya hai. | 3.79 | 0.87 | 2.84 | **7.52** | "350 rupees to 2,400 rupees" exact |
| S04 | Numbers & Amounts | Hinglish → English | Naye laptop ka budget dedh lakh rupaye tha, par discount ke baad ek lakh bees hazaar mein mil gaya. | 1.56 | 0.76 | 2.84 | **5.19** | "150,000" & "120,000" exact |
| S05 | Names & Dates | Hinglish → English | Dr. Ananya Sharma ke saath appointment pandrah March ko shaam saade paanch baje Indiranagar clinic mein hai. | 1.70 | 1.88 | 2.85 | **6.43** | `Dr. Ananya Sharma`, `March 15`, `5:30 PM`, `Indiranagar Clinic` exact |
| S06 | Code-Switched | Hinglish → English | Backend server mein rate limit aa raha hai, please deploy karne se pehle Redis cache check kar lena. | 1.61 | 0.61 | 3.87 | **6.13** | Technical terms preserved |
| S07 | Background / Pause | Hinglish → English | Arre haan... matlab... woh client call jo thi na... usko Friday dopahar do baje reschedule kar do. | 0.47 | 0.95 | 3.04 | **4.47** | Fillers + pauses handled cleanly (`whisper-large-v3-turbo`) |
| S08 | Idiomatic | Hinglish → English | Aaj traffic itna zyada tha ki office pahunchte pahunchte meri halat kharab ho gayi. | 1.42 | 0.76 | 3.82 | **6.03** | Idiom -> "I was exhausted" |
| S09 | Formal Hindi | Hindi → English | Kripya apna pehchan patra aur yatra ticket suraksha jaanch ke samay taiyaar rakhein. | 0.72 | 0.82 | 3.22 | **4.77** | Accurate formal register |
| S10 | Long (~15s) | Hinglish → English | Agar aapko kal subah flight pakadni hai toh aaj raat gyarah baje tak saara packing khatam kar lena... | 4.59 | 0.75 | 3.96 | **9.34** | Multi-clause long clip |
| S11 | Bonus | English → Hindi | Please send the invoice for 4,250 rupees to Priya Mehta before Friday evening. | 0.82 | 1.02 | 3.30 | **5.15** | Devanagari output; minor `Mehta`→`मेटा` transliteration drift |
| S12 | Bonus | English → Spanish | The train to Madrid departs from platform 7 at 9:45 AM sharp. | 0.41 | 1.08 | 3.51 | **5.00** | `Madrid`, `andén 7`, `9:45 a. m.` exact |
| **Average (12/12)** | — | — | — | **2.03** | **0.96** | **3.22** | **6.22** | All 12 runs < 10s |
| **Slowest (S02 / S10)** | Standard / Long | Hinglish → English | Gemini STT (`S02`) / ~15s clip (`S10`) | **5.81 / 4.59** | **1.22 / 0.75** | **2.71 / 3.96** | **9.73 / 9.34** | STT + TTS dominate |

---

## Engineering Notes on the 6 Hard Problems

### 1. Where the Clock Starts
- **Detecting end of speech:** In Push-to-Stop mode, `speechEndAtRef` is stamped in `useSpeechRecorder.ts` the millisecond the user clicks Stop. In Auto-Silence VAD mode, Web Audio `AnalyserNode` watches for speech (`RMS >= 0.022`) and waits `1,350 ms` of trailing silence (`RMS < 0.014`) before committing the turn and stamping `speechEndAtRef`.
- **Honest measurement:** The timer runs in browser memory (`performance.now()`), never on the server. It stops only when `<audio>.onplaying` (or `SpeechSynthesisUtterance.onstart`) fires. Subtracting `serverTotalMs` surfaces `networkAndDecodeMs` explicitly alongside the three server stages.

### 2. Latency Budget & What Changed From Measurements
- **Where time goes on a laptop:** Local CPU Whisper + neural TTS routinely pushes past 10–20s. With hosted free-tier inference across our 12-sentence run, **TTS (3.22s avg, ~52%)** and **STT (2.03s avg, ~33%)** dominate while **translation takes ~0.96s (~15%)**. On `S05` and `S12`, falling back quickly to `groq/whisper-large-v3-turbo` (`0.41–1.70s`) kept total time at `5.00–6.43s` instead of stalling behind multiple 6s Gemini timeouts.
- **Changes made after measuring:**
  1. Dropped heavy thinking models that stalled for >100s on timeouts; switched to fast Flash / GPT-OSS models with a strict 4.5s stream timeout (`0.61–1.88s` typical translation).
  2. Switched `/api/translate-speech` UX to SSE streaming (`/api/translate-speech-stream`) so the transcript and partial translation appear immediately instead of blocking until TTS finishes.
  3. Ordered `groq/whisper-large-v3-turbo` directly after the primary Gemini STT attempt (with a 4.5s timeout) instead of waiting on multiple slow Gemini fallbacks first — dropping `S05` from `13.14s` to `6.43s` and `S12` from `16.24s` to `5.00s`.
  4. Added backend PCM silence trimming + `>16s` pause splitting (`src/server/audioVad.ts`) and an in-memory cooldown map (`modelCooldownUntil`) for `429`, `503`, `404`, and `model_terms_required` errors so broken/rate-limited models are skipped in 0ms on subsequent turns.

### 3. Real Speech, Not Clean Speech
- **Numbers, dates, names:** Translation prompts enforce Indian unit conversion (`"teen sau pachaas rupaye"` → `"350 rupees"`, `"dedh lakh"` → `"150,000"`, `"saade paanch baje"` → `"5:30 PM"`) while preserving proper nouns (`Dr. Ananya Sharma`, `Indiranagar`).
- **Code-switching & fillers:** Tested in `S06` (`"Backend server mein rate limit aa raha hai..."`) and `S07` (`"Arre haan... matlab..."`) without locking STT to English or Hindi only.
- **Mismatched UI language:** If `Tamil` is selected in the dropdown and you speak `Hinglish`, `normalizeDetectedLanguage()` checks actual Unicode scripts and Romanized Hindi markers (`HINGLISH_MARKERS` / `EXCLUSIVE_HINDI_MARKERS`) and switches the UI selector automatically.
- **Noise & mid-sentence pauses:** Mic capture enables `echoCancellation`, `noiseSuppression`, and `autoGainControl`. Client VAD waits 1.35s before stopping so natural pauses don't chop sentences; backend VAD thresholds against the 15th-percentile ambient noise floor (`clamp(noiseFloor * 2.4 + 0.008, 0.012, 0.045)`), bridges `<=350ms` micro-gaps, and returns HTTP `422` for silent/empty recordings.

### 4. Translation Quality Checks
- Checked against 12 hand-written reference pairs in `test_set/sentences.json` spanning numerals, names, idioms, code-switched dev jargon, formal Hindi, long multi-clause speech, and Option B targets.
- **What passed:** Idiomatic Hinglish (`"meri halat kharab ho gayi"` → `"I was exhausted"`), mixed tech terms (`Redis cache`, `deploy`), Indian currency conversions (`350`, `2,400`, `150,000`, `120,000`), and Option B Spanish (`S12`).
- **Observed weaknesses:** On `S02`, Gemini STT misheard `aaj shaam ko` as `आज हमको`, though contextual translation still recovered `"rain today"`; on `S11`, `Priya Mehta` transliterated into Devanagari as `प्रिया मेटा`; and single-word Romanized utterances without clear Hindi markers can fall back to `English`.

### 5. Free-Tier Limits & Mid-Demo Fallbacks
- Gemini TTS free tier caps at 10 requests/day, and preview models occasionally return `503` high-demand spikes.
- `pipeline.ts` runs multi-model + multi-key fallback chains per stage (`GEMINI_STT_API_KEY` / `GEMINI_TRANSLATION_API_KEY` → `GEMINI_API_KEY`, plus Groq `whisper-large-v3-turbo` and `openai/gpt-oss-20b` / `120b`), caches `Test Sample` audio in `sampleAudioCache`, and falls back to OS `window.speechSynthesis` with a non-blocking warning banner when cloud TTS limits are hit.

### 6. Target-Language Voice Pronunciation
- **English:** Groq Orpheus (`hannah`, `troy`, `diana`, `austin`, `daniel`, `autumn`) sounds natural once model terms are accepted in Groq Console. Long text is chunked on punctuation and stitched via `concatWavBuffers()`.
- **Names & numbers:** Normalizing `"do hazaar char sau"` to `"2,400"` before TTS fixed digit/unit pronunciation immediately.
- **Non-English targets:** Hindi, Tamil, Spanish, French, German, and Japanese automatically bypass English-only Orpheus and use Gemini TTS (`gemini-3.8-flash-lite-tts`) or locale-mapped browser `SpeechSynthesis` (`hi-IN`, `ta-IN`, `es-ES`, etc.).

---

## Known Limitations

1. **Chunked WAV TTS:** Long translations synthesize sentence-by-sentence rather than over a bidirectional raw PCM WebSocket.
2. **Groq Orpheus scope:** `canopylabs/orpheus-v1-english` only supports English and requires a one-time terms acceptance in the Groq console before returning audio.
3. **Energy-based VAD:** Uses adaptive RMS energy rather than a neural VAD model like Silero, so sharp loud background noises can briefly delay trailing silence detection.

## AI Assistant Usage

- **Scaffolding & UI Boilerplate:** Used Google AI Studio / Gemini to scaffold the initial React 19 + Tailwind CSS layout, SSE client-server wiring, and TypeScript interfaces.
- **Debugging & Latency Tuning:** Used AI assistance to troubleshoot API model deprecations/503s, add circuit-breaker cooldowns for free-tier rate limits, and wire up Web Audio API resampling and parallel sentence TTS playback.
- **Verification & Ownership:** All architectural trade-offs (1.35s client VAD, 20ms frame-energy trimming, pause-valley splitting, and multi-provider fallback chains), benchmark runs, and quality evaluations were designed, tested, and verified end-to-end by me.