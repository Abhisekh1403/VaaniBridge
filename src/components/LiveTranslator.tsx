import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  Loader2,
  Mic,
  Play,
  Square,
  Upload,
  Volume2,
} from 'lucide-react';
import {
  useSpeechRecorder,
  type CaptureMode,
  type RecordedAudioResult,
} from '../hooks/useSpeechRecorder.ts';
import { convertBlobToWav16k } from '../utils/audioWav.ts';
import type {
  ClientTimings,
  PublicAppConfig,
  StageTimings,
  TranslateSpeechResponse,
  TtsChunkEvent,
  VadStats,
  VoiceName,
} from '../types/translator.ts';

interface HistoryItem {
  id: string;
  timestamp: string;
  sourceLang: string;
  targetLang: string;
  transcript: string;
  translation: string;
  timings: ClientTimings;
}

interface LiveTranslatorProps {
  config: PublicAppConfig;
  resetSignal: number;
}

type StreamPhase = 'idle' | 'uploading' | 'stt' | 'translation' | 'tts' | 'complete';

const LANG_CODE_MAP: Record<string, string> = {
  English: 'en-US',
  Hindi: 'hi-IN',
  'Hinglish (Hindi + English)': 'hi-IN',
  Spanish: 'es-ES',
  French: 'fr-FR',
  German: 'de-DE',
  Tamil: 'ta-IN',
  Telugu: 'te-IN',
  Bengali: 'bn-IN',
  Marathi: 'mr-IN',
  Japanese: 'ja-JP',
};

function base64ToBlob(base64: string, mimeType = 'audio/wav'): Blob {
  const byteChars = atob(base64);
  const byteNums = new Uint8Array(byteChars.length);
  for (let i = 0; i < byteChars.length; i += 1) {
    byteNums[i] = byteChars.charCodeAt(i);
  }
  return new Blob([byteNums], { type: mimeType });
}

function findWavDataOffset(bytes: Uint8Array): number {
  for (let i = 12; i <= bytes.length - 8; i += 1) {
    if (
      bytes[i] === 0x64 && // 'd'
      bytes[i + 1] === 0x61 && // 'a'
      bytes[i + 2] === 0x74 && // 't'
      bytes[i + 3] === 0x61 // 'a'
    ) {
      return i + 8;
    }
  }
  return 44;
}

function isRiffWav(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 44 &&
    bytes[0] === 0x52 && // 'R'
    bytes[1] === 0x49 && // 'I'
    bytes[2] === 0x46 && // 'F'
    bytes[3] === 0x46 // 'F'
  );
}

function concatWavBase64ToBlob(base64Chunks: string[]): Blob | null {
  const decoded: Uint8Array<ArrayBuffer>[] = [];
  for (const b64 of base64Chunks) {
    if (!b64) continue;
    const byteChars = atob(b64);
    const bytes = new Uint8Array(new ArrayBuffer(byteChars.length));
    for (let i = 0; i < byteChars.length; i += 1) {
      bytes[i] = byteChars.charCodeAt(i);
    }
    if (isRiffWav(bytes)) {
      decoded.push(bytes);
    }
  }

  if (decoded.length === 0) return null;
  if (decoded.length === 1) {
    return new Blob([decoded[0]], { type: 'audio/wav' });
  }

  const first = decoded[0];
  const headerSize = findWavDataOffset(first);
  const pcmParts: Uint8Array[] = [first.subarray(headerSize)];
  let totalPcmLen = pcmParts[0].length;

  for (let i = 1; i < decoded.length; i += 1) {
    const chunk = decoded[i];
    const offset = findWavDataOffset(chunk);
    const pcm = chunk.subarray(offset);
    pcmParts.push(pcm);
    totalPcmLen += pcm.length;
  }

  const merged = new Uint8Array(new ArrayBuffer(headerSize + totalPcmLen));
  merged.set(first.subarray(0, headerSize), 0);
  let writeOffset = headerSize;
  for (const part of pcmParts) {
    merged.set(part, writeOffset);
    writeOffset += part.length;
  }

  const view = new DataView(merged.buffer);
  view.setUint32(4, merged.length - 8, true);
  view.setUint32(headerSize - 4, totalPcmLen, true);

  return new Blob([merged], { type: 'audio/wav' });
}

export function LiveTranslator({ config, resetSignal }: LiveTranslatorProps) {
  const targetLanguages = config.supportedLanguages.filter((l) => l !== 'Auto-Detect');
  const maxSeconds = config.maxSentenceSeconds || 30;

  const [sourceLang, setSourceLang] = useState(config.defaultSourceLang);
  const [targetLang, setTargetLang] = useState(config.defaultTargetLang);
  const [voiceName, setVoiceName] = useState<VoiceName>(config.defaultVoice);
  const [captureMode, setCaptureMode] = useState<CaptureMode>('vad-auto');
  const userTouchedPrefsRef = useRef(false);

  const [isProcessing, setIsProcessing] = useState(false);
  const [streamPhase, setStreamPhase] = useState<StreamPhase>('idle');
  const [translationDone, setTranslationDone] = useState(false);
  const [ttsStreamedChunks, setTtsStreamedChunks] = useState(0);
  const [processingStage, setProcessingStage] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [liveTranscript, setLiveTranscript] = useState<string>('');
  const [liveTranslation, setLiveTranslation] = useState<string>('');
  const [liveDetectedLang, setLiveDetectedLang] = useState<string | null>(null);
  const [langSwitchNotice, setLangSwitchNotice] = useState<string | null>(null);
  const [liveVadStats, setLiveVadStats] = useState<VadStats | null>(null);
  const [liveStageTimings, setLiveStageTimings] = useState<Partial<StageTimings>>({});
  const [liveModels, setLiveModels] = useState<
    Partial<{ stt: string; translation: string; tts: string }>
  >({});
  const [liveWarnings, setLiveWarnings] = useState<string[]>([]);

  const [result, setResult] = useState<TranslateSpeechResponse | null>(null);
  const [clientTimings, setClientTimings] = useState<ClientTimings | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const [isPlayingAudio, setIsPlayingAudio] = useState(false);
  const [history, setHistory] = useState<HistoryItem[]>([]);

  const [autoSpeak, setAutoSpeak] = useState(true);
  const autoSpeakRef = useRef(true);
  autoSpeakRef.current = autoSpeak;

  const replayAudioRef = useRef<HTMLAudioElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const levelHistoryRef = useRef<number[]>(new Array(44).fill(0.04));
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  // playback queue + unlocked AudioContext for zero-click automatic voice output
  const playbackCtxRef = useRef<AudioContext | null>(null);
  const activeBufferSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const activeUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const ttsSafetyTimerRef = useRef<number | null>(null);
  const audioQueueRef = useRef<TtsChunkEvent[]>([]);
  const isQueuePlayingRef = useRef<boolean>(false);
  const activeChunkAudioRef = useRef<HTMLAudioElement | null>(null);
  const chunkObjectUrlsRef = useRef<string[]>([]);
  const firstPlaybackPerfMsRef = useRef<number | null>(null);
  const speechEndPerfMsRef = useRef<number>(0);

  useEffect(() => {
    if (userTouchedPrefsRef.current) return;
    if (config.supportedLanguages.includes(config.defaultSourceLang)) {
      setSourceLang(config.defaultSourceLang);
    }
    if (config.supportedLanguages.includes(config.defaultTargetLang)) {
      setTargetLang(config.defaultTargetLang);
    }
    if (config.supportedVoices.includes(config.defaultVoice)) {
      setVoiceName(config.defaultVoice);
    }
  }, [
    config.defaultSourceLang,
    config.defaultTargetLang,
    config.defaultVoice,
    config.supportedLanguages,
    config.supportedVoices,
  ]);

  const replaceAudioUrl = useCallback((nextUrl: string | null) => {
    if (audioUrlRef.current) {
      URL.revokeObjectURL(audioUrlRef.current);
    }
    audioUrlRef.current = nextUrl;
    setAudioUrl(nextUrl);
  }, []);

  const unlockPlaybackAudio = useCallback(() => {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtx) {
        if (!playbackCtxRef.current || playbackCtxRef.current.state === 'closed') {
          playbackCtxRef.current = new AudioCtx();
        }
        const ctx = playbackCtxRef.current;
        if (ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
        const silentBuf = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = silentBuf;
        src.connect(ctx.destination);
        src.start(0);
      }
      if ('speechSynthesis' in window) {
        window.speechSynthesis.resume();
      }
    } catch {
      // ignore if browser restricts audio init
    }
  }, []);

  const stopQueuedAudio = useCallback(() => {
    audioQueueRef.current = [];
    isQueuePlayingRef.current = false;
    if (ttsSafetyTimerRef.current !== null) {
      window.clearTimeout(ttsSafetyTimerRef.current);
      ttsSafetyTimerRef.current = null;
    }
    if (activeBufferSourceRef.current) {
      try {
        activeBufferSourceRef.current.onended = null;
        activeBufferSourceRef.current.stop();
        activeBufferSourceRef.current.disconnect();
      } catch {
        // already stopped
      }
      activeBufferSourceRef.current = null;
    }
    if (activeChunkAudioRef.current) {
      activeChunkAudioRef.current.pause();
      activeChunkAudioRef.current = null;
    }
    if (replayAudioRef.current && !replayAudioRef.current.paused) {
      replayAudioRef.current.pause();
      replayAudioRef.current.currentTime = 0;
    }
    activeUtteranceRef.current = null;
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    for (const u of chunkObjectUrlsRef.current) {
      URL.revokeObjectURL(u);
    }
    chunkObjectUrlsRef.current = [];
    setIsPlayingAudio(false);
  }, []);

  useEffect(() => {
    if (resetSignal > 0) {
      userTouchedPrefsRef.current = false;
      stopQueuedAudio();
      replaceAudioUrl(null);
      setErrorMessage(null);
      setResult(null);
      setClientTimings(null);
      setLiveTranscript('');
      setLiveTranslation('');
      setLiveDetectedLang(null);
      setLangSwitchNotice(null);
      setLiveVadStats(null);
      setLiveStageTimings({});
      setLiveModels({});
      setLiveWarnings([]);
      setStreamPhase('idle');
      setTranslationDone(false);
      setTtsStreamedChunks(0);
      setHistory([]);
    }
  }, [resetSignal, replaceAudioUrl, stopQueuedAudio]);

  // Only tear down audio & object URLs on component unmount, never when audioUrl changes!
  useEffect(() => {
    return () => {
      stopQueuedAudio();
      if (audioUrlRef.current) {
        URL.revokeObjectURL(audioUrlRef.current);
        audioUrlRef.current = null;
      }
      if (playbackCtxRef.current && playbackCtxRef.current.state !== 'closed') {
        playbackCtxRef.current.close().catch(() => {});
      }
    };
  }, [stopQueuedAudio]);

  const pumpAudioQueue = useCallback(
    (playbackLang: string) => {
      if (isQueuePlayingRef.current || audioQueueRef.current.length === 0) return;

      const chunk = audioQueueRef.current.shift()!;
      isQueuePlayingRef.current = true;

      const markFirstPlayback = () => {
        if (firstPlaybackPerfMsRef.current === null) {
          firstPlaybackPerfMsRef.current = performance.now();
          const e2eMs = Math.round(firstPlaybackPerfMsRef.current - speechEndPerfMsRef.current);
          setClientTimings((prev) =>
            prev
              ? {
                  ...prev,
                  speechEndToPlaybackMs: e2eMs,
                  networkAndDecodeMs: Math.max(0, e2eMs - prev.serverTotalMs),
                }
              : prev
          );
        }
      };

      const finishChunk = () => {
        if (ttsSafetyTimerRef.current !== null) {
          window.clearTimeout(ttsSafetyTimerRef.current);
          ttsSafetyTimerRef.current = null;
        }
        isQueuePlayingRef.current = false;
        activeChunkAudioRef.current = null;
        activeBufferSourceRef.current = null;
        activeUtteranceRef.current = null;
        if (audioQueueRef.current.length > 0) {
          pumpAudioQueue(playbackLang);
        } else {
          setIsPlayingAudio(false);
        }
      };

      const speakWithSpeechSynthesis = (textToSpeak: string) => {
        if (!('speechSynthesis' in window) || !textToSpeak.trim()) {
          markFirstPlayback();
          finishChunk();
          return;
        }
        try {
          window.speechSynthesis.resume();
        } catch {
          // ignore
        }
        const utterance = new SpeechSynthesisUtterance(textToSpeak);
        utterance.lang = LANG_CODE_MAP[playbackLang] || 'en-US';
        activeUtteranceRef.current = utterance;
        let completed = false;
        const doneOnce = () => {
          if (completed) return;
          completed = true;
          finishChunk();
        };
        utterance.onstart = () => {
          setIsPlayingAudio(true);
          markFirstPlayback();
        };
        utterance.onend = doneOnce;
        utterance.onerror = () => {
          markFirstPlayback();
          doneOnce();
        };
        ttsSafetyTimerRef.current = window.setTimeout(() => {
          markFirstPlayback();
          doneOnce();
        }, Math.max(5000, textToSpeak.length * 140));
        window.speechSynthesis.speak(utterance);
      };

      const playViaHtmlAudio = (wavBlob: Blob) => {
        const chunkUrl = URL.createObjectURL(wavBlob);
        chunkObjectUrlsRef.current.push(chunkUrl);

        const audio = new Audio(chunkUrl);
        activeChunkAudioRef.current = audio;

        audio.onplaying = () => {
          setIsPlayingAudio(true);
          markFirstPlayback();
        };
        audio.onended = () => finishChunk();
        audio.onerror = () => speakWithSpeechSynthesis(chunk.text);
        audio.play().catch(() => {
          speakWithSpeechSynthesis(chunk.text);
        });
      };

      if (chunk.audioBase64 && !chunk.fallbackToBrowserTts) {
        const byteChars = atob(chunk.audioBase64);
        const byteNums = new Uint8Array(byteChars.length);
        for (let i = 0; i < byteChars.length; i += 1) {
          byteNums[i] = byteChars.charCodeAt(i);
        }
        const wavBlob = new Blob([byteNums], {
          type: chunk.audioMimeType || 'audio/wav',
        });

        const ctx = playbackCtxRef.current;
        if (ctx && ctx.state !== 'closed') {
          const playBuffer = async () => {
            try {
              if (ctx.state === 'suspended') {
                await ctx.resume();
              }
              const audioBuffer = await ctx.decodeAudioData(byteNums.buffer.slice(0));
              const source = ctx.createBufferSource();
              source.buffer = audioBuffer;
              source.connect(ctx.destination);
              activeBufferSourceRef.current = source;
              source.onended = () => finishChunk();
              setIsPlayingAudio(true);
              markFirstPlayback();
              source.start(0);
            } catch {
              playViaHtmlAudio(wavBlob);
            }
          };
          void playBuffer();
        } else {
          playViaHtmlAudio(wavBlob);
        }
      } else {
        speakWithSpeechSynthesis(chunk.text);
      }
    },
    []
  );

  const speakFullWithBrowserFallback = useCallback(
    (text: string, lang: string) => {
      if (!('speechSynthesis' in window)) return;
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = LANG_CODE_MAP[lang] || 'en-US';
      utterance.onstart = () => setIsPlayingAudio(true);
      utterance.onend = () => setIsPlayingAudio(false);
      utterance.onerror = () => setIsPlayingAudio(false);
      window.speechSynthesis.speak(utterance);
    },
    []
  );

  const submitAudioToBackend = useCallback(
    async (
      rawBlob: Blob,
      rawMimeType: string,
      speechEndPerfMs: number,
      audioDurationSeconds: number
    ) => {
      const requestedSourceLang = sourceLang;

      stopQueuedAudio();
      speechEndPerfMsRef.current = speechEndPerfMs;
      firstPlaybackPerfMsRef.current = null;

      setIsProcessing(true);
      setStreamPhase('uploading');
      setTranslationDone(false);
      setTtsStreamedChunks(0);
      setErrorMessage(null);
      setResult(null);
      setClientTimings(null);
      setLiveTranscript('');
      setLiveTranslation('');
      setLiveDetectedLang(null);
      setLangSwitchNotice(null);
      setLiveVadStats(null);
      setLiveStageTimings({});
      setLiveModels({});
      setLiveWarnings([]);
      setProcessingStage('Preparing 16 kHz PCM audio & uploading...');

      try {
        const prepared = await convertBlobToWav16k(rawBlob, rawMimeType);

        const formData = new FormData();
        const mimeLower = prepared.mimeType.toLowerCase();
        const ext = mimeLower.includes('wav')
          ? 'wav'
          : mimeLower.includes('mp3') || mimeLower.includes('mpeg')
            ? 'mp3'
            : mimeLower.includes('mp4') || mimeLower.includes('m4a') || mimeLower.includes('aac')
              ? 'm4a'
              : mimeLower.includes('ogg') || mimeLower.includes('opus')
                ? 'ogg'
                : mimeLower.includes('flac')
                  ? 'flac'
                  : 'webm';
        formData.append('audio', prepared.blob, `speech.${ext}`);
        formData.append('sourceLang', requestedSourceLang);
        formData.append('targetLang', targetLang);
        formData.append('voiceName', voiceName);

        const response = await fetch('/api/translate-speech-stream', {
          method: 'POST',
          body: formData,
        });

        const contentType = response.headers.get('content-type') || '';
        if (!response.ok && !contentType.includes('text/event-stream')) {
          const errJson = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(errJson.error || `Server returned HTTP ${response.status}`);
        }

        if (!response.body) {
          throw new Error('Streaming response body not available in this browser.');
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let sseBuffer = '';
        let finalPayload: TranslateSpeechResponse | null = null;
        let effectiveDetectedLang = requestedSourceLang;
        let receivedAnyTtsChunk = false;

        // keep streamed audio chunks around so we can still build a replay WAV if SSE cuts off early
        const streamedWavBase64: string[] = [];
        let streamedAudioMimeType: string | null = null;
        let streamedFallbackToBrowserTts = true;
        let streamedTranscript = '';
        let streamedTranslation = '';
        let receivedTranslationEvent = false;
        let streamedVadStats: VadStats | undefined;
        const streamedModels = {
          stt: 'unknown',
          translation: 'unknown',
          tts: 'browser/speechSynthesis',
        };
        const streamedTimings = {
          sttMs: 0,
          translationMs: 0,
          ttsMs: 0,
          serverTotalMs: 0,
        };
        const streamedWarnings: string[] = [];

        class StreamServerError extends Error {
          constructor(message: string) {
            super(message);
            this.name = 'StreamServerError';
          }
        }

        const handleSseEvent = (eventName: string, rawData: string) => {
          if (!rawData) return;
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(rawData) as Record<string, unknown>;
          } catch {
            return;
          }

          if (eventName === 'error') {
            throw new StreamServerError(
              typeof parsed.error === 'string'
                ? parsed.error
                : 'Speech translation failed during streaming.'
            );
          }

          if (eventName === 'stage') {
            const st = parsed.stage as StreamPhase | undefined;
            if (st) setStreamPhase(st);
            if (typeof parsed.message === 'string') setProcessingStage(parsed.message);
            return;
          }

          if (eventName === 'vad') {
            streamedVadStats = parsed as unknown as VadStats;
            setLiveVadStats(streamedVadStats);
            return;
          }

          if (eventName === 'stt') {
            const transcript = typeof parsed.transcript === 'string' ? parsed.transcript : '';
            const detected =
              typeof parsed.detectedSourceLang === 'string'
                ? parsed.detectedSourceLang
                : requestedSourceLang;
            const sttMs = typeof parsed.sttMs === 'number' ? parsed.sttMs : undefined;
            const modelUsed = typeof parsed.modelUsed === 'string' ? parsed.modelUsed : undefined;
            const warning = typeof parsed.warning === 'string' ? parsed.warning : undefined;

            streamedTranscript = transcript;
            effectiveDetectedLang = detected;
            if (parsed.vadStats && typeof parsed.vadStats === 'object') {
              streamedVadStats = parsed.vadStats as VadStats;
            }
            setLiveTranscript(transcript);
            setLiveDetectedLang(detected);

            if (config.supportedLanguages.includes(detected) && detected !== requestedSourceLang) {
              setSourceLang(detected);
              setLangSwitchNotice(
                requestedSourceLang === 'Auto-Detect'
                  ? `Auto-detected ${detected}`
                  : `Auto-detected ${detected} — switched from ${requestedSourceLang}`
              );
            }

            if (sttMs !== undefined) {
              streamedTimings.sttMs = sttMs;
              setLiveStageTimings((prev) => ({ ...prev, sttMs }));
            }
            if (modelUsed) {
              streamedModels.stt = modelUsed;
              setLiveModels((prev) => ({ ...prev, stt: modelUsed }));
            }
            if (warning && !streamedWarnings.includes(warning)) {
              streamedWarnings.push(warning);
              setLiveWarnings((prev) => [...prev, warning]);
            }
            return;
          }

          if (eventName === 'translation_delta') {
            const partialText = typeof parsed.partialText === 'string' ? parsed.partialText : '';
            if (partialText) {
              streamedTranslation = partialText;
              setLiveTranslation(partialText);
            }
            return;
          }

          if (eventName === 'translation') {
            const translation = typeof parsed.translation === 'string' ? parsed.translation : '';
            const translationMs =
              typeof parsed.translationMs === 'number' ? parsed.translationMs : undefined;
            const modelUsed = typeof parsed.modelUsed === 'string' ? parsed.modelUsed : undefined;
            const warning = typeof parsed.warning === 'string' ? parsed.warning : undefined;

            receivedTranslationEvent = true;
            streamedTranslation = translation;
            setTranslationDone(true);
            setLiveTranslation(translation);
            if (translationMs !== undefined) {
              streamedTimings.translationMs = translationMs;
              setLiveStageTimings((prev) => ({ ...prev, translationMs }));
            }
            if (modelUsed) {
              streamedModels.translation = modelUsed;
              setLiveModels((prev) => ({ ...prev, translation: modelUsed }));
            }
            if (warning && !streamedWarnings.includes(warning)) {
              streamedWarnings.push(warning);
              setLiveWarnings((prev) => [...prev, warning]);
            }
            return;
          }

          if (eventName === 'tts_chunk') {
            const chunk = parsed as unknown as TtsChunkEvent;
            receivedAnyTtsChunk = true;
            setTtsStreamedChunks((n) => n + 1);
            if (chunk.audioBase64 && !chunk.fallbackToBrowserTts) {
              streamedWavBase64.push(chunk.audioBase64);
              streamedAudioMimeType = chunk.audioMimeType || 'audio/wav';
              streamedFallbackToBrowserTts = false;
            }
            if (chunk.modelUsed) {
              streamedModels.tts = chunk.modelUsed;
              setLiveModels((prev) => ({ ...prev, tts: chunk.modelUsed }));
            }
            if (chunk.warning && !streamedWarnings.includes(chunk.warning)) {
              streamedWarnings.push(chunk.warning);
              setLiveWarnings((prev) =>
                prev.includes(chunk.warning!) ? prev : [...prev, chunk.warning!]
              );
            }
            if (autoSpeakRef.current) {
              audioQueueRef.current.push(chunk);
              pumpAudioQueue(targetLang);
            }
            return;
          }

          if (eventName === 'tts') {
            const ttsMs = typeof parsed.ttsMs === 'number' ? parsed.ttsMs : undefined;
            const modelUsed = typeof parsed.modelUsed === 'string' ? parsed.modelUsed : undefined;
            const warning = typeof parsed.warning === 'string' ? parsed.warning : undefined;
            if (typeof parsed.fallbackToBrowserTts === 'boolean') {
              streamedFallbackToBrowserTts = parsed.fallbackToBrowserTts;
            }
            if (ttsMs !== undefined) {
              streamedTimings.ttsMs = ttsMs;
              setLiveStageTimings((prev) => ({ ...prev, ttsMs }));
            }
            if (modelUsed) {
              streamedModels.tts = modelUsed;
              setLiveModels((prev) => ({ ...prev, tts: modelUsed }));
            }
            if (warning && !streamedWarnings.includes(warning)) {
              streamedWarnings.push(warning);
              setLiveWarnings((prev) => (prev.includes(warning) ? prev : [...prev, warning]));
            }
            if (
              autoSpeakRef.current &&
              !receivedAnyTtsChunk &&
              streamedTranslation.trim() &&
              (typeof parsed.audioBase64 === 'string' || parsed.fallbackToBrowserTts)
            ) {
              receivedAnyTtsChunk = true;
              audioQueueRef.current.push({
                index: 0,
                text: streamedTranslation,
                audioBase64: typeof parsed.audioBase64 === 'string' ? parsed.audioBase64 : null,
                audioMimeType:
                  typeof parsed.audioMimeType === 'string' ? parsed.audioMimeType : null,
                fallbackToBrowserTts: Boolean(parsed.fallbackToBrowserTts),
                ttsMs: ttsMs ?? 0,
                modelUsed: modelUsed || 'browser/speechSynthesis',
                warning,
              });
              pumpAudioQueue(targetLang);
            }
            return;
          }

          if (eventName === 'complete') {
            finalPayload = parsed as unknown as TranslateSpeechResponse;
            setStreamPhase('complete');
          }
        };

        const processSseFrames = (frames: string[]) => {
          for (const frame of frames) {
            if (!frame.trim()) continue;
            let eventName = 'message';
            const dataLines: string[] = [];
            for (const line of frame.split('\n')) {
              if (line.startsWith('event:')) {
                eventName = line.slice(6).trim();
              } else if (line.startsWith('data:')) {
                dataLines.push(line.slice(5).trim());
              }
            }
            if (dataLines.length > 0) {
              handleSseEvent(eventName, dataLines.join('\n'));
            }
          }
        };

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) {
              const tail = decoder.decode().replace(/\r\n/g, '\n');
              if (tail) sseBuffer += tail;
              break;
            }
            sseBuffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

            const frames = sseBuffer.split(/\n{2,}/);
            sseBuffer = frames.pop() || '';
            processSseFrames(frames);
          }

          if (sseBuffer.trim()) {
            processSseFrames(sseBuffer.split(/\n{2,}/));
          }
        } catch (streamErr) {
          if (streamErr instanceof StreamServerError) {
            throw streamErr;
          }
          // Network or proxy stream interruption: fall through to recovery / JSON fallback below
        }

        if (!finalPayload) {
          if (receivedTranslationEvent && streamedTranslation.trim() && streamedTranscript.trim()) {
            streamedTimings.serverTotalMs =
              streamedTimings.sttMs + streamedTimings.translationMs + streamedTimings.ttsMs;
            finalPayload = {
              transcript: streamedTranscript,
              detectedSourceLang: effectiveDetectedLang,
              translation: streamedTranslation,
              audioBase64: null,
              audioMimeType: streamedWavBase64.length > 0 ? streamedAudioMimeType || 'audio/wav' : null,
              fallbackToBrowserTts:
                streamedWavBase64.length === 0 ? true : streamedFallbackToBrowserTts,
              warnings: streamedWarnings,
              vadStats: streamedVadStats,
              modelsUsed: streamedModels,
              timings: streamedTimings,
            };
            setStreamPhase('complete');
          } else {
            // fall back to standard JSON endpoint if SSE dropped before finishing
            setProcessingStage('Reconnecting via standard endpoint...');
            const fallbackForm = new FormData();
            fallbackForm.append('audio', prepared.blob, `speech.${ext}`);
            fallbackForm.append('sourceLang', requestedSourceLang);
            fallbackForm.append('targetLang', targetLang);
            fallbackForm.append('voiceName', voiceName);

            const fallbackRes = await fetch('/api/translate-speech', {
              method: 'POST',
              body: fallbackForm,
            });
            const fallbackData = (await fallbackRes.json().catch(() => ({}))) as
              | TranslateSpeechResponse
              | { error?: string };

            if (!fallbackRes.ok || !('translation' in fallbackData)) {
              throw new Error(
                ('error' in fallbackData && typeof fallbackData.error === 'string'
                  ? fallbackData.error
                  : null) || 'Stream ended before translation completed.'
              );
            }

            finalPayload = fallbackData;
            if (
              config.supportedLanguages.includes(finalPayload.detectedSourceLang) &&
              finalPayload.detectedSourceLang !== requestedSourceLang
            ) {
              setSourceLang(finalPayload.detectedSourceLang);
              setLangSwitchNotice(
                requestedSourceLang === 'Auto-Detect'
                  ? `Auto-detected ${finalPayload.detectedSourceLang}`
                  : `Auto-detected ${finalPayload.detectedSourceLang} — switched from ${requestedSourceLang}`
              );
            }
            setTranslationDone(true);
            setStreamPhase('complete');
          }
        }

        const payload = finalPayload as TranslateSpeechResponse;
        setResult(payload);
        setLiveTranscript(payload.transcript);
        setLiveTranslation(payload.translation);
        setLiveDetectedLang(payload.detectedSourceLang);
        setLiveStageTimings(payload.timings);
        setLiveModels(payload.modelsUsed);
        setLiveWarnings(payload.warnings);

        let replayBlob: Blob | null = null;
        if (payload.audioBase64 && !payload.fallbackToBrowserTts) {
          replayBlob = base64ToBlob(payload.audioBase64, payload.audioMimeType || 'audio/wav');
        } else if (streamedWavBase64.length > 0 && !payload.fallbackToBrowserTts) {
          replayBlob = concatWavBase64ToBlob(streamedWavBase64);
        }

        replaceAudioUrl(replayBlob ? URL.createObjectURL(replayBlob) : null);

        const effectiveDur =
          audioDurationSeconds > 0
            ? audioDurationSeconds
            : payload.vadStats?.inputDurationSec || 0;

        // queue full audio if no individual chunks came over SSE
        if (
          autoSpeakRef.current &&
          !receivedAnyTtsChunk &&
          (payload.audioBase64 || payload.fallbackToBrowserTts)
        ) {
          audioQueueRef.current.push({
            index: 0,
            text: payload.translation,
            audioBase64: payload.audioBase64,
            audioMimeType: payload.audioMimeType,
            fallbackToBrowserTts: payload.fallbackToBrowserTts,
            ttsMs: payload.timings.ttsMs,
            modelUsed: payload.modelsUsed.tts,
          });
          pumpAudioQueue(targetLang);
        }

        const playbackEndPerf = firstPlaybackPerfMsRef.current ?? performance.now();
        const totalClientMs = Math.round(playbackEndPerf - speechEndPerfMs);
        const networkAndDecodeMs = Math.max(0, totalClientMs - payload.timings.serverTotalMs);
        const measured: ClientTimings = {
          ...payload.timings,
          speechEndToPlaybackMs: totalClientMs,
          networkAndDecodeMs,
          audioDurationSeconds: effectiveDur,
        };
        setClientTimings(measured);
        setHistory((prev) => [
          {
            id: crypto.randomUUID(),
            timestamp: new Date().toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit',
            }),
            sourceLang: payload.detectedSourceLang || effectiveDetectedLang,
            targetLang,
            transcript: payload.transcript,
            translation: payload.translation,
            timings: measured,
          },
          ...prev.slice(0, 9),
        ]);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : 'Unexpected failure during speech translation.';
        setErrorMessage(msg);
      } finally {
        setIsProcessing(false);
        setProcessingStage('');
      }
    },
    [
      config.supportedLanguages,
      pumpAudioQueue,
      replaceAudioUrl,
      sourceLang,
      stopQueuedAudio,
      targetLang,
      voiceName,
    ]
  );

  const handleRecordingComplete = useCallback(
    (recorded: RecordedAudioResult) => {
      if (recorded.isLikelySilent) {
        setErrorMessage(
          `Silent or empty audio detected (peak level ${(recorded.peakRms * 100).toFixed(1)}%, duration ${recorded.durationSeconds.toFixed(1)}s). Speak clearly near your microphone before stopping.`
        );
        return;
      }
      submitAudioToBackend(
        recorded.blob,
        recorded.mimeType,
        recorded.speechEndPerfMs,
        recorded.durationSeconds
      );
    },
    [submitAudioToBackend]
  );

  const { isRecording, elapsedSeconds, rmsLevel, vadStatus, startRecording, stopRecording } =
    useSpeechRecorder({
      maxSeconds,
      captureMode,
      onAutoComplete: handleRecordingComplete,
      onError: (msg) => setErrorMessage(msg),
    });

  // live waveform bar meter
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bars = levelHistoryRef.current;
    if (isRecording) {
      bars.shift();
      bars.push(Math.max(0.05, rmsLevel));
    } else {
      for (let i = 0; i < bars.length; i += 1) {
        bars[i] = 0.04;
      }
    }

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const gap = 3;
    const barWidth = (w - gap * (bars.length - 1)) / bars.length;

    for (let i = 0; i < bars.length; i += 1) {
      const amp = bars[i];
      const barHeight = Math.max(3, amp * (h - 6));
      const x = i * (barWidth + gap);
      const y = (h - barHeight) / 2;

      ctx.fillStyle = isRecording
        ? vadStatus === 'trailing-silence'
          ? '#D97706'
          : '#2563EB'
        : '#CBD5E1';
      ctx.beginPath();
      ctx.roundRect(x, y, barWidth, barHeight, 2);
      ctx.fill();
    }
  }, [isRecording, rmsLevel, vadStatus]);

  const handleSwapDirection = () => {
    userTouchedPrefsRef.current = true;
    const nextTarget =
      sourceLang === 'Auto-Detect'
        ? config.defaultSourceLang === 'Auto-Detect'
          ? 'Hinglish (Hindi + English)'
          : config.defaultSourceLang
        : sourceLang;
    setSourceLang(targetLang);
    setTargetLang(nextTarget);
    setLangSwitchNotice(null);
  };

  const handleFileUpload = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    unlockPlaybackAudio();
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file) return;

    if (file.size < 800) {
      setErrorMessage('Uploaded audio file is empty or too small.');
      return;
    }

    const speechEndPerfMs = performance.now();
    await submitAudioToBackend(file, file.type || 'audio/wav', speechEndPerfMs, 0);
  };

  const handleQuickDemoSample = async () => {
    unlockPlaybackAudio();
    setIsProcessing(true);
    setStreamPhase('uploading');
    setErrorMessage(null);
    setProcessingStage('Synthesizing sample Hinglish audio...');
    try {
      const sampleText = 'Kal subah das baje meeting hai, Rahul ko bata dena.';
      const synthRes = await fetch('/api/synthesize-sample', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: sampleText,
          language: 'Hinglish (Hindi + English)',
          voiceName,
        }),
      });
      const synthData = (await synthRes.json()) as {
        audioBase64?: string;
        audioMimeType?: string;
        error?: string;
      };
      if (!synthRes.ok || !synthData.audioBase64) {
        throw new Error(synthData.error || 'Failed to synthesize sample clip.');
      }

      const byteChars = atob(synthData.audioBase64);
      const bytes = new Uint8Array(byteChars.length);
      for (let i = 0; i < byteChars.length; i += 1) {
        bytes[i] = byteChars.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: synthData.audioMimeType || 'audio/wav' });
      const speechEndPerfMs = performance.now();
      await submitAudioToBackend(blob, synthData.audioMimeType || 'audio/wav', speechEndPerfMs, 3.2);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Sample test failed.');
      setIsProcessing(false);
      setStreamPhase('idle');
      setProcessingStage('');
    }
  };

  const replayAudio = () => {
    unlockPlaybackAudio();
    stopQueuedAudio();
    if (audioUrl && replayAudioRef.current) {
      replayAudioRef.current.currentTime = 0;
      replayAudioRef.current.play().catch(() => {
        if (result?.translation) speakFullWithBrowserFallback(result.translation, targetLang);
      });
    } else if (result?.translation) {
      speakFullWithBrowserFallback(result.translation, targetLang);
    }
  };

  const displayedSttMs = clientTimings?.sttMs ?? liveStageTimings.sttMs;
  const displayedTrMs = clientTimings?.translationMs ?? liveStageTimings.translationMs;
  const displayedTtsMs = clientTimings?.ttsMs ?? liveStageTimings.ttsMs;

  const partialServerMs =
    (displayedSttMs || 0) + (displayedTrMs || 0) + (displayedTtsMs || 0) || 1;
  const sttPct =
    displayedSttMs !== undefined ? Math.round((displayedSttMs / partialServerMs) * 100) : 0;
  const trPct =
    displayedTrMs !== undefined ? Math.round((displayedTrMs / partialServerMs) * 100) : 0;
  const ttsPct =
    displayedTtsMs !== undefined ? Math.max(0, 100 - sttPct - trPct) : 0;

  const displayedTranscript = result?.transcript || liveTranscript;
  const displayedTranslation = result?.translation || liveTranslation;
  const displayedWarnings = result?.warnings ?? liveWarnings;
  const displayedVad = result?.vadStats ?? liveVadStats;

  // translation + voice stream run together once STT wraps up
  const sttDone = Boolean(displayedTranscript);
  const sttActive = isProcessing && (streamPhase === 'uploading' || streamPhase === 'stt');
  const transDone = translationDone || streamPhase === 'complete';
  const transActive = isProcessing && sttDone && !transDone;
  const ttsDone = streamPhase === 'complete';
  const ttsActive = isProcessing && sttDone && !ttsDone;

  const steps = [
    { key: 'stt', label: '1. VAD & Speech-to-Text', active: sttActive, done: sttDone },
    { key: 'tr', label: '2. Streaming Translation', active: transActive, done: transDone },
    {
      key: 'tts',
      label:
        ttsStreamedChunks > 0
          ? `3. Parallel Voice (${ttsStreamedChunks} chunk${ttsStreamedChunks === 1 ? '' : 's'})`
          : '3. Parallel Voice Stream',
      active: ttsActive,
      done: ttsDone,
    },
  ];

  return (
    <div className="space-y-6">
      {/* language & VAD settings */}
      <section className="bg-white border border-slate-200 rounded-xl p-5">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-end">
          <div className="lg:col-span-3">
            <label htmlFor="source-lang" className="block text-xs font-medium text-slate-600 mb-1.5">
              You speak in (auto-corrected)
            </label>
            <select
              id="source-lang"
              value={sourceLang}
              onChange={(e) => {
                userTouchedPrefsRef.current = true;
                setSourceLang(e.target.value);
                setLangSwitchNotice(null);
              }}
              disabled={isRecording || isProcessing}
              className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              {config.supportedLanguages.map((lang) => (
                <option key={lang} value={lang}>
                  {lang}
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-1 flex justify-center">
            <button
              type="button"
              onClick={handleSwapDirection}
              disabled={isRecording || isProcessing}
              title="Swap Option A / Option B direction"
              aria-label="Swap source and target languages"
              className="h-10 w-10 inline-flex items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100 hover:text-slate-900 transition-colors disabled:opacity-50"
            >
              <ArrowLeftRight className="w-4 h-4" />
            </button>
          </div>

          <div className="lg:col-span-3">
            <label htmlFor="target-lang" className="block text-xs font-medium text-slate-600 mb-1.5">
              System speaks back in
            </label>
            <select
              id="target-lang"
              value={targetLang}
              onChange={(e) => {
                userTouchedPrefsRef.current = true;
                setTargetLang(e.target.value);
              }}
              disabled={isRecording || isProcessing}
              className="w-full h-10 px-3 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              {targetLanguages.map((lang) => (
                <option key={lang} value={lang}>
                  {lang}
                </option>
              ))}
            </select>
          </div>

          <div className="lg:col-span-3">
            <span className="block text-xs font-medium text-slate-600 mb-1.5">
              Stop detection (VAD · up to {maxSeconds}s)
            </span>
            <div className="flex items-center p-1 bg-slate-100 rounded-lg h-10">
              <button
                type="button"
                onClick={() => setCaptureMode('vad-auto')}
                disabled={isRecording}
                className={`flex-1 h-8 px-2.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  captureMode === 'vad-auto'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Auto-Silence (VAD)
              </button>
              <button
                type="button"
                onClick={() => setCaptureMode('push-to-stop')}
                disabled={isRecording}
                className={`flex-1 h-8 px-2.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  captureMode === 'push-to-stop'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Push to Stop
              </button>
            </div>
          </div>

          <div className="lg:col-span-2">
            <label htmlFor="voice-select" className="block text-xs font-medium text-slate-600 mb-1.5">
              Voice
            </label>
            <select
              id="voice-select"
              value={voiceName}
              onChange={(e) => {
                userTouchedPrefsRef.current = true;
                setVoiceName(e.target.value as VoiceName);
              }}
              disabled={isRecording || isProcessing}
              className="w-full h-10 px-3 text-xs bg-white border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
            >
              {config.supportedVoices.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* mic controls + waveform */}
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-col md:flex-row items-center justify-between gap-6">
          <div className="flex items-center gap-5 w-full md:w-auto">
            <button
              type="button"
              onClick={() => {
                unlockPlaybackAudio();
                if (isRecording) {
                  stopRecording();
                } else {
                  startRecording();
                }
              }}
              disabled={isProcessing}
              className={`h-14 px-6 rounded-xl font-medium text-sm inline-flex items-center gap-3 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 ${
                isRecording
                  ? 'bg-red-600 hover:bg-red-700 text-white focus-visible:ring-red-600'
                  : 'bg-blue-600 hover:bg-blue-700 text-white focus-visible:ring-blue-600'
              } disabled:opacity-50`}
            >
              {isRecording ? (
                <>
                  <Square className="w-4 h-4 fill-current" />
                  <span>Stop Speaking</span>
                </>
              ) : (
                <>
                  <Mic className="w-5 h-5" />
                  <span>Start Speaking</span>
                </>
              )}
            </button>

            <div className="space-y-1">
              <div className="flex items-center gap-3">
                <span className="font-mono text-lg font-semibold text-slate-900 tabular-nums">
                  {elapsedSeconds.toFixed(1)}s
                </span>
                <span className="text-xs text-slate-500 font-mono tabular-nums">
                  dynamic VAD · &le; {maxSeconds}s
                </span>
              </div>
              <p className="text-xs text-slate-500">
                {isRecording
                  ? captureMode === 'vad-auto'
                    ? vadStatus === 'trailing-silence'
                      ? 'Trailing silence detected (1.35s hangover)...'
                      : vadStatus === 'speaking'
                        ? 'Speech active — stops automatically when you finish speaking'
                        : 'Listening for speech onset...'
                    : 'Recording live audio — press Stop when finished'
                  : isProcessing
                    ? processingStage
                    : 'Speak any length (3s–30s) or upload an audio clip'}
              </p>
            </div>
          </div>

          <div className="w-full md:w-72 flex items-center justify-center bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
            <canvas
              ref={canvasRef}
              width={260}
              height={44}
              aria-label="Live microphone amplitude meter"
              className="w-full h-11"
            />
          </div>

          <div className="flex items-center gap-2 shrink-0 w-full md:w-auto justify-end">
            <input
              ref={fileInputRef}
              type="file"
              accept="audio/*"
              onChange={handleFileUpload}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => {
                unlockPlaybackAudio();
                fileInputRef.current?.click();
              }}
              disabled={isRecording || isProcessing}
              className="h-10 px-4 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 inline-flex items-center gap-2 whitespace-nowrap disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Upload Audio</span>
            </button>
            <button
              type="button"
              onClick={handleQuickDemoSample}
              disabled={isRecording || isProcessing}
              className="h-10 px-4 text-xs font-medium text-slate-700 bg-slate-100 rounded-lg hover:bg-slate-200 whitespace-nowrap disabled:opacity-50"
            >
              Test Sample
            </button>
          </div>
        </div>

        {/* pipeline progress */}
        {(isProcessing || streamPhase !== 'idle') && (
          <div className="pt-3 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
            {steps.map((step) => (
              <div
                key={step.key}
                className={`px-3 py-2 rounded-lg border flex items-center justify-between ${
                  step.active
                    ? 'bg-blue-50 border-blue-200 text-blue-900 font-medium'
                    : step.done
                      ? 'bg-slate-50 border-slate-200 text-slate-800'
                      : 'bg-white border-slate-100 text-slate-400'
                }`}
              >
                <span className="truncate">{step.label}</span>
                {step.active ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-blue-600 shrink-0" />
                ) : step.done ? (
                  <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>

      {errorMessage && (
        <div
          role="alert"
          className="bg-red-50 border border-red-200 text-red-900 rounded-xl px-5 py-4 flex items-start gap-3"
        >
          <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <div className="text-sm">
            <p className="font-semibold">Translation could not be completed</p>
            <p className="text-red-800 mt-0.5">{errorMessage}</p>
          </div>
        </div>
      )}

      {displayedWarnings.length > 0 && (
        <div className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl px-5 py-3 text-sm flex items-start gap-3">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <p className="font-medium">Graceful fallback active</p>
            <p className="text-amber-800 text-xs mt-0.5">{displayedWarnings.join(' ')}</p>
          </div>
        </div>
      )}

      {/* transcript, translation & latency breakdown */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6 flex flex-col justify-between space-y-6">
          <div className="space-y-5">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 mb-2">
                <span className="font-semibold text-slate-700">What was heard</span>
                <span className="text-slate-600">
                  {langSwitchNotice ? (
                    <span className="text-blue-700 font-medium">{langSwitchNotice}</span>
                  ) : (
                    liveDetectedLang || sourceLang
                  )}
                  {displayedVad?.analyzedByBackendVad && (
                    <span className="text-slate-400 font-mono tabular-nums">
                      {' '}
                      · VAD {displayedVad.activeSpeechSec.toFixed(1)}s speech /{' '}
                      {displayedVad.silenceTrimmedSec.toFixed(1)}s trimmed ({displayedVad.segmentCount} seg)
                    </span>
                  )}
                </span>
              </div>
              <div className="min-h-20 p-4 bg-slate-50 border border-slate-200 rounded-lg text-base text-slate-900 leading-relaxed">
                {displayedTranscript ? (
                  displayedTranscript
                ) : isProcessing ? (
                  <span className="text-slate-400">
                    {streamPhase === 'uploading'
                      ? 'Preparing audio & running backend VAD...'
                      : 'Transcribing speech & detecting spoken language...'}
                  </span>
                ) : (
                  <span className="text-slate-400">
                    Your spoken sentence transcript will appear here. Even if another language is selected, VaaniBridge auto-detects what you actually spoke.
                  </span>
                )}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between text-xs text-slate-500 mb-2">
                <span className="font-semibold text-slate-700">What it means</span>
                <span>{targetLang}</span>
              </div>
              <div className="min-h-20 p-4 bg-slate-50 border border-slate-200 rounded-lg text-lg font-medium text-slate-900 leading-relaxed">
                {displayedTranslation ? (
                  <span>
                    {displayedTranslation}
                    {isProcessing && !transDone && (
                      <span className="inline-block w-1.5 h-4 ml-1 align-middle bg-blue-600" />
                    )}
                  </span>
                ) : isProcessing ? (
                  <span className="text-slate-400 font-normal text-base">
                    {sttDone
                      ? 'Streaming translation & parallel voice chunks...'
                      : 'Waiting for transcript...'}
                  </span>
                ) : (
                  <span className="text-slate-400 font-normal text-base">
                    Translated text and parallel voice chunks stream here simultaneously as clauses finish.
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* What You Hear */}
          <div className="pt-4 border-t border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <Volume2 className="w-5 h-5 text-blue-600" />
              <div>
                <p className="text-sm font-semibold text-slate-900">What you hear</p>
                <p className="text-xs text-slate-500">
                  {isPlayingAudio
                    ? 'Playing streaming voice chunk...'
                    : result
                      ? result.fallbackToBrowserTts
                        ? 'Played via browser SpeechSynthesis fallback'
                        : `Generated audio (${voiceName} · 24 kHz WAV)`
                      : isProcessing && sttDone
                        ? 'Synthesizing voice chunks in parallel with translation...'
                        : 'Begins speaking automatically as soon as the first clause finishes'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoSpeak}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setAutoSpeak(next);
                    if (next) unlockPlaybackAudio();
                    else stopQueuedAudio();
                  }}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-600"
                />
                <span>Auto-play</span>
              </label>
              {audioUrl && (
                <audio
                  ref={replayAudioRef}
                  controls
                  src={audioUrl}
                  onPlay={() => setIsPlayingAudio(true)}
                  onEnded={() => setIsPlayingAudio(false)}
                  onPause={() => setIsPlayingAudio(false)}
                  className="h-9 max-w-60"
                />
              )}
              <button
                type="button"
                onClick={replayAudio}
                disabled={!result}
                className="h-9 px-4 text-xs font-medium bg-slate-900 text-white rounded-lg hover:bg-slate-800 inline-flex items-center gap-1.5 whitespace-nowrap disabled:opacity-40"
              >
                <Play className="w-3.5 h-3.5" />
                <span>{isPlayingAudio ? 'Playing' : 'Replay'}</span>
              </button>
            </div>
          </div>
        </div>

        {/* latency breakdown */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-6 flex flex-col justify-between space-y-5">
          <div>
            <div className="flex items-baseline justify-between mb-1">
              <h2 className="text-base font-semibold text-slate-900">Where the time went</h2>
              <span className="text-xs text-slate-500">Target: &le; 10.0 s</span>
            </div>
            <p className="text-xs text-slate-500">
              Measured from end-of-speech until the first translated audio chunk begins playing.
            </p>

            {/* Primary Total Clock */}
            <div className="mt-4 p-4 bg-slate-50 border border-slate-200 rounded-lg flex items-baseline justify-between">
              <div>
                <span className="text-xs font-medium text-slate-600 block">
                  End-to-End Latency
                </span>
                <span className="text-xs text-slate-500">
                  {clientTimings
                    ? clientTimings.speechEndToPlaybackMs <= 10000
                      ? 'Within 10s target'
                      : 'Exceeded 10s target'
                    : isProcessing
                      ? 'Streaming text & voice in parallel...'
                      : 'Awaiting utterance'}
                </span>
              </div>
              <span
                className={`font-mono text-2xl font-semibold tabular-nums ${
                  clientTimings
                    ? clientTimings.speechEndToPlaybackMs <= 10000
                      ? 'text-emerald-700'
                      : 'text-amber-700'
                    : 'text-slate-400'
                }`}
              >
                {clientTimings ? `${(clientTimings.speechEndToPlaybackMs / 1000).toFixed(2)} s` : '—'}
              </span>
            </div>

            {/* Proportional Bar */}
            <div className="mt-4">
              <div className="h-2.5 w-full bg-slate-100 rounded-full overflow-hidden flex">
                {(displayedSttMs !== undefined ||
                  displayedTrMs !== undefined ||
                  displayedTtsMs !== undefined) && (
                  <>
                    <div style={{ width: `${sttPct}%` }} className="bg-blue-600" title="STT" />
                    <div
                      style={{ width: `${trPct}%` }}
                      className="bg-slate-700"
                      title="Translation"
                    />
                    <div
                      style={{ width: `${ttsPct}%` }}
                      className="bg-teal-600"
                      title="Incremental TTS"
                    />
                  </>
                )}
              </div>
            </div>

            {/* Per-Stage Table */}
            <div className="mt-4 divide-y divide-slate-100 text-sm">
              <div className="py-2.5 flex items-center justify-between">
                <div>
                  <span className="font-medium text-slate-800">1. VAD + Speech-to-Text</span>
                  <span className="block text-xs text-slate-500 font-mono">
                    {liveModels.stt ||
                      result?.modelsUsed.stt ||
                      (config.groqConfigured && config.sttProvider !== 'gemini'
                        ? `groq/${config.groqSttModel}`
                        : config.sttModel)}
                  </span>
                </div>
                <span className="font-mono font-medium text-slate-900 tabular-nums">
                  {displayedSttMs !== undefined ? `${(displayedSttMs / 1000).toFixed(2)} s` : '—'}
                </span>
              </div>

              <div className="py-2.5 flex items-center justify-between">
                <div>
                  <span className="font-medium text-slate-800">2. Streaming Translation</span>
                  <span className="block text-xs text-slate-500 font-mono">
                    {liveModels.translation ||
                      result?.modelsUsed.translation ||
                      (config.groqConfigured && config.translationProvider !== 'gemini'
                        ? `groq/${config.groqTranslationModel}`
                        : config.translationModel)}
                  </span>
                </div>
                <span className="font-mono font-medium text-slate-900 tabular-nums">
                  {displayedTrMs !== undefined ? `${(displayedTrMs / 1000).toFixed(2)} s` : '—'}
                </span>
              </div>

              <div className="py-2.5 flex items-center justify-between">
                <div>
                  <span className="font-medium text-slate-800">3. Parallel Voice Tail (TTS)</span>
                  <span className="block text-xs text-slate-500 font-mono">
                    {liveModels.tts ||
                      result?.modelsUsed.tts ||
                      (config.groqConfigured && targetLang.toLowerCase().includes('english')
                        ? `groq/${config.groqTtsModel}`
                        : config.ttsModel)}
                  </span>
                </div>
                <span className="font-mono font-medium text-slate-900 tabular-nums">
                  {displayedTtsMs !== undefined ? `${(displayedTtsMs / 1000).toFixed(2)} s` : '—'}
                </span>
              </div>

              <div className="py-2.5 flex items-center justify-between">
                <div>
                  <span className="font-medium text-slate-800">4. Network &amp; Audio Decode</span>
                  <span className="block text-xs text-slate-500">
                    PCM encode + upload + playback init
                  </span>
                </div>
                <span className="font-mono font-medium text-slate-700 tabular-nums">
                  {clientTimings
                    ? `${(clientTimings.networkAndDecodeMs / 1000).toFixed(2)} s`
                    : '—'}
                </span>
              </div>
            </div>
          </div>

          <div className="pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
            <span>Server processing total</span>
            <span className="font-mono font-medium text-slate-800 tabular-nums">
              {clientTimings ? `${clientTimings.serverTotalMs} ms` : '—'}
            </span>
          </div>
        </div>
      </section>

      {/* session history */}
      {history.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">Session turns (in-memory only)</h3>
            <span className="text-xs text-slate-500 tabular-nums">{history.length} recorded</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="py-2.5 px-4 font-medium">Time</th>
                  <th className="py-2.5 px-4 font-medium">Direction</th>
                  <th className="py-2.5 px-4 font-medium">Transcript</th>
                  <th className="py-2.5 px-4 font-medium">Translation</th>
                  <th className="py-2.5 px-4 font-medium text-right">STT</th>
                  <th className="py-2.5 px-4 font-medium text-right">Translate</th>
                  <th className="py-2.5 px-4 font-medium text-right">TTS Tail</th>
                  <th className="py-2.5 px-4 font-medium text-right">E2E Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {history.map((item) => (
                  <tr key={item.id} className="hover:bg-slate-50">
                    <td className="py-2.5 px-4 font-mono text-slate-500 tabular-nums whitespace-nowrap">
                      {item.timestamp}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">
                      {item.sourceLang.split(' ')[0]} &rarr; {item.targetLang.split(' ')[0]}
                    </td>
                    <td className="py-2.5 px-4 text-slate-800 max-w-xs truncate">{item.transcript}</td>
                    <td className="py-2.5 px-4 text-slate-900 font-medium max-w-xs truncate">
                      {item.translation}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums">
                      {(item.timings.sttMs / 1000).toFixed(2)}s
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums">
                      {(item.timings.translationMs / 1000).toFixed(2)}s
                    </td>
                    <td className="py-2.5 px-4 font-mono text-right tabular-nums">
                      {(item.timings.ttsMs / 1000).toFixed(2)}s
                    </td>
                    <td className="py-2.5 px-4 font-mono font-semibold text-right tabular-nums text-slate-900">
                      {(item.timings.speechEndToPlaybackMs / 1000).toFixed(2)}s
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
