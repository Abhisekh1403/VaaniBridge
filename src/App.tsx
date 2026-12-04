import { useEffect, useState } from 'react';
import { LiveTranslator } from './components/LiveTranslator.tsx';
import { BenchmarkRunner } from './components/BenchmarkRunner.tsx';
import { ArchitectureView } from './components/ArchitectureView.tsx';
import type { PublicAppConfig } from './types/translator.ts';

type ActiveTab = 'translator' | 'benchmarks' | 'architecture';

const FALLBACK_CONFIG: PublicAppConfig = {
  defaultSourceLang: 'Hinglish (Hindi + English)',
  defaultTargetLang: 'English',
  maxSentenceSeconds: 30,
  sttProvider: 'auto',
  translationProvider: 'auto',
  ttsProvider: 'auto',
  sttModel: 'gemini-3.5-transcribe',
  sttFallbackModel: 'gemini-3-flash-preview',
  groqSttModel: 'whisper-large-v3-turbo',
  translationModel: 'gemini-3-flash-preview',
  translationFallbackModel: 'gemini-3.8-flash',
  groqTranslationModel: 'openai/gpt-oss-20b',
  groqTranslationFallbackModel: 'openai/gpt-oss-120b',
  groqTtsModel: 'canopylabs/orpheus-v1-english',
  ttsModel: 'gemini-3.8-flash-lite-tts',
  ttsFallbackModel: 'gemini-3.8-flash-tts',
  defaultVoice: 'hannah',
  supportedLanguages: [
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
  ],
  supportedVoices: ['hannah', 'troy', 'diana', 'austin', 'daniel', 'autumn'],
  groqConfigured: false,
  geminiConfigured: false,
  cartesiaConfigured: false,
};

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('translator');
  const [config, setConfig] = useState<PublicAppConfig>(FALLBACK_CONFIG);
  const [resetSignal, setResetSignal] = useState(0);

  useEffect(() => {
    fetch('/api/config')
      .then((r) => (r.ok ? r.json() : null))
      .then((data: PublicAppConfig | null) => {
        if (data) setConfig(data);
      })
      .catch(() => {});
  }, []);

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-900">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-6 h-16 flex items-center justify-between gap-8">
          <a
            href="#translator"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('translator');
            }}
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
            style={{ fontFamily: 'var(--font-display)' }}
          >
            VaaniBridge
          </a>

          <nav aria-label="Primary" className="flex items-center gap-6 overflow-x-auto">
            {[
              { id: 'translator', label: 'Live Translator' },
              { id: 'benchmarks', label: 'Test Set & Benchmarks' },
              { id: 'architecture', label: 'Architecture & Trade-offs' },
            ].map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id as ActiveTab)}
                  className={`h-16 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'border-blue-600 text-slate-900'
                      : 'border-transparent text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </nav>

          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => {
                setActiveTab('translator');
                setResetSignal((n) => n + 1);
              }}
              className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              Reset Session
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-6 py-8">
        <div className="mb-6">
          <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-slate-900">
            Real-Time Speech Translation
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Speak naturally (under 5s up to 30s with dynamic VAD) — auto-detects spoken language, streams output live via SSE, and logs per-stage latency.
          </p>
        </div>

        {activeTab === 'translator' && (
          <LiveTranslator config={config} resetSignal={resetSignal} />
        )}
        {activeTab === 'benchmarks' && <BenchmarkRunner />}
        {activeTab === 'architecture' && <ArchitectureView config={config} />}
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="max-w-6xl mx-auto px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
          <span>
            Privacy: audio is processed in memory only and never saved to disk or a database.
          </span>
          <span>
            Option A primary · Option B bidirectional swap supported
          </span>
        </div>
      </footer>
    </div>
  );
}
