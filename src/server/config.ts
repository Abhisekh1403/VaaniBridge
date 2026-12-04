import type { PublicAppConfig, VoiceName } from '../types/translator.ts';

const VALID_VOICES: VoiceName[] = ['hannah', 'troy', 'diana', 'austin', 'daniel', 'autumn'];
export type ProviderMode = 'auto' | 'gemini' | 'groq';
export type TtsProviderMode = 'auto' | 'gemini' | 'groq' | 'cartesia';

export const SUPPORTED_LANGUAGES = [
  'Auto-Detect',
  'Hinglish (Hindi + English)',
  'Hindi',
  'English',
  'Spanish',
  'French',
  'German',
  'Tamil',
  'Telugu',
  'Bengali',
  'Marathi',
  'Japanese',
];

function normalizeConfiguredLang(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const lower = trimmed.toLowerCase();
  const exact = SUPPORTED_LANGUAGES.find((lang) => lang.toLowerCase() === lower);
  if (exact) return exact;
  if (lower.includes('hinglish')) return 'Hinglish (Hindi + English)';
  const prefix = SUPPORTED_LANGUAGES.find(
    (lang) => lang !== 'Auto-Detect' && lang.toLowerCase().startsWith(lower)
  );
  return prefix || fallback;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseCliPort(): number | null {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--port' || arg === '-p') {
      const val = parsePositiveInt(args[i + 1], 0);
      if (val > 0) return val;
    } else if (arg.startsWith('--port=')) {
      const val = parsePositiveInt(arg.slice(7), 0);
      if (val > 0) return val;
    }
  }
  return null;
}

function parseVoice(raw: string | undefined): VoiceName {
  const lower = raw?.trim().toLowerCase();
  if (lower && (VALID_VOICES as string[]).includes(lower)) {
    return lower as VoiceName;
  }
  return 'hannah';
}

function parseProviderMode(raw: string | undefined): ProviderMode {
  const val = raw?.trim().toLowerCase();
  if (val === 'gemini' || val === 'groq' || val === 'auto') {
    return val;
  }
  return 'auto';
}

function parseTtsProviderMode(raw: string | undefined): TtsProviderMode {
  const val = raw?.trim().toLowerCase();
  if (val === 'gemini' || val === 'groq' || val === 'cartesia' || val === 'auto') {
    return val;
  }
  return 'auto';
}

export interface ServerConfig {
  port: number;
  geminiApiKey: string;
  geminiSttApiKey: string;
  geminiTranslationApiKey: string;
  hasExplicitGeminiSttKey: boolean;
  hasExplicitGeminiTranslationKey: boolean;
  groqApiKey: string;
  cartesiaApiKey: string;
  sttProvider: ProviderMode;
  translationProvider: ProviderMode;
  ttsProvider: TtsProviderMode;
  defaultSourceLang: string;
  defaultTargetLang: string;
  maxSentenceSeconds: number;
  sttModel: string;
  sttFallbackModel: string;
  groqSttModel: string;
  translationModel: string;
  translationFallbackModel: string;
  groqTranslationModel: string;
  groqTranslationFallbackModel: string;
  groqTtsModel: string;
  ttsModel: string;
  ttsFallbackModel: string;
  defaultVoice: VoiceName;
}

export function getServerConfig(): ServerConfig {
  const geminiApiKey = process.env.GEMINI_API_KEY?.trim() || '';
  const explicitSttKey = process.env.GEMINI_STT_API_KEY?.trim() || '';
  const explicitTransKey = process.env.GEMINI_TRANSLATION_API_KEY?.trim() || '';
  const geminiSttApiKey = explicitSttKey || geminiApiKey;
  const geminiTranslationApiKey = explicitTransKey || geminiApiKey;

  const cliPort = parseCliPort();
  const appPort = parsePositiveInt(process.env.APP_PORT, 0);
  const resolvedPort =
    cliPort ??
    (appPort > 0
      ? appPort
      : process.env.NODE_ENV === 'production'
        ? parsePositiveInt(process.env.PORT, 3000)
        : 3000);

  return {
    port: resolvedPort,
    geminiApiKey,
    geminiSttApiKey,
    geminiTranslationApiKey,
    hasExplicitGeminiSttKey: Boolean(explicitSttKey),
    hasExplicitGeminiTranslationKey: Boolean(explicitTransKey),
    groqApiKey: process.env.GROQ_API_KEY?.trim() || '',
    cartesiaApiKey: process.env.CARTESIA_API_KEY?.trim() || '',
    sttProvider: parseProviderMode(process.env.STT_PROVIDER),
    translationProvider: parseProviderMode(process.env.TRANSLATION_PROVIDER),
    ttsProvider: parseTtsProviderMode(process.env.TTS_PROVIDER),
    defaultSourceLang: normalizeConfiguredLang(
      process.env.DEFAULT_SOURCE_LANG,
      'Hinglish (Hindi + English)'
    ),
    defaultTargetLang: normalizeConfiguredLang(process.env.DEFAULT_TARGET_LANG, 'English'),
    maxSentenceSeconds: parsePositiveInt(process.env.MAX_SENTENCE_SECONDS, 30),
    sttModel: process.env.STT_MODEL?.trim() || 'gemini-3.5-transcribe',
    sttFallbackModel: process.env.STT_FALLBACK_MODEL?.trim() || 'gemini-3.5-flash-lite',
    groqSttModel: process.env.GROQ_STT_MODEL?.trim() || 'whisper-large-v3-turbo',
    translationModel: process.env.TRANSLATION_MODEL?.trim() || 'gemini-3-flash-preview',
    translationFallbackModel:
      process.env.TRANSLATION_FALLBACK_MODEL?.trim() || 'gemini-3.5-flash-lite',
    groqTranslationModel: process.env.GROQ_TRANSLATION_MODEL?.trim() || 'openai/gpt-oss-20b',
    groqTranslationFallbackModel:
      process.env.GROQ_TRANSLATION_FALLBACK_MODEL?.trim() || 'openai/gpt-oss-120b',
    groqTtsModel: process.env.GROQ_TTS_MODEL?.trim() || 'canopylabs/orpheus-v1-english',
    ttsModel: process.env.TTS_MODEL?.trim() || 'gemini-2.5-flash-preview-tts',
    ttsFallbackModel: process.env.TTS_FALLBACK_MODEL?.trim() || 'gemini-3.8-flash-lite-tts',
    defaultVoice: parseVoice(process.env.TTS_VOICE?.trim()),
  };
}

export function getPublicConfig(): PublicAppConfig {
  const cfg = getServerConfig();
  return {
    defaultSourceLang: cfg.defaultSourceLang,
    defaultTargetLang: cfg.defaultTargetLang,
    maxSentenceSeconds: cfg.maxSentenceSeconds,
    sttProvider:
      cfg.hasExplicitGeminiSttKey && cfg.sttProvider === 'auto' ? 'gemini' : cfg.sttProvider,
    translationProvider:
      cfg.hasExplicitGeminiTranslationKey && cfg.translationProvider === 'auto'
        ? 'gemini'
        : cfg.translationProvider,
    ttsProvider: cfg.ttsProvider,
    sttModel: cfg.sttModel,
    sttFallbackModel: cfg.sttFallbackModel,
    groqSttModel: cfg.groqSttModel,
    translationModel: cfg.translationModel,
    translationFallbackModel: cfg.translationFallbackModel,
    groqTranslationModel: cfg.groqTranslationModel,
    groqTranslationFallbackModel: cfg.groqTranslationFallbackModel,
    groqTtsModel: cfg.groqTtsModel,
    ttsModel: cfg.ttsModel,
    ttsFallbackModel: cfg.ttsFallbackModel,
    defaultVoice: cfg.defaultVoice,
    supportedLanguages: SUPPORTED_LANGUAGES,
    supportedVoices: VALID_VOICES,
    groqConfigured: Boolean(cfg.groqApiKey),
    geminiConfigured: Boolean(cfg.geminiApiKey || cfg.geminiSttApiKey || cfg.geminiTranslationApiKey),
    cartesiaConfigured: Boolean(cfg.cartesiaApiKey),
  };
}
