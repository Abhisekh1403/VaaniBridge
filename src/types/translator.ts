export type VoiceName = 'hannah' | 'troy' | 'diana' | 'austin' | 'daniel' | 'autumn';

export interface PublicAppConfig {
  defaultSourceLang: string;
  defaultTargetLang: string;
  maxSentenceSeconds: number;
  sttProvider: 'auto' | 'gemini' | 'groq';
  translationProvider: 'auto' | 'gemini' | 'groq';
  ttsProvider: 'auto' | 'gemini' | 'groq' | 'cartesia';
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
  supportedLanguages: string[];
  supportedVoices: VoiceName[];
  groqConfigured: boolean;
  geminiConfigured: boolean;
  cartesiaConfigured: boolean;
}

export interface VadStats {
  analyzedByBackendVad: boolean;
  inputDurationSec: number;
  activeSpeechSec: number;
  silenceTrimmedSec: number;
  segmentCount: number;
}

export interface StageTimings {
  sttMs: number;
  translationMs: number;
  ttsMs: number;
  serverTotalMs: number;
}

export interface ClientTimings extends StageTimings {
  speechEndToPlaybackMs: number;
  networkAndDecodeMs: number;
  audioDurationSeconds: number;
}

export interface TtsChunkEvent {
  index: number;
  text: string;
  audioBase64: string | null;
  audioMimeType: string | null;
  fallbackToBrowserTts: boolean;
  ttsMs: number;
  modelUsed: string;
  warning?: string;
}

export interface TranslateSpeechResponse {
  transcript: string;
  detectedSourceLang: string;
  translation: string;
  audioBase64: string | null;
  audioMimeType: string | null;
  fallbackToBrowserTts: boolean;
  warnings: string[];
  vadStats?: VadStats;
  modelsUsed: {
    stt: string;
    translation: string;
    tts: string;
  };
  timings: StageTimings;
}

export interface TestSentenceCase {
  id: string;
  category: 'Standard' | 'Numbers & Amounts' | 'Names & Dates' | 'Code-Switched' | 'Background / Pause' | 'Long / Complex';
  sourceLang: string;
  targetLang: string;
  spokenText: string;
  referenceTranslation: string;
  difficultyNote: string;
}

export interface BenchmarkRunResult {
  id: string;
  category: TestSentenceCase['category'];
  spokenText: string;
  referenceTranslation: string;
  transcript: string;
  translation: string;
  sttMs: number;
  translationMs: number;
  ttsMs: number;
  serverTotalMs: number;
  endToEndMs: number;
  modelsUsed: {
    stt: string;
    translation: string;
    tts: string;
  };
  status: 'pass' | 'partial' | 'error';
  errorMessage?: string;
}
