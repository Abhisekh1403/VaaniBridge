import { useMemo, useState } from 'react';
import { Copy, Check, Play, Loader2 } from 'lucide-react';
import { TEST_SENTENCES } from '../data/testSentences.ts';
import type {
  BenchmarkRunResult,
  TestSentenceCase,
  TranslateSpeechResponse,
} from '../types/translator.ts';

export function BenchmarkRunner() {
  const [results, setResults] = useState<Record<string, BenchmarkRunResult>>({});
  const [runningId, setRunningId] = useState<string | null>(null);
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [copiedMarkdown, setCopiedMarkdown] = useState(false);

  const runSingleSentence = async (item: TestSentenceCase): Promise<BenchmarkRunResult> => {
    setRunningId(item.id);
    try {
      // generate test wav clip first
      const synthRes = await fetch('/api/synthesize-sample', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: item.spokenText,
          language: item.sourceLang,
        }),
      });
      const synthData = (await synthRes.json()) as {
        audioBase64?: string;
        audioMimeType?: string;
        error?: string;
      };
      if (!synthRes.ok || !synthData.audioBase64) {
        throw new Error(synthData.error || 'Sample audio synthesis failed');
      }

      const byteChars = atob(synthData.audioBase64);
      const bytes = new Uint8Array(byteChars.length);
      for (let i = 0; i < byteChars.length; i += 1) {
        bytes[i] = byteChars.charCodeAt(i);
      }
      const audioBlob = new Blob([bytes], { type: synthData.audioMimeType || 'audio/wav' });

      // start client timer right before calling the translator
      const speechEndPerf = performance.now();
      const formData = new FormData();
      formData.append('audio', audioBlob, `${item.id}.wav`);
      formData.append('sourceLang', item.sourceLang);
      formData.append('targetLang', item.targetLang);

      const res = await fetch('/api/translate-speech', {
        method: 'POST',
        body: formData,
      });
      const payload = (await res.json()) as TranslateSpeechResponse & { error?: string };
      if (!res.ok) {
        throw new Error(payload.error || `HTTP ${res.status}`);
      }

      const endToEndMs = Math.round(performance.now() - speechEndPerf);

      const entry: BenchmarkRunResult = {
        id: item.id,
        category: item.category,
        spokenText: item.spokenText,
        referenceTranslation: item.referenceTranslation,
        transcript: payload.transcript,
        translation: payload.translation,
        sttMs: payload.timings.sttMs,
        translationMs: payload.timings.translationMs,
        ttsMs: payload.timings.ttsMs,
        serverTotalMs: payload.timings.serverTotalMs,
        endToEndMs,
        modelsUsed: payload.modelsUsed,
        status: payload.warnings.length > 0 ? 'partial' : 'pass',
      };
      setResults((prev) => ({ ...prev, [item.id]: entry }));
      return entry;
    } catch (err) {
      const entry: BenchmarkRunResult = {
        id: item.id,
        category: item.category,
        spokenText: item.spokenText,
        referenceTranslation: item.referenceTranslation,
        transcript: '',
        translation: '',
        sttMs: 0,
        translationMs: 0,
        ttsMs: 0,
        serverTotalMs: 0,
        endToEndMs: 0,
        modelsUsed: { stt: '—', translation: '—', tts: '—' },
        status: 'error',
        errorMessage: err instanceof Error ? err.message : 'Run failed',
      };
      setResults((prev) => ({ ...prev, [item.id]: entry }));
      return entry;
    } finally {
      setRunningId(null);
    }
  };

  const runFullSuite = async () => {
    setIsBatchRunning(true);
    for (const item of TEST_SENTENCES) {
      await runSingleSentence(item);
    }
    setIsBatchRunning(false);
  };

  const completedRows = useMemo(
    () =>
      TEST_SENTENCES.map((s) => results[s.id]).filter(
        (r): r is BenchmarkRunResult => Boolean(r && r.status !== 'error')
      ),
    [results]
  );

  const summary = useMemo(() => {
    if (completedRows.length === 0) return null;
    const avg = (arr: number[]) => Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
    const slowest = completedRows.reduce((a, b) => (b.endToEndMs > a.endToEndMs ? b : a));
    return {
      avgStt: avg(completedRows.map((r) => r.sttMs)),
      avgTrans: avg(completedRows.map((r) => r.translationMs)),
      avgTts: avg(completedRows.map((r) => r.ttsMs)),
      avgTotal: avg(completedRows.map((r) => r.endToEndMs)),
      slowest,
    };
  }, [completedRows]);

  const copyMarkdownTable = () => {
    const lines = [
      '| ID | Category | STT (s) | Translate (s) | TTS (s) | E2E Total (s) | Reference vs Output |',
      '|---|---|---|---|---|---|---|',
    ];
    for (const row of completedRows) {
      lines.push(
        `| ${row.id} | ${row.category} | ${(row.sttMs / 1000).toFixed(2)} | ${(row.translationMs / 1000).toFixed(2)} | ${(row.ttsMs / 1000).toFixed(2)} | ${(row.endToEndMs / 1000).toFixed(2)} | ${row.translation.replace(/\|/g, '/')} |`
      );
    }
    if (summary) {
      lines.push(
        `| **Average** | — | **${(summary.avgStt / 1000).toFixed(2)}** | **${(summary.avgTrans / 1000).toFixed(2)}** | **${(summary.avgTts / 1000).toFixed(2)}** | **${(summary.avgTotal / 1000).toFixed(2)}** | — |`
      );
      lines.push(
        `| **Slowest (${summary.slowest.id})** | ${summary.slowest.category} | ${(summary.slowest.sttMs / 1000).toFixed(2)} | ${(summary.slowest.translationMs / 1000).toFixed(2)} | ${(summary.slowest.ttsMs / 1000).toFixed(2)} | **${(summary.slowest.endToEndMs / 1000).toFixed(2)}** | — |`
      );
    }
    navigator.clipboard.writeText(lines.join('\n')).then(() => {
      setCopiedMarkdown(true);
      setTimeout(() => setCopiedMarkdown(false), 2000);
    });
  };

  return (
    <div className="space-y-6">
      <section className="bg-white border border-slate-200 rounded-xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-900">
            12-Sentence Benchmark &amp; Quality Suite
          </h2>
          <p className="text-sm text-slate-600 mt-1">
            Generates sample audio for each test case (numbers, names, pauses, ~15s clips) and records per-stage latency.
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {completedRows.length > 0 && (
            <button
              type="button"
              onClick={copyMarkdownTable}
              className="h-10 px-4 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 inline-flex items-center gap-2 whitespace-nowrap"
            >
              {copiedMarkdown ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedMarkdown ? 'Copied Markdown' : 'Copy Markdown Table'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={runFullSuite}
            disabled={isBatchRunning || runningId !== null}
            className="h-10 px-5 text-xs font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-lg inline-flex items-center gap-2 whitespace-nowrap disabled:opacity-50"
          >
            {isBatchRunning ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            <span>{isBatchRunning ? 'Running Benchmark...' : 'Run All 12 Sentences'}</span>
          </button>
        </div>
      </section>

      {/* Summary Stats Row */}
      {summary && (
        <section className="grid grid-cols-2 md:grid-cols-5 gap-4">
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <span className="text-xs text-slate-500">Avg STT</span>
            <p className="font-mono text-xl font-semibold text-slate-900 tabular-nums mt-1">
              {(summary.avgStt / 1000).toFixed(2)} s
            </p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <span className="text-xs text-slate-500">Avg Translation</span>
            <p className="font-mono text-xl font-semibold text-slate-900 tabular-nums mt-1">
              {(summary.avgTrans / 1000).toFixed(2)} s
            </p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <span className="text-xs text-slate-500">Avg TTS</span>
            <p className="font-mono text-xl font-semibold text-slate-900 tabular-nums mt-1">
              {(summary.avgTts / 1000).toFixed(2)} s
            </p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <span className="text-xs text-slate-500">Avg E2E Total</span>
            <p className="font-mono text-xl font-semibold text-blue-600 tabular-nums mt-1">
              {(summary.avgTotal / 1000).toFixed(2)} s
            </p>
          </div>
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <span className="text-xs text-slate-500">Slowest ({summary.slowest.id})</span>
            <p className="font-mono text-xl font-semibold text-amber-700 tabular-nums mt-1">
              {(summary.slowest.endToEndMs / 1000).toFixed(2)} s
            </p>
          </div>
        </section>
      )}

      {/* Test Sentences Table */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
              <tr>
                <th className="py-3 px-4 font-medium">ID</th>
                <th className="py-3 px-4 font-medium">Category &amp; Direction</th>
                <th className="py-3 px-4 font-medium">Spoken Input &amp; Reference</th>
                <th className="py-3 px-4 font-medium">Live Output</th>
                <th className="py-3 px-4 font-medium text-right">STT</th>
                <th className="py-3 px-4 font-medium text-right">Translate</th>
                <th className="py-3 px-4 font-medium text-right">TTS</th>
                <th className="py-3 px-4 font-medium text-right">E2E Total</th>
                <th className="py-3 px-4 font-medium text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {TEST_SENTENCES.map((item) => {
                const res = results[item.id];
                const isRunning = runningId === item.id;
                return (
                  <tr key={item.id} className="hover:bg-slate-50 align-top">
                    <td className="py-3.5 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {item.id}
                    </td>
                    <td className="py-3.5 px-4 whitespace-nowrap">
                      <span className="font-medium text-slate-800 block">{item.category}</span>
                      <span className="text-slate-500">
                        {item.sourceLang.split(' ')[0]} &rarr; {item.targetLang}
                      </span>
                    </td>
                    <td className="py-3.5 px-4 max-w-sm space-y-1">
                      <p className="text-slate-900 font-medium">{item.spokenText}</p>
                      <p className="text-slate-500">Ref: {item.referenceTranslation}</p>
                      <p className="text-slate-400">{item.difficultyNote}</p>
                    </td>
                    <td className="py-3.5 px-4 max-w-xs">
                      {res ? (
                        res.status === 'error' ? (
                          <span className="text-red-700 font-medium">{res.errorMessage}</span>
                        ) : (
                          <div className="space-y-1">
                            <p className="text-slate-600">Heard: {res.transcript}</p>
                            <p className="text-slate-900 font-medium">Out: {res.translation}</p>
                          </div>
                        )
                      ) : (
                        <span className="text-slate-400">Not run yet</span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-right tabular-nums text-slate-700">
                      {res && res.status !== 'error' ? `${(res.sttMs / 1000).toFixed(2)}s` : '—'}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-right tabular-nums text-slate-700">
                      {res && res.status !== 'error'
                        ? `${(res.translationMs / 1000).toFixed(2)}s`
                        : '—'}
                    </td>
                    <td className="py-3.5 px-4 font-mono text-right tabular-nums text-slate-700">
                      {res && res.status !== 'error' ? `${(res.ttsMs / 1000).toFixed(2)}s` : '—'}
                    </td>
                    <td className="py-3.5 px-4 font-mono font-semibold text-right tabular-nums text-slate-900">
                      {res && res.status !== 'error'
                        ? `${(res.endToEndMs / 1000).toFixed(2)}s`
                        : '—'}
                    </td>
                    <td className="py-3.5 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => runSingleSentence(item)}
                        disabled={isBatchRunning || isRunning}
                        className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-100 disabled:opacity-50"
                      >
                        {isRunning ? 'Running...' : 'Run'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
