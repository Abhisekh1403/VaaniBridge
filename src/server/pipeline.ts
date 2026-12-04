import { ThinkingLevel } from '@google/genai';
import type { TranslateSpeechResponse, VadStats, VoiceName } from '../types/translator.ts';
import { analyzeAndSegmentAudio } from './audioVad.ts';
import { SUPPORTED_LANGUAGES, getServerConfig } from './config.ts';
import {
  extractErrorMessage,
  getGeminiBetaClient,
  getHttpStatusFromError,
  isRateLimitError,
} from './geminiClient.ts';

export class PipelineValidationError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'PipelineValidationError';
    this.statusCode = statusCode;
  }
}

export class UpstreamQuotaError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 429) {
    super(message);
    this.name = 'UpstreamQuotaError';
    this.statusCode = statusCode;
  }
}

interface SttResult {
  transcript: string;
  detectedSourceLang: string;
  vadStats: VadStats;
  modelUsed: string;
  durationMs: number;
  warning?: string;
}

interface TranslationResult {
  translation: string;
  modelUsed: string;
  durationMs: number;
  warning?: string;
}

interface TtsResult {
  audioBase64: string | null;
  audioMimeType: string | null;
  modelUsed: string;
  durationMs: number;
  fallbackToBrowserTts: boolean;
  warning?: string;
}

export type StreamEventEmitter = (event: string, data: unknown) => void;

const modelCooldownUntil = new Map<string, number>();
const sampleAudioCache = new Map<string, { audioBase64: string; audioMimeType: string }>();

function isModelCoolingDown(modelKey: string): boolean {
  const until = modelCooldownUntil.get(modelKey);
  if (!until) return false;
  if (Date.now() >= until) {
    modelCooldownUntil.delete(modelKey);
    return false;
  }
  return true;
}

function markModelRateLimited(modelKey: string, err: unknown): void {
  const msg = extractErrorMessage(err);
  const status = getHttpStatusFromError(err);

  if (isRateLimitError(err)) {
    const match = msg.match(/retryDelay["']?\s*:\s*["']?(\d+)s/i);
    const seconds = match ? Math.min(60, Math.max(8, Number.parseInt(match[1], 10))) : 15;
    modelCooldownUntil.set(modelKey, Date.now() + seconds * 1000);
    return;
  }

  // skip accounts missing model terms for 1h
  if (
    status === 400 &&
    (msg.includes('model_terms_required') || msg.includes('requires terms acceptance'))
  ) {
    modelCooldownUntil.set(modelKey, Date.now() + 3600 * 1000);
    return;
  }

  // missing / inaccessible / unauthorized model: skip 15m
  if (
    status === 404 ||
    status === 401 ||
    status === 403 ||
    msg.includes('model_not_found') ||
    msg.includes('NOT_FOUND') ||
    msg.includes('API_KEY_INVALID')
  ) {
    modelCooldownUntil.set(modelKey, Date.now() + 900 * 1000);
    return;
  }

  // transient 503s or timeouts: brief 30s backoff
  if (
    status === 503 ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('high demand') ||
    msg.includes('timed out')
  ) {
    modelCooldownUntil.set(modelKey, Date.now() + 30 * 1000);
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, stageLabel: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${stageLabel} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function normalizeAudioMimeType(rawMimeType: string | undefined): string {
  const base = (rawMimeType || 'audio/webm').split(';')[0].trim().toLowerCase();
  if (base === 'audio/x-wav' || base === 'audio/wave') return 'audio/wav';
  if (base === 'audio/x-m4a' || base === 'audio/m4a' || base === 'audio/aac') return 'audio/mp4';
  if (base === 'audio/opus') return 'audio/ogg';
  if (base === 'audio/mp3') return 'audio/mpeg';
  if (base.startsWith('audio/')) return base;
  return 'audio/webm';
}

function extensionForMimeType(mimeType: string): string {
  const m = mimeType.toLowerCase();
  if (m.includes('wav')) return 'wav';
  if (m.includes('mp3') || m.includes('mpeg')) return 'mp3';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('ogg') || m.includes('opus')) return 'ogg';
  if (m.includes('flac')) return 'flac';
  return 'webm';
}

const CANONICAL_LANGUAGES = SUPPORTED_LANGUAGES.filter((l) => l !== 'Auto-Detect');

const HINGLISH_MARKERS =
  /\b(hai|hain|kal|aaj|subah|shaam|baje|mein|ko|se|ka|ki|ke|aur|nahi|nahin|kya|kar|raha|rahi|hogi|hoga|dena|lena|rupaye|lakh|hazaar|sau|bata|milega|mil|gaya|gayi|chahiye|theek|matlab|arre|haan|toh|kyunki|lekin|agar|apna|samay|pehchan|rakhein|naam|woh|yeh|kaise|kaisa|kab|kahan|kyun|bahut|thoda|zyada|paise|paisa|ghar|baat|kaam|abhi|phir|chalo|dekho|suno|bolo|karna|karenge|karunga|dunga|doonga|magar|isliye|aapko|mujhe|tumhe)\b/i;

const EXCLUSIVE_HINDI_MARKERS =
  /\b(hai|hain|nahi|nahin|kya|rupaye|lakh|hazaar|baje|subah|shaam|mujhe|aapko|tumhe|karna|hogi|hoga|gaya|gayi|chahiye|theek|matlab|kyunki|bata|milega|raha|rahi|pehchan|rakhein|karenge|karunga|dunga|doonga)\b/i;

function normalizeDetectedLanguage(rawLang: string | undefined, transcript: string): string {
  const clean = (rawLang || '').trim().toLowerCase();
  const hasDevanagari = /[\u0900-\u097F]/.test(transcript);
  const hasLatinWords = /[a-zA-Z]{2,}/.test(transcript);
  const hasTamilScript = /[\u0B80-\u0BFF]/.test(transcript);
  const hasTeluguScript = /[\u0C00-\u0C7F]/.test(transcript);
  const hasBengaliScript = /[\u0980-\u09FF]/.test(transcript);
  const hasJapaneseScript = /[\u3040-\u30FF\u4E00-\u9FAF]/.test(transcript);

  if (hasTamilScript) return 'Tamil';
  if (hasTeluguScript) return 'Telugu';
  if (hasBengaliScript) return 'Bengali';
  if (hasJapaneseScript) return 'Japanese';

  if (hasDevanagari && hasLatinWords) return 'Hinglish (Hindi + English)';
  if (hasDevanagari) return clean.includes('marathi') ? 'Marathi' : 'Hindi';

  const markerHits = (transcript.match(new RegExp(HINGLISH_MARKERS.source, 'gi')) || []).length;
  if (markerHits >= 2 || EXCLUSIVE_HINDI_MARKERS.test(transcript)) {
    return 'Hinglish (Hindi + English)';
  }

  // Exact match against canonical list
  for (const canonical of CANONICAL_LANGUAGES) {
    if (canonical.toLowerCase() === clean) {
      if (canonical === 'Hindi' && hasLatinWords) return 'Hinglish (Hindi + English)';
      return canonical;
    }
  }

  if (clean.includes('hinglish')) return 'Hinglish (Hindi + English)';
  if (clean === 'hi' || clean.includes('hindi') || clean === 'ur' || clean.includes('urdu')) {
    return hasLatinWords ? 'Hinglish (Hindi + English)' : 'Hindi';
  }
  if (clean === 'en' || clean.includes('english')) return 'English';
  if (clean === 'ta' || clean.includes('tamil')) return 'Tamil';
  if (clean === 'te' || clean.includes('telugu')) return 'Telugu';
  if (clean === 'bn' || clean.includes('bengali')) return 'Bengali';
  if (clean === 'mr' || clean.includes('marathi')) return 'Marathi';
  if (clean === 'es' || clean.includes('spanish')) return 'Spanish';
  if (clean === 'fr' || clean.includes('french')) return 'French';
  if (clean === 'de' || clean.includes('german')) return 'German';
  if (clean === 'ja' || clean.includes('japanese')) return 'Japanese';

  // Fallback heuristics for raw transcripts without a LANG: tag
  if (/\b(el|la|los|las|para|con|por|una|hacia|estacion|mañana)\b/i.test(transcript) || /[ñáéíóú¿¡]/i.test(transcript)) {
    return 'Spanish';
  }
  if (/\b(bonjour|merci|avec|pour|dans|vous|nous|est-ce)\b/i.test(transcript) || /[àâçèéêëîïôùûü]/i.test(transcript)) {
    return 'French';
  }
  if (/\b(der|die|das|und|ist|nicht|mit|auf|nach|ich)\b/i.test(transcript) || /[äöüß]/i.test(transcript)) {
    return 'German';
  }
  if (HINGLISH_MARKERS.test(transcript)) return 'Hinglish (Hindi + English)';
  return 'English';
}

function buildSttPrompt(sourceLangHint: string): string {
  return [
    `Listen to the spoken audio and auto-detect the actual language being spoken (user UI hint was "${sourceLangHint}", which may be wrong—always trust the actual audio).`,
    `Choose the detected language strictly from: ${CANONICAL_LANGUAGES.join(', ')}.`,
    'Transcribe the speech verbatim in its original spoken language, preserving mixed-language Hinglish words, proper names, numbers, dates, and currency amounts.',
    'Do not translate.',
    'If the audio contains only silence, static, or no intelligible speech, output:',
    'LANG: Unknown',
    'TEXT: [SILENT]',
    'Otherwise output strictly two lines:',
    'LANG: <detected language>',
    'TEXT: <verbatim transcript>',
  ].join('\n');
}

function parseGeminiSttOutput(
  rawText: string,
  fallbackHint: string
): { transcript: string; detectedLanguage: string } {
  const trimmed = rawText.trim();
  const langMatch =
    trimmed.match(/^LANG:\s*(.+)$/im) || trimmed.match(/<lang[:\s]+([^>\n]+)>/i);
  const textMatch = trimmed.match(/^TEXT:\s*([\s\S]+)$/im);

  if (textMatch) {
    const transcript = textMatch[1]
      .replace(/^<\/?transcript>/i, '')
      .replace(/<\/transcript>$/i, '')
      .replace(/^["']|["']$/g, '')
      .trim();
    const detectedLanguage = normalizeDetectedLanguage(
      langMatch?.[1] || fallbackHint,
      transcript
    );
    return { transcript, detectedLanguage };
  }

  // raw transcript without LANG: header (e.g. gemini-3.5-transcribe or tagged response)
  // don't blindly trust a non-Latin UI hint if the text came back in Latin script
  const stripped = trimmed
    .replace(/<lang[:\s]+[^>]+>\s*\|?\s*/gi, '')
    .replace(/<\/?transcript>/gi, '')
    .replace(/^["']|["']$/g, '')
    .trim();
  const nonLatinHints = ['tamil', 'telugu', 'bengali', 'marathi', 'hindi', 'japanese'];
  const hintLower = fallbackHint.trim().toLowerCase();
  const safeHint = nonLatinHints.includes(hintLower) ? '' : fallbackHint;
  return {
    transcript: stripped,
    detectedLanguage: normalizeDetectedLanguage(langMatch?.[1] || safeHint, stripped),
  };
}

function mapVoiceToGemini(voice: VoiceName): string {
  const map: Record<VoiceName, string> = {
    hannah: 'Kore',
    diana: 'Zephyr',
    autumn: 'Kore',
    troy: 'Fenrir',
    austin: 'Puck',
    daniel: 'Charon',
  };
  return map[voice] || 'Kore';
}

function chunkTextForTts(text: string, maxLen = 185): string[] {
  const clean = text.trim();
  if (clean.length <= maxLen) return [clean];

  const chunks: string[] = [];
  let remaining = clean;

  while (remaining.length > maxLen) {
    const slice = remaining.slice(0, maxLen);
    const punctIdx = Math.max(
      slice.lastIndexOf('. '),
      slice.lastIndexOf('? '),
      slice.lastIndexOf('! '),
      slice.lastIndexOf(', ')
    );
    const splitAt =
      punctIdx > 40 ? punctIdx + 1 : slice.lastIndexOf(' ') > 40 ? slice.lastIndexOf(' ') : maxLen;
    chunks.push(remaining.slice(0, splitAt).trim());
    remaining = remaining.slice(splitAt).trim();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function ensureWavBuffer(buf: Buffer, rawMimeType?: string): Buffer {
  if (
    buf.length >= 44 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return buf;
  }

  const rateMatch = rawMimeType?.match(/rate=(\d+)/i);
  const sampleRate = rateMatch ? Number.parseInt(rateMatch[1], 10) || 24000 : 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8);
  const blockAlign = numChannels * (bitsPerSample / 8);

  const header = Buffer.allocUnsafe(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + buf.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(buf.length, 40);

  return Buffer.concat([header, buf]);
}

function concatWavBuffers(wavBuffers: Buffer[]): Buffer {
  if (wavBuffers.length === 1) return wavBuffers[0];

  const first = wavBuffers[0];
  let headerSize = 44;
  const dataMarkerIdx = first.indexOf('data', 12, 'ascii');
  if (dataMarkerIdx !== -1 && dataMarkerIdx + 8 <= first.length) {
    headerSize = dataMarkerIdx + 8;
  }

  const pcmParts: Buffer[] = [first.subarray(headerSize)];
  for (let i = 1; i < wavBuffers.length; i += 1) {
    const buf = wavBuffers[i];
    const idx = buf.indexOf('data', 12, 'ascii');
    const offset = idx !== -1 && idx + 8 <= buf.length ? idx + 8 : 44;
    pcmParts.push(buf.subarray(offset));
  }

  const combinedPcm = Buffer.concat(pcmParts);
  const out = Buffer.allocUnsafe(headerSize + combinedPcm.length);
  first.copy(out, 0, 0, headerSize);
  combinedPcm.copy(out, headerSize);

  out.writeUInt32LE(out.length - 8, 4);
  out.writeUInt32LE(combinedPcm.length, headerSize - 4);
  return out;
}

async function callGroqSttSegment(
  audioBuffer: Buffer,
  mimeType: string,
  groqApiKey: string,
  groqModel: string
): Promise<{ transcript: string; detectedLanguage: string }> {
  const ext = extensionForMimeType(mimeType);
  const form = new FormData();
  const uint8 = new Uint8Array(audioBuffer);
  form.append('file', new Blob([uint8], { type: mimeType }), `recording.${ext}`);
  form.append('model', groqModel);
  // omit language lock so Whisper auto-detects what was actually spoken
  form.append('response_format', 'verbose_json');
  form.append(
    'prompt',
    'Natural conversational speech, possibly mixed-language Hinglish, Hindi, English, Tamil, Telugu, Bengali, Marathi, Spanish, French, German, or Japanese with names and numbers.'
  );

  const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${groqApiKey}`,
    },
    body: form,
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Groq Whisper HTTP ${res.status}: ${body.slice(0, 180)}`);
  }

  const data = (await res.json()) as { text?: string; language?: string };
  const transcript = (data.text || '').trim();
  const detectedLanguage = normalizeDetectedLanguage(data.language, transcript);
  return { transcript, detectedLanguage };
}

async function callGroqTranslationStream(
  transcript: string,
  sourceLang: string,
  targetLang: string,
  groqApiKey: string,
  groqModel: string,
  onDelta?: (delta: string, partialText: string) => void
): Promise<string> {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${groqApiKey}`,
    },
    body: JSON.stringify({
      model: groqModel,
      temperature: 0.1,
      stream: Boolean(onDelta),
      messages: [
        {
          role: 'system',
          content: [
            `You are a real-time speech translator converting spoken ${sourceLang} into natural, accurate ${targetLang}.`,
            'Preserve proper nouns, names, dates, and times accurately.',
            'Convert spoken numbers and South Asian quantity words into clear digits/units (e.g., "teen sau pachaas rupaye" -> "350 rupees", "dedh lakh" -> "150,000").',
            'Translate mixed-language code-switched speech idiomatically. Output ONLY the translation.',
          ].join(' '),
        },
        {
          role: 'user',
          content: transcript,
        },
      ],
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Groq LLM HTTP ${res.status}: ${body.slice(0, 180)}`);
  }

  if (!onDelta || !res.body) {
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return (data.choices?.[0]?.message?.content || '').trim();
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload) as {
          choices?: Array<{ delta?: { content?: string } }>;
        };
        const delta = parsed.choices?.[0]?.delta?.content;
        if (delta) {
          accumulated += delta;
          onDelta(delta, accumulated);
        }
      } catch {
        // ignore incomplete SSE JSON fragments
      }
    }
  }

  return accumulated.trim();
}

async function callGroqTts(
  text: string,
  voiceName: VoiceName,
  groqApiKey: string,
  groqTtsModel: string
): Promise<Buffer> {
  const chunks = chunkTextForTts(text, 185);
  const buffers: Buffer[] = [];

  for (const chunk of chunks) {
    const res = await fetch('https://api.groq.com/openai/v1/audio/speech', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${groqApiKey}`,
      },
      body: JSON.stringify({
        model: groqTtsModel,
        input: chunk,
        voice: voiceName,
        response_format: 'wav',
      }),
      signal: AbortSignal.timeout(9000),
    });

    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Groq TTS HTTP ${res.status}: ${body.slice(0, 180)}`);
    }

    const arrayBuf = await res.arrayBuffer();
    buffers.push(Buffer.from(arrayBuf));
  }

  return concatWavBuffers(buffers);
}

async function callCartesiaTts(
  text: string,
  targetLang: string,
  cartesiaApiKey: string
): Promise<Buffer> {
  const langCodeMap: Record<string, string> = {
    English: 'en',
    Hindi: 'hi',
    'Hinglish (Hindi + English)': 'hi',
    Spanish: 'es',
    French: 'fr',
    German: 'de',
    Japanese: 'ja',
  };
  const language = langCodeMap[targetLang] || 'en';

  const res = await fetch('https://api.cartesia.ai/tts/bytes', {
    method: 'POST',
    headers: {
      'Cartesia-Version': '2024-11-13',
      'X-API-Key': cartesiaApiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model_id: 'sonic-2',
      transcript: text,
      voice: {
        mode: 'id',
        id: 'a0e99841-438c-4a64-b679-ae501e7d6091',
      },
      language,
      output_format: {
        container: 'wav',
        encoding: 'pcm_s16le',
        sample_rate: 24000,
      },
    }),
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Cartesia TTS HTTP ${res.status}: ${body.slice(0, 180)}`);
  }

  const arrayBuf = await res.arrayBuffer();
  return Buffer.from(arrayBuf);
}

export async function runSpeechToText(
  audioBuffer: Buffer,
  rawMimeType: string,
  sourceLangHint: string,
  onVadReady?: (vadStats: VadStats) => void
): Promise<SttResult> {
  const cfg = getServerConfig();
  if (!audioBuffer || audioBuffer.length < 800) {
    throw new PipelineValidationError(
      'Audio recording is empty or too short to contain speech. Please speak for at least 1 second.',
      422
    );
  }

  const mimeType = normalizeAudioMimeType(rawMimeType);
  const vad = analyzeAndSegmentAudio(audioBuffer);
  if (onVadReady) onVadReady(vad.vadStats);

  if (vad.isSilent || vad.segments.length === 0) {
    throw new PipelineValidationError(
      'Backend VAD detected only silence or background noise. Check your microphone and speak clearly.',
      422
    );
  }

  const prompt = buildSttPrompt(sourceLangHint);
  const startedAt = performance.now();

  const preferGroq =
    Boolean(cfg.groqApiKey) &&
    (cfg.sttProvider === 'groq' ||
      (cfg.sttProvider === 'auto' && !cfg.hasExplicitGeminiSttKey));

  const tryGeminiSttSegment = async (
    segmentBuf: Buffer,
    model: string,
    apiKey: string
  ): Promise<{ transcript: string; detectedLanguage: string }> => {
    const aiBeta = getGeminiBetaClient(apiKey);
    const config =
      model.includes('transcribe') || (!model.includes('gemini-3-flash') && !model.includes('gemini-3.1'))
        ? undefined
        : { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } };
    const timeoutMs = model.includes('transcribe') ? 6500 : 5000;
    const response = await withTimeout(
      aiBeta.models.generateContent({
        model,
        contents: {
          parts: [
            { inlineData: { mimeType, data: segmentBuf.toString('base64') } },
            { text: prompt },
          ],
        },
        ...(config ? { config } : {}),
      }),
      timeoutMs,
      `Gemini STT (${model})`
    );
    return parseGeminiSttOutput(response.text || '', sourceLangHint);
  };

  const runSegmented = async (
    runner: (seg: Buffer) => Promise<{ transcript: string; detectedLanguage: string }>
  ): Promise<{ transcript: string; detectedLanguage: string }> => {
    const results = await Promise.all(vad.segments.map((seg) => runner(seg)));
    const combinedTranscript = results
      .map((r) => r.transcript)
      .filter((t) => t && !['[SILENT]', '[INAUDIBLE]', '[NO SPEECH]'].includes(t.toUpperCase()))
      .join(' ')
      .trim();
    const detectedLanguage = normalizeDetectedLanguage(
      results[0]?.detectedLanguage,
      combinedTranscript
    );
    return { transcript: combinedTranscript, detectedLanguage };
  };

  const geminiSttKeys = Array.from(
    new Set([cfg.geminiSttApiKey, cfg.geminiApiKey].filter(Boolean))
  );
  const geminiSttModels = Array.from(
    new Set(
      [
        cfg.sttModel,
        cfg.sttFallbackModel,
        'gemini-3.5-flash-lite',
        'gemini-3-flash-preview',
      ].filter((m) => Boolean(m) && m !== 'gemini-3.1-flash-lite')
    )
  );

  const attempts: Array<{
    label: string;
    cooldownKey: string;
    run: () => Promise<{ transcript: string; detectedLanguage: string }>;
  }> = [];

  const pushGeminiSttKeyAttempts = (apiKey: string, keyIdx: number) => {
    for (const model of geminiSttModels) {
      attempts.push({
        label: model,
        cooldownKey: `stt:${model}:k${keyIdx}`,
        run: () => runSegmented((seg) => tryGeminiSttSegment(seg, model, apiKey)),
      });
    }
  };

  const pushGroqSttAttempts = () => {
    if (cfg.groqApiKey) {
      attempts.push({
        label: `groq/${cfg.groqSttModel}`,
        cooldownKey: `stt:groq/${cfg.groqSttModel}`,
        run: () =>
          runSegmented((seg) =>
            callGroqSttSegment(seg, mimeType, cfg.groqApiKey, cfg.groqSttModel)
          ),
      });
    }
  };

  if (preferGroq) {
    pushGroqSttAttempts();
    geminiSttKeys.forEach((apiKey, keyIdx) => pushGeminiSttKeyAttempts(apiKey, keyIdx));
  } else {
    // try primary Gemini model first, then fast Groq Whisper before slower secondary Gemini models
    if (geminiSttKeys[0] && geminiSttModels[0]) {
      attempts.push({
        label: geminiSttModels[0],
        cooldownKey: `stt:${geminiSttModels[0]}:k0`,
        run: () =>
          runSegmented((seg) => tryGeminiSttSegment(seg, geminiSttModels[0], geminiSttKeys[0])),
      });
    }
    pushGroqSttAttempts();
    if (geminiSttKeys[0]) {
      for (const model of geminiSttModels.slice(1)) {
        attempts.push({
          label: model,
          cooldownKey: `stt:${model}:k0`,
          run: () => runSegmented((seg) => tryGeminiSttSegment(seg, model, geminiSttKeys[0])),
        });
      }
    }
    geminiSttKeys.slice(1).forEach((apiKey, idx) => pushGeminiSttKeyAttempts(apiKey, idx + 1));
  }

  if (attempts.length === 0) {
    throw new UpstreamQuotaError(
      'No STT API key configured (set GROQ_API_KEY or GEMINI_API_KEY).',
      503
    );
  }

  let transcript = '';
  let detectedSourceLang = sourceLangHint === 'Auto-Detect' ? 'English' : sourceLangHint;
  let modelUsed = attempts[0].label;
  let warning: string | undefined;
  let lastErr: unknown;

  for (let i = 0; i < attempts.length; i += 1) {
    const candidate = attempts[i];
    if (isModelCoolingDown(candidate.cooldownKey) && i < attempts.length - 1) {
      continue;
    }
    try {
      const out = await candidate.run();
      const cleanedOut = out.transcript.replace(/^["']|["']$/g, '').trim();
      if (
        !cleanedOut ||
        ['[SILENT]', '[INAUDIBLE]', '[NO SPEECH]'].includes(cleanedOut.toUpperCase())
      ) {
        if (i < attempts.length - 1) {
          console.info(`[VaaniBridge] STT (${candidate.label}) returned empty/silent; trying next fallback.`);
          continue;
        }
      }
      modelUsed = candidate.label;
      transcript = cleanedOut;
      detectedSourceLang = out.detectedLanguage;
      if (i > 0 && modelUsed !== attempts[0].label) {
        warning = `Primary STT (${attempts[0].label}) unavailable; switched to fallback (${modelUsed}).`;
      }
      break;
    } catch (err) {
      lastErr = err;
      markModelRateLimited(candidate.cooldownKey, err);
      const reason = isRateLimitError(err)
        ? 'rate limit reached'
        : `status ${getHttpStatusFromError(err) || 'timeout'}`;
      console.info(`[VaaniBridge] STT (${candidate.label}) skipped (${reason}); trying next fallback.`);
    }
  }

  if (!transcript && lastErr) {
    const status = isRateLimitError(lastErr) ? 429 : 502;
    throw new UpstreamQuotaError(
      status === 429
        ? 'Speech-to-text API rate limit reached. Please wait a few seconds and try again.'
        : `Speech-to-text failed: ${extractErrorMessage(lastErr)}`,
      status
    );
  }

  const durationMs = Math.round(performance.now() - startedAt);
  const cleaned = transcript.replace(/^["']|["']$/g, '').trim();

  if (
    !cleaned ||
    cleaned.toUpperCase() === '[SILENT]' ||
    cleaned.toUpperCase() === '[INAUDIBLE]' ||
    cleaned.toUpperCase() === '[NO SPEECH]'
  ) {
    throw new PipelineValidationError(
      'No intelligible speech detected in the recording. Check your microphone or speak closer to it.',
      422
    );
  }

  return {
    transcript: cleaned,
    detectedSourceLang,
    vadStats: vad.vadStats,
    modelUsed,
    durationMs,
    warning,
  };
}

export async function runTranslation(
  transcript: string,
  sourceLang: string,
  targetLang: string,
  onDelta?: (delta: string, partialText: string) => void,
  onAttemptStart?: () => void
): Promise<TranslationResult> {
  const cfg = getServerConfig();
  const startedAt = performance.now();

  const systemInstruction = [
    `You are a real-time speech translator converting spoken ${sourceLang} into natural, accurate ${targetLang}.`,
    'Rules:',
    '1. Preserve proper nouns, names, dates, and times accurately.',
    '2. Convert spoken numbers and South Asian quantity words into clear digits/units in the target language (e.g., "teen sau pachaas rupaye" -> "350 rupees", "dedh lakh" -> "150,000").',
    '3. Handle mixed-language code-switched speech (e.g., Hinglish) idiomatically rather than word-for-word literal translation.',
    '4. If the target language is "Hindi" (not Hinglish), write standard Hindi in Devanagari script.',
    '5. Output ONLY the translated text without quotes, markdown, or commentary.',
  ].join('\n');

  const tryGeminiTranslate = async (
    model: string,
    timeoutMs: number,
    apiKey: string
  ): Promise<string> => {
    const aiBeta = getGeminiBetaClient(apiKey);
    const supportsMinimalThinking =
      model.includes('gemini-3-flash-preview') || model.includes('gemini-3.1');
    const config = {
      systemInstruction,
      ...(supportsMinimalThinking
        ? { thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL } }
        : {}),
    };

    if (onDelta) {
      return withTimeout(
        (async () => {
          const stream = await aiBeta.models.generateContentStream({
            model,
            contents: transcript,
            config,
          });
          let full = '';
          for await (const chunk of stream) {
            const piece = chunk.text || '';
            if (piece) {
              full += piece;
              onDelta(piece, full);
            }
          }
          return full.trim();
        })(),
        timeoutMs,
        `Gemini Translation (${model})`
      );
    }

    const response = await withTimeout(
      aiBeta.models.generateContent({
        model,
        contents: transcript,
        config,
      }),
      timeoutMs,
      `Gemini Translation (${model})`
    );
    return (response.text || '').trim();
  };

  const preferGroq =
    Boolean(cfg.groqApiKey) &&
    (cfg.translationProvider === 'groq' ||
      (cfg.translationProvider === 'auto' && !cfg.hasExplicitGeminiTranslationKey));

  const geminiTransKeys = Array.from(
    new Set([cfg.geminiTranslationApiKey, cfg.geminiApiKey].filter(Boolean))
  );
  const geminiTransModels = Array.from(
    new Set(
      [
        cfg.translationModel,
        'gemini-3-flash-preview',
        cfg.translationFallbackModel,
        'gemini-3.5-flash-lite',
        'gemini-3.5-flash',
      ].filter((m) => Boolean(m) && m !== 'gemini-3.1-flash-lite' && m !== 'gemini-3.8-flash')
    )
  );
  const groqTransModels = Array.from(
    new Set(
      [
        cfg.groqTranslationModel,
        cfg.groqTranslationFallbackModel,
        'openai/gpt-oss-20b',
        'openai/gpt-oss-120b',
      ].filter(Boolean)
    )
  );

  const attempts: Array<{ label: string; cooldownKey: string; run: () => Promise<string> }> = [];

  const pushGeminiTransKeyAttempts = (apiKey: string, keyIdx: number) => {
    for (const model of geminiTransModels) {
      attempts.push({
        label: model,
        cooldownKey: `trans:${model}:k${keyIdx}`,
        run: () => tryGeminiTranslate(model, 5500, apiKey),
      });
    }
  };

  const pushGroqTransAttempts = () => {
    if (cfg.groqApiKey) {
      for (const gm of groqTransModels) {
        attempts.push({
          label: `groq/${gm}`,
          cooldownKey: `trans:groq/${gm}`,
          run: () =>
            callGroqTranslationStream(
              transcript,
              sourceLang,
              targetLang,
              cfg.groqApiKey,
              gm,
              onDelta
            ),
        });
      }
    }
  };

  if (preferGroq) {
    pushGroqTransAttempts();
    geminiTransKeys.forEach((apiKey, keyIdx) => pushGeminiTransKeyAttempts(apiKey, keyIdx));
  } else {
    if (geminiTransKeys[0]) pushGeminiTransKeyAttempts(geminiTransKeys[0], 0);
    pushGroqTransAttempts();
    geminiTransKeys.slice(1).forEach((apiKey, idx) => pushGeminiTransKeyAttempts(apiKey, idx + 1));
  }

  if (attempts.length === 0) {
    throw new UpstreamQuotaError(
      'No translation API key configured (set GROQ_API_KEY or GEMINI_API_KEY).',
      503
    );
  }

  let translation = '';
  let modelUsed = attempts[0].label;
  let warning: string | undefined;
  let lastErr: unknown;

  for (let i = 0; i < attempts.length; i += 1) {
    const candidate = attempts[i];
    if (isModelCoolingDown(candidate.cooldownKey) && i < attempts.length - 1) {
      continue;
    }
    try {
      if (onAttemptStart) onAttemptStart();
      modelUsed = candidate.label;
      const out = (await candidate.run()).trim();
      if (!out) {
        throw new Error(`Translation (${candidate.label}) returned an empty response`);
      }
      translation = out;
      if (i > 0 && modelUsed !== attempts[0].label) {
        warning = `Primary translation (${attempts[0].label}) fell back to ${modelUsed}.`;
      }
      break;
    } catch (err) {
      lastErr = err;
      markModelRateLimited(candidate.cooldownKey, err);
      const reason = isRateLimitError(err)
        ? 'rate limit reached'
        : `status ${getHttpStatusFromError(err) || 'timeout'}`;
      console.info(
        `[VaaniBridge] Translation (${candidate.label}) skipped (${reason}); trying next fallback.`
      );
    }
  }

  const durationMs = Math.round(performance.now() - startedAt);
  if (!translation) {
    const status = lastErr && isRateLimitError(lastErr) ? 429 : 502;
    throw new UpstreamQuotaError(
      status === 429
        ? 'Translation API rate limit reached. Please retry in a moment.'
        : `Translation failed: ${lastErr ? extractErrorMessage(lastErr) : 'Empty response'}`,
      status
    );
  }

  return {
    translation,
    modelUsed,
    durationMs,
    warning,
  };
}

export async function runTextToSpeech(
  text: string,
  targetLang: string,
  voiceName?: VoiceName
): Promise<TtsResult> {
  const cfg = getServerConfig();
  const chosenVoice = voiceName || cfg.defaultVoice;
  const startedAt = performance.now();

  const tryGeminiTts = async (model: string, apiKey: string): Promise<string> => {
    const aiBeta = getGeminiBetaClient(apiKey);
    const supportsSpeechMetadata = model.includes('3.8');
    const textPart = supportsSpeechMetadata
      ? {
          text,
          speechMetadata: {
            style: `Natural, warm conversational speech in ${targetLang} with clear pronunciation of names and numbers`,
          },
        }
      : { text };
    const response = await withTimeout(
      aiBeta.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [textPart],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: mapVoiceToGemini(chosenVoice) },
            },
          },
        },
      }),
      8000,
      `Gemini TTS (${model})`
    );
    const part = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!part?.data) throw new Error('Gemini TTS returned no audio payload');
    const wavBuf = ensureWavBuffer(Buffer.from(part.data, 'base64'), part.mimeType);
    return wavBuf.toString('base64');
  };

  const isEnglishTarget = targetLang.toLowerCase().includes('english');
  const attempts: Array<{ label: string; cooldownKey: string; run: () => Promise<string> }> = [];

  const addGroqTts = () => {
    if (cfg.groqApiKey && isEnglishTarget) {
      attempts.push({
        label: `groq/${cfg.groqTtsModel}`,
        cooldownKey: `tts:groq/${cfg.groqTtsModel}`,
        run: async () => {
          const wav = await callGroqTts(text, chosenVoice, cfg.groqApiKey, cfg.groqTtsModel);
          return wav.toString('base64');
        },
      });
    }
  };

  const addCartesiaTts = () => {
    if (cfg.cartesiaApiKey) {
      attempts.push({
        label: 'cartesia/sonic-2',
        cooldownKey: 'tts:cartesia/sonic-2',
        run: async () => {
          const wav = await callCartesiaTts(text, targetLang, cfg.cartesiaApiKey);
          return wav.toString('base64');
        },
      });
    }
  };

  const geminiTtsKeys = Array.from(
    new Set([cfg.geminiApiKey, cfg.geminiTranslationApiKey, cfg.geminiSttApiKey].filter(Boolean))
  );
  const geminiTtsModels = Array.from(
    new Set(['gemini-2.5-flash-preview-tts', cfg.ttsModel, cfg.ttsFallbackModel].filter(Boolean))
  );

  const addGeminiTts = () => {
    geminiTtsKeys.forEach((apiKey, keyIdx) => {
      for (const model of geminiTtsModels) {
        attempts.push({
          label: model,
          cooldownKey: `tts:${model}:k${keyIdx}`,
          run: () => tryGeminiTts(model, apiKey),
        });
      }
    });
  };

  if (cfg.ttsProvider === 'gemini') {
    addGeminiTts();
    addGroqTts();
    addCartesiaTts();
  } else if (cfg.ttsProvider === 'cartesia') {
    addCartesiaTts();
    addGroqTts();
    addGeminiTts();
  } else {
    addGroqTts();
    addCartesiaTts();
    addGeminiTts();
  }

  let lastTtsErr: unknown = null;
  let rateLimited = false;

  for (let i = 0; i < attempts.length; i += 1) {
    const candidate = attempts[i];
    if (isModelCoolingDown(candidate.cooldownKey)) {
      rateLimited = true;
      continue;
    }
    try {
      const audioBase64 = await candidate.run();
      const durationMs = Math.round(performance.now() - startedAt);
      const warning =
        i > 0 && candidate.label !== attempts[0].label
          ? `Primary TTS (${attempts[0].label}) unavailable; used ${candidate.label}.`
          : undefined;
      return {
        audioBase64,
        audioMimeType: 'audio/wav',
        modelUsed: candidate.label,
        durationMs,
        fallbackToBrowserTts: false,
        warning,
      };
    } catch (err) {
      lastTtsErr = err;
      if (isRateLimitError(err)) {
        rateLimited = true;
        markModelRateLimited(candidate.cooldownKey, err);
        console.info(`[VaaniBridge] TTS (${candidate.label}) rate-limited; entered cooldown.`);
      } else {
        markModelRateLimited(candidate.cooldownKey, err);
        const reason = `status ${getHttpStatusFromError(err) || 'unavailable'}`;
        console.info(`[VaaniBridge] TTS (${candidate.label}) skipped (${reason}); using next fallback.`);
      }
    }
  }

  const durationMs = Math.round(performance.now() - startedAt);
  const reason =
    attempts.length === 0
      ? `No cloud TTS provider active for ${targetLang}; using browser SpeechSynthesis.`
      : rateLimited
        ? 'Cloud TTS quota reached; using browser SpeechSynthesis fallback.'
        : `Cloud TTS unavailable (${
            lastTtsErr ? extractErrorMessage(lastTtsErr).slice(0, 100) : 'no payload'
          }); using browser SpeechSynthesis fallback.`;

  return {
    audioBase64: null,
    audioMimeType: null,
    modelUsed: 'browser/speechSynthesis',
    durationMs,
    fallbackToBrowserTts: true,
    warning: reason,
  };
}

export async function synthesizeSampleAudio(
  text: string,
  language: string,
  voiceName?: VoiceName
): Promise<{ audioBase64: string; audioMimeType: string; durationMs: number }> {
  const cfg = getServerConfig();
  const chosenVoice = voiceName || cfg.defaultVoice;
  const cacheKey = `${language}|${chosenVoice}|${text}`;
  const cached = sampleAudioCache.get(cacheKey);
  if (cached) {
    return {
      ...cached,
      durationMs: 1,
    };
  }

  const startedAt = performance.now();
  const isEnglishSource = language.trim().toLowerCase() === 'english';

  if (cfg.groqApiKey && isEnglishSource && !isModelCoolingDown(`tts:groq/${cfg.groqTtsModel}`)) {
    try {
      const wav = await callGroqTts(text, chosenVoice, cfg.groqApiKey, cfg.groqTtsModel);
      const result = { audioBase64: wav.toString('base64'), audioMimeType: 'audio/wav' };
      sampleAudioCache.set(cacheKey, result);
      return { ...result, durationMs: Math.round(performance.now() - startedAt) };
    } catch (err) {
      markModelRateLimited(`tts:groq/${cfg.groqTtsModel}`, err);
    }
  }

  if (cfg.cartesiaApiKey && !isModelCoolingDown('tts:cartesia/sonic-2')) {
    try {
      const wav = await callCartesiaTts(text, language, cfg.cartesiaApiKey);
      const result = { audioBase64: wav.toString('base64'), audioMimeType: 'audio/wav' };
      sampleAudioCache.set(cacheKey, result);
      return { ...result, durationMs: Math.round(performance.now() - startedAt) };
    } catch (err) {
      markModelRateLimited('tts:cartesia/sonic-2', err);
    }
  }

  const geminiSampleKeys = Array.from(
    new Set([cfg.geminiApiKey, cfg.geminiTranslationApiKey, cfg.geminiSttApiKey].filter(Boolean))
  );
  if (geminiSampleKeys.length === 0) {
    throw new PipelineValidationError(
      'Sample audio synthesis for non-English sentences requires CARTESIA_API_KEY or GEMINI_API_KEY, or use your microphone / upload audio directly.',
      503
    );
  }

  const buildSampleReq = (model: string, apiKey: string) => {
    const supportsSpeechMetadata = model.includes('3.8');
    const textPart = supportsSpeechMetadata
      ? {
          text,
          speechMetadata: {
            style: `Natural everyday spoken ${language} at normal conversational pace`,
          },
        }
      : { text };
    return getGeminiBetaClient(apiKey).models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts: [textPart],
        },
      ],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: mapVoiceToGemini(chosenVoice) },
          },
        },
      },
    });
  };

  const candidates = Array.from(
    new Set(['gemini-2.5-flash-preview-tts', cfg.ttsModel, cfg.ttsFallbackModel].filter(Boolean))
  );
  let lastErr: unknown = null;
  let triedAny = false;

  for (let keyIdx = 0; keyIdx < geminiSampleKeys.length; keyIdx += 1) {
    const apiKey = geminiSampleKeys[keyIdx];
    for (const model of candidates) {
      const cooldownKey = `tts:${model}:k${keyIdx}`;
      const isLast =
        keyIdx === geminiSampleKeys.length - 1 && model === candidates[candidates.length - 1];
      if (isModelCoolingDown(cooldownKey) && (!isLast || triedAny)) continue;
      triedAny = true;
      try {
        const response = await withTimeout(
          buildSampleReq(model, apiKey),
          10000,
          `Sample TTS (${model})`
        );
        const inlineData = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        if (inlineData?.data) {
          const wavBuf = ensureWavBuffer(
            Buffer.from(inlineData.data, 'base64'),
            inlineData.mimeType
          );
          const result = {
            audioBase64: wavBuf.toString('base64'),
            audioMimeType: 'audio/wav',
          };
          sampleAudioCache.set(cacheKey, result);
          return {
            ...result,
            durationMs: Math.round(performance.now() - startedAt),
          };
        }
      } catch (err) {
        lastErr = err;
        markModelRateLimited(cooldownKey, err);
      }
    }
  }

  if (lastErr && isRateLimitError(lastErr)) {
    throw new UpstreamQuotaError(
      'Cloud sample TTS quota temporarily exhausted. Please record directly with your microphone or upload an audio clip.',
      429
    );
  }
  throw new UpstreamQuotaError(
    lastErr
      ? extractErrorMessage(lastErr)
      : 'All TTS models are currently in rate-limit cooldown. Please use microphone or upload audio.',
    429
  );
}

function findNextSentenceBoundary(text: string, minChars = 32): number {
  if (text.length < minChars) return -1;
  const searchArea = text.slice(minChars);
  const match = searchArea.match(/([.!?।]+(?:\s|$)|\n+)/);
  if (!match || match.index === undefined) return -1;
  return minChars + match.index + match[0].length;
}

export async function runSpeechTranslationPipelineStream(
  params: {
    audioBuffer: Buffer;
    mimeType: string;
    sourceLang: string;
    targetLang: string;
    voiceName?: VoiceName;
  },
  emit: StreamEventEmitter
): Promise<TranslateSpeechResponse> {
  const warnings: string[] = [];

  emit('stage', {
    stage: 'stt',
    message: 'Analyzing speech (VAD) & detecting spoken language...',
  });

  const stt = await runSpeechToText(
    params.audioBuffer,
    params.mimeType,
    params.sourceLang,
    (vadStats) => emit('vad', vadStats)
  );
  if (stt.warning) warnings.push(stt.warning);

  emit('stt', {
    transcript: stt.transcript,
    detectedSourceLang: stt.detectedSourceLang,
    vadStats: stt.vadStats,
    sttMs: stt.durationMs,
    modelUsed: stt.modelUsed,
    warning: stt.warning,
  });

  emit('stage', {
    stage: 'translation',
    message: `Translating ${stt.detectedSourceLang} → ${params.targetLang}...`,
  });

  let ttsTasks: Array<{
    index: number;
    text: string;
    promise: Promise<TtsResult>;
    done: boolean;
    result?: TtsResult;
  }> = [];
  let dispatchedLen = 0;
  let nextEmittedChunkIdx = 0;
  let flushChain = Promise.resolve();
  let streamEpoch = 0;

  const flushReadyTtsChunks = (epoch: number) => {
    flushChain = flushChain.then(async () => {
      if (epoch !== streamEpoch) return;
      while (nextEmittedChunkIdx < ttsTasks.length && ttsTasks[nextEmittedChunkIdx].done) {
        const task = ttsTasks[nextEmittedChunkIdx];
        const res = task.result!;
        if (res.warning && !warnings.includes(res.warning)) {
          warnings.push(res.warning);
        }
        emit('tts_chunk', {
          index: task.index,
          text: task.text,
          audioBase64: res.audioBase64,
          audioMimeType: res.audioMimeType,
          fallbackToBrowserTts: res.fallbackToBrowserTts,
          ttsMs: res.durationMs,
          modelUsed: res.modelUsed,
          warning: res.warning,
        });
        nextEmittedChunkIdx += 1;
      }
    });
  };

  const enqueueTtsChunk = (chunkText: string) => {
    const clean = chunkText.trim();
    if (!clean) return;
    const epoch = streamEpoch;
    const index = ttsTasks.length;
    const task: (typeof ttsTasks)[number] = {
      index,
      text: clean,
      done: false,
      promise: runTextToSpeech(clean, params.targetLang, params.voiceName).then((res) => {
        if (epoch !== streamEpoch) return res;
        task.done = true;
        task.result = res;
        flushReadyTtsChunks(epoch);
        return res;
      }),
    };
    ttsTasks.push(task);
  };

  const translated = await runTranslation(
    stt.transcript,
    stt.detectedSourceLang,
    params.targetLang,
    (delta, partialText) => {
      emit('translation_delta', { delta, partialText });

      let safety = 0;
      while (safety < 6) {
        safety += 1;
        const uncommitted = partialText.slice(dispatchedLen);
        const boundary = findNextSentenceBoundary(uncommitted, 32);
        if (boundary === -1) break;
        const chunkText = uncommitted.slice(0, boundary).trim();
        dispatchedLen += boundary;
        if (chunkText) {
          enqueueTtsChunk(chunkText);
        }
      }
    },
    () => {
      streamEpoch += 1;
      ttsTasks = [];
      dispatchedLen = 0;
      nextEmittedChunkIdx = 0;
    }
  );
  if (translated.warning) warnings.push(translated.warning);

  emit('translation', {
    translation: translated.translation,
    translationMs: translated.durationMs,
    modelUsed: translated.modelUsed,
    warning: translated.warning,
  });

  emit('stage', {
    stage: 'tts',
    message: `Synthesizing ${params.targetLang} voice output...`,
  });

  const remainingText = translated.translation.slice(dispatchedLen).trim();
  if (remainingText) {
    enqueueTtsChunk(remainingText);
  } else if (ttsTasks.length === 0 && translated.translation.trim()) {
    enqueueTtsChunk(translated.translation.trim());
  }

  const ttsStartedTailAt = performance.now();
  const chunkResults = await Promise.all(ttsTasks.map((t) => t.promise));
  await flushChain;
  const ttsTailMs = Math.round(performance.now() - ttsStartedTailAt);

  const wavBuffers: Buffer[] = [];
  let anyBrowserFallback = chunkResults.length === 0;
  let lastTtsModel = 'browser/speechSynthesis';
  let lastAudioMimeType: string | null = null;
  let totalChunkTtsMs = 0;

  for (const res of chunkResults) {
    totalChunkTtsMs += res.durationMs;
    lastTtsModel = res.modelUsed;
    if (res.fallbackToBrowserTts || !res.audioBase64) {
      anyBrowserFallback = true;
    } else {
      const buf = ensureWavBuffer(Buffer.from(res.audioBase64, 'base64'), res.audioMimeType || 'audio/wav');
      wavBuffers.push(buf);
      lastAudioMimeType = 'audio/wav';
    }
  }

  const mergedAudioBase64 =
    !anyBrowserFallback && wavBuffers.length > 0
      ? concatWavBuffers(wavBuffers).toString('base64')
      : null;

  const chunksDeliveredAudio =
    nextEmittedChunkIdx > 0 && !anyBrowserFallback && Boolean(mergedAudioBase64);

  const effectiveTtsMs =
    chunkResults.length > 1
      ? Math.max(ttsTailMs, chunkResults[0]?.durationMs || 0)
      : totalChunkTtsMs;

  emit('tts', {
    audioBase64: chunksDeliveredAudio ? null : mergedAudioBase64,
    audioMimeType: mergedAudioBase64 ? lastAudioMimeType || 'audio/wav' : null,
    fallbackToBrowserTts: anyBrowserFallback || !mergedAudioBase64,
    ttsMs: effectiveTtsMs,
    modelUsed: lastTtsModel,
    warning: warnings.find((w) => w.toLowerCase().includes('tts')),
  });

  const serverTotalMs = stt.durationMs + translated.durationMs + effectiveTtsMs;

  console.log(
    `[VaaniBridge] ${stt.detectedSourceLang} -> ${params.targetLang} | ` +
      `VAD=${stt.vadStats.activeSpeechSec}s/${stt.vadStats.inputDurationSec}s (${stt.vadStats.segmentCount} seg) | ` +
      `STT=${stt.durationMs}ms (${stt.modelUsed}) | ` +
      `Translate=${translated.durationMs}ms (${translated.modelUsed}) | ` +
      `TTS=${effectiveTtsMs}ms (${lastTtsModel}, ${chunkResults.length} chunk) | ` +
      `ServerTotal=${serverTotalMs}ms`
  );

  const fullResult: TranslateSpeechResponse = {
    transcript: stt.transcript,
    detectedSourceLang: stt.detectedSourceLang,
    translation: translated.translation,
    audioBase64: mergedAudioBase64,
    audioMimeType: mergedAudioBase64 ? lastAudioMimeType || 'audio/wav' : null,
    fallbackToBrowserTts: anyBrowserFallback || !mergedAudioBase64,
    warnings,
    vadStats: stt.vadStats,
    modelsUsed: {
      stt: stt.modelUsed,
      translation: translated.modelUsed,
      tts: lastTtsModel,
    },
    timings: {
      sttMs: stt.durationMs,
      translationMs: translated.durationMs,
      ttsMs: effectiveTtsMs,
      serverTotalMs,
    },
  };

  emit('complete', chunksDeliveredAudio ? { ...fullResult, audioBase64: null } : fullResult);
  return fullResult;
}

export async function runSpeechTranslationPipeline(params: {
  audioBuffer: Buffer;
  mimeType: string;
  sourceLang: string;
  targetLang: string;
  voiceName?: VoiceName;
}): Promise<TranslateSpeechResponse> {
  return runSpeechTranslationPipelineStream(params, () => {});
}
