import type { PublicAppConfig } from '../types/translator.ts';

interface ArchitectureViewProps {
  config: PublicAppConfig;
}

export function ArchitectureView({ config }: ArchitectureViewProps) {
  const hardProblems = [
    {
      title: '1. Where the clock starts (end-to-end timing)',
      detail:
        'Latency is measured from performance.now() the moment recording stops (button release or Auto-Silence VAD turn end) until the output <audio> element fires playing. That includes WAV encoding, upload, VAD + STT, LLM streaming, TTS, download, and browser decode.',
    },
    {
      title: '2. Latency budget & parallel streaming',
      detail:
        'Hosted free-tier inference plus SSE streaming (/api/translate-speech-stream) sends completed clauses to TTS while translation tokens are still arriving, so audio starts playing before long sentences finish generating.',
    },
    {
      title: '3. Real speech, not clean speech (5s–30s VAD)',
      detail:
        'Dual-layer VAD handles anything from quick <5s phrases to 30s sentences without manual toggles. Client AnalyserNode waits 1.35s for pauses; backend audioVad.ts measures 20ms frame RMS against a 15th-percentile noise floor, trims dead air, and splits >16s clips at pauses for parallel STT.',
    },
    {
      title: '4. Auto language detection & translation quality',
      detail:
        'Even if the dropdown was left on the wrong language (e.g. Tamil while speaking Hinglish), STT checks actual audio via script heuristics + Whisper/Gemini detection and updates the UI selector. Quality is checked against 12 reference pairs in test_set/sentences.json.',
    },
    {
      title: '5. Free-tier limits & automatic fallbacks',
      detail:
        'Each stage has a fallback chain with cooldown tracking: STT tries Gemini / Groq Whisper; Translation tries Gemini Flash Preview -> GPT-OSS 20B/120B (Groq); TTS tries Groq Orpheus -> Gemini TTS -> browser SpeechSynthesis.',
    },
    {
      title: '6. Target-language voice pronunciation',
      detail:
        'Converting spoken Indian numerals into digits ("350 rupees", "150,000") during translation keeps TTS from stumbling over Romanized words. Groq Orpheus handles crisp English playback, while Gemini TTS and browser SpeechSynthesis cover non-English targets.',
    },
  ];

  return (
    <div className="space-y-6">
      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-semibold text-slate-900">
            System Architecture &amp; Chosen Direction
          </h2>
          <span className="text-xs text-slate-500">
            Primary: Option A ({config.defaultSourceLang} &rarr; {config.defaultTargetLang}) · Bonus: Bidirectional Swap &amp; Auto-Detect
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-5 gap-3 text-xs pt-2">
          {[
            { step: '01. Dynamic VAD Capture', desc: 'Web Audio RMS (1.35s hangover, up to 30s) -> 16 kHz PCM WAV' },
            {
              step: '02. Backend VAD & STT',
              desc: `20ms frame trimming + >16s pause split -> ${config.sttModel} / groq/${config.groqSttModel}`,
            },
            {
              step: '03. Parallel Text Stream',
              desc: `SSE token stream via ${config.translationModel} (fallback: groq/${config.groqTranslationModel})`,
            },
            {
              step: '04. Parallel Voice Queue',
              desc: `${config.groqTtsModel} / ${config.ttsModel} / browser SpeechSynthesis`,
            },
            { step: '05. Playback & Clock', desc: 'Starts playback on first ready audio + records E2E time' },
          ].map((node) => (
            <div key={node.step} className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-1">
              <p className="font-semibold text-slate-900">{node.step}</p>
              <p className="text-slate-600 leading-relaxed">{node.desc}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl p-6 space-y-4">
        <h2 className="text-lg font-semibold text-slate-900">
          Engineering Notes: The 6 Hard Problems
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {hardProblems.map((item) => (
            <div key={item.title} className="p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5">
              <h3 className="text-sm font-semibold text-slate-900">{item.title}</h3>
              <p className="text-xs text-slate-600 leading-relaxed">{item.detail}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200">
          <h2 className="text-base font-semibold text-slate-900">Models, Services &amp; Licences</h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
              <tr>
                <th className="py-2.5 px-4 font-medium">Component</th>
                <th className="py-2.5 px-4 font-medium">Model / Library</th>
                <th className="py-2.5 px-4 font-medium">Role</th>
                <th className="py-2.5 px-4 font-medium">Licence / Terms</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              <tr>
                <td className="py-2.5 px-4 font-medium text-slate-900">STT</td>
                <td className="py-2.5 px-4 font-mono">{config.sttModel} / groq/{config.groqSttModel}</td>
                <td className="py-2.5 px-4">Multilingual &amp; Hinglish transcription + language detection</td>
                <td className="py-2.5 px-4">Google Gemini Free Tier / GroqCloud / Whisper Apache-2.0</td>
              </tr>
              <tr>
                <td className="py-2.5 px-4 font-medium text-slate-900">Translation</td>
                <td className="py-2.5 px-4 font-mono">{config.translationModel} / groq/{config.groqTranslationModel}</td>
                <td className="py-2.5 px-4">Streaming code-switched translation &amp; number formatting</td>
                <td className="py-2.5 px-4">Google Gemini Free Tier / GroqCloud Free Tier</td>
              </tr>
              <tr>
                <td className="py-2.5 px-4 font-medium text-slate-900">TTS (English)</td>
                <td className="py-2.5 px-4 font-mono">groq/{config.groqTtsModel}</td>
                <td className="py-2.5 px-4">English WAV synthesis (requires Groq model terms acceptance)</td>
                <td className="py-2.5 px-4">GroqCloud Terms / Canopy Labs Orpheus Terms</td>
              </tr>
              <tr>
                <td className="py-2.5 px-4 font-medium text-slate-900">Multilingual &amp; Fallback TTS</td>
                <td className="py-2.5 px-4 font-mono">
                  {config.ttsModel}, {config.ttsFallbackModel}, Browser SpeechSynthesis
                </td>
                <td className="py-2.5 px-4">Option B multilingual voices + instant client fallback on quota caps</td>
                <td className="py-2.5 px-4">Google Gemini Free Tier / W3C Web Speech</td>
              </tr>
              <tr>
                <td className="py-2.5 px-4 font-medium text-slate-900">Runtime Stack</td>
                <td className="py-2.5 px-4 font-mono">Node 22, Express 4, React 19, Multer</td>
                <td className="py-2.5 px-4">Stateless in-memory backend &amp; React SPA</td>
                <td className="py-2.5 px-4">MIT / Apache-2.0</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
