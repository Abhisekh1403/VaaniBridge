import { GoogleGenAI } from '@google/genai';

let cachedBetaClient: GoogleGenAI | null = null;
let cachedBetaKey: string | null = null;

let cachedDefaultClient: GoogleGenAI | null = null;
let cachedDefaultKey: string | null = null;

// v1beta is needed for audio modalities & TTS config
export function getGeminiBetaClient(apiKey: string): GoogleGenAI {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is missing.');
  }
  if (!cachedBetaClient || cachedBetaKey !== apiKey) {
    cachedBetaClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
    });
    cachedBetaKey = apiKey;
  }
  return cachedBetaClient;
}

export function getGeminiClient(apiKey: string): GoogleGenAI {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is missing.');
  }
  if (!cachedDefaultClient || cachedDefaultKey !== apiKey) {
    cachedDefaultClient = new GoogleGenAI({ apiKey });
    cachedDefaultKey = apiKey;
  }
  return cachedDefaultClient;
}

export function getHttpStatusFromError(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const record = err as Record<string, unknown>;
  if (typeof record.status === 'number') return record.status;
  if (typeof record.code === 'number') return record.code;
  const msg = extractErrorMessage(err);
  if (msg.includes('429') || msg.includes('RESOURCE_EXHAUSTED')) return 429;
  if (msg.includes('403') || msg.includes('PERMISSION_DENIED')) return 403;
  if (msg.includes('400') || msg.includes('API_KEY_INVALID')) return 400;
  if (msg.includes('404') || msg.includes('NOT_FOUND')) return 404;
  return undefined;
}

export function isRateLimitError(err: unknown): boolean {
  const status = getHttpStatusFromError(err);
  if (status === 429) return true;
  const msg = extractErrorMessage(err).toUpperCase();
  return msg.includes('RATE LIMIT') || msg.includes('RESOURCE_EXHAUSTED') || msg.includes('QUOTA');
}

export function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return 'Unknown upstream error';
  }
}
