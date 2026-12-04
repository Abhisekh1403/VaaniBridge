import { useCallback, useEffect, useRef, useState } from 'react';

export type CaptureMode = 'push-to-stop' | 'vad-auto';

export interface RecordedAudioResult {
  blob: Blob;
  mimeType: string;
  durationSeconds: number;
  speechEndPerfMs: number;
  peakRms: number;
  isLikelySilent: boolean;
}

interface UseSpeechRecorderOptions {
  maxSeconds: number;
  captureMode: CaptureMode;
  onAutoComplete: (result: RecordedAudioResult) => void;
  onError: (message: string) => void;
}

const VAD_HANGOVER_MS = 1350; // give speakers ~1.35s for mid-sentence pauses
const SILENT_PEAK_THRESHOLD = 0.003;

export function useSpeechRecorder({
  maxSeconds,
  captureMode,
  onAutoComplete,
  onError,
}: UseSpeechRecorderOptions) {
  const [isRecording, setIsRecording] = useState(false);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [rmsLevel, setRmsLevel] = useState(0);
  const [vadStatus, setVadStatus] = useState<'idle' | 'waiting-speech' | 'speaking' | 'trailing-silence'>('idle');

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef<number>(0);
  const speechEndAtRef = useRef<number>(0);
  const peakRmsRef = useRef<number>(0);
  const noiseFloorRef = useRef<number>(0.003);
  const analyserRunningRef = useRef<boolean>(false);
  const speechDetectedRef = useRef<boolean>(false);
  const silenceStartedAtRef = useRef<number | null>(null);
  const isStoppingRef = useRef<boolean>(false);
  const isStartingRef = useRef<boolean>(false);

  const cleanupMedia = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') {
      audioCtxRef.current.close().catch(() => {});
      audioCtxRef.current = null;
    }
    analyserRef.current = null;
    setRmsLevel(0);
    setVadStatus('idle');
  }, []);

  useEffect(() => {
    return () => {
      cleanupMedia();
    };
  }, [cleanupMedia]);

  const stopRecording = useCallback(() => {
    if (isStoppingRef.current) return;
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;

    isStoppingRef.current = true;
    // stamp end-of-speech right when capture stops
    speechEndAtRef.current = performance.now();
    recorder.stop();
    setIsRecording(false);
  }, []);

  const startRecording = useCallback(async () => {
    if (isRecording || isStartingRef.current) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      onError('Microphone capture is not supported in this browser. Try Chrome, Edge, or Firefox over HTTPS/localhost.');
      return;
    }

    isStartingRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      streamRef.current = stream;

      const preferredTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ];
      const mimeType = preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) || '';

      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      mediaRecorderRef.current = recorder;
      chunksRef.current = [];
      peakRmsRef.current = 0;
      noiseFloorRef.current = 0.003;
      analyserRunningRef.current = false;
      speechDetectedRef.current = false;
      silenceStartedAtRef.current = null;
      isStoppingRef.current = false;

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          chunksRef.current.push(ev.data);
        }
      };

      recorder.onstop = () => {
        const finalMime = recorder.mimeType || mimeType || 'audio/webm';
        const blob = new Blob(chunksRef.current, { type: finalMime });
        const endTs = speechEndAtRef.current || performance.now();
        const durationSeconds = Math.max(0.1, (endTs - startedAtRef.current) / 1000);
        const peakRms = peakRmsRef.current;
        // only reject via peakRms if the Web Audio analyser was actively running
        const tooQuiet = analyserRunningRef.current && peakRms < SILENT_PEAK_THRESHOLD;
        const isLikelySilent = blob.size < 400 || tooQuiet || durationSeconds < 0.35;

        cleanupMedia();
        onAutoComplete({
          blob,
          mimeType: finalMime,
          durationSeconds,
          speechEndPerfMs: endTs,
          peakRms,
          isLikelySilent,
        });
      };

      // live RMS meter + adaptive silence detection
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      const audioCtx = new AudioCtx();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      audioCtxRef.current = audioCtx;
      analyserRunningRef.current = audioCtx.state === 'running';

      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      source.connect(analyser);
      analyserRef.current = analyser;

      const buffer = new Float32Array(analyser.fftSize);
      startedAtRef.current = performance.now();
      setElapsedSeconds(0);
      setIsRecording(true);
      setVadStatus(captureMode === 'vad-auto' ? 'waiting-speech' : 'speaking');

      recorder.start(150);

      timerRef.current = window.setInterval(() => {
        const elapsed = (performance.now() - startedAtRef.current) / 1000;
        setElapsedSeconds(elapsed);
        if (elapsed >= maxSeconds) {
          stopRecording();
        }
      }, 80);

      const monitorAudio = () => {
        if (!analyserRef.current || isStoppingRef.current) return;
        if (audioCtxRef.current?.state === 'running') {
          analyserRunningRef.current = true;
        }
        analyserRef.current.getFloatTimeDomainData(buffer);

        let sumSquares = 0;
        for (let i = 0; i < buffer.length; i += 1) {
          sumSquares += buffer[i] * buffer[i];
        }
        const rms = Math.sqrt(sumSquares / buffer.length);
        if (rms > peakRmsRef.current) {
          peakRmsRef.current = rms;
        }
        setRmsLevel(Math.min(1, rms * 7));

        // track ambient noise floor slowly so soft speakers and noisy laptops both trigger cleanly
        if (rms < noiseFloorRef.current) {
          noiseFloorRef.current = noiseFloorRef.current * 0.8 + rms * 0.2;
        } else if (rms < noiseFloorRef.current * 1.8) {
          noiseFloorRef.current = noiseFloorRef.current * 0.96 + rms * 0.04;
        }

        const onsetThreshold = Math.max(0.007, Math.min(0.03, noiseFloorRef.current * 2.2 + 0.003));
        const silenceThreshold = Math.max(0.004, Math.min(0.02, noiseFloorRef.current * 1.5 + 0.0015));

        if (captureMode === 'vad-auto') {
          const now = performance.now();
          const sinceStart = now - startedAtRef.current;
          if (sinceStart > 180 && rms >= onsetThreshold) {
            speechDetectedRef.current = true;
            silenceStartedAtRef.current = null;
            setVadStatus('speaking');
          } else if (speechDetectedRef.current && rms < silenceThreshold) {
            if (silenceStartedAtRef.current === null) {
              silenceStartedAtRef.current = now;
            }
            setVadStatus('trailing-silence');
            if (now - silenceStartedAtRef.current >= VAD_HANGOVER_MS) {
              stopRecording();
              return;
            }
          }
        }

        rafRef.current = requestAnimationFrame(monitorAudio);
      };

      rafRef.current = requestAnimationFrame(monitorAudio);
    } catch (err) {
      cleanupMedia();
      setIsRecording(false);
      const name = err instanceof Error ? err.name : '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        onError('Microphone permission was denied. Please allow microphone access in your browser settings and try again.');
      } else if (name === 'NotFoundError') {
        onError('No microphone device found. Connect a microphone or upload an audio clip to test.');
      } else {
        onError(`Could not access microphone: ${err instanceof Error ? err.message : 'Unknown error'}`);
      }
    } finally {
      isStartingRef.current = false;
    }
  }, [captureMode, cleanupMedia, isRecording, maxSeconds, onAutoComplete, onError, stopRecording]);

  return {
    isRecording,
    elapsedSeconds,
    rmsLevel,
    vadStatus,
    startRecording,
    stopRecording,
  };
}
