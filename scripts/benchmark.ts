import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import type { TestSentenceCase } from '../src/types/translator.ts';
import {
  runSpeechTranslationPipeline,
  synthesizeSampleAudio,
} from '../src/server/pipeline.ts';

async function main() {
  const sentencesPath = path.resolve(process.cwd(), 'test_set/sentences.json');
  const sentences = JSON.parse(fs.readFileSync(sentencesPath, 'utf-8')) as TestSentenceCase[];

  console.log(`Running VaaniBridge end-to-end benchmark across ${sentences.length} sentences...\n`);

  const rows: Array<{
    id: string;
    category: string;
    direction: string;
    sttMs: number;
    translationMs: number;
    ttsMs: number;
    serverTotalMs: number;
    transcript: string;
    translation: string;
  }> = [];

  for (const item of sentences) {
    process.stdout.write(`Testing ${item.id} (${item.category})... `);
    try {
      const sample = await synthesizeSampleAudio(item.spokenText, item.sourceLang);
      const audioBuffer = Buffer.from(sample.audioBase64, 'base64');

      const result = await runSpeechTranslationPipeline({
        audioBuffer,
        mimeType: sample.audioMimeType,
        sourceLang: item.sourceLang,
        targetLang: item.targetLang,
      });

      rows.push({
        id: item.id,
        category: item.category,
        direction: `${item.sourceLang.split(' ')[0]} -> ${item.targetLang}`,
        sttMs: result.timings.sttMs,
        translationMs: result.timings.translationMs,
        ttsMs: result.timings.ttsMs,
        serverTotalMs: result.timings.serverTotalMs,
        transcript: result.transcript,
        translation: result.translation,
      });

      console.log(`done (${result.timings.serverTotalMs}ms)`);
      // brief delay to stay within free-tier RPM limits
      await new Promise((r) => setTimeout(r, 1500));
    } catch (err) {
      console.error(`FAILED:`, err instanceof Error ? err.message : err);
    }
  }

  if (rows.length === 0) {
    console.error('No benchmark rows succeeded.');
    process.exit(1);
  }

  const avg = (vals: number[]) =>
    Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  const maxRow = rows.reduce((prev, cur) =>
    cur.serverTotalMs > prev.serverTotalMs ? cur : prev
  );

  console.log('\n### Measured Latency Table (ms)\n');
  console.log('| ID | Category | Direction | STT (ms) | Translate (ms) | TTS (ms) | Total (ms) |');
  console.log('|---|---|---|---|---|---|---|');
  for (const r of rows) {
    console.log(
      `| ${r.id} | ${r.category} | ${r.direction} | ${r.sttMs} | ${r.translationMs} | ${r.ttsMs} | ${r.serverTotalMs} |`
    );
  }
  console.log(
    `| **Average** | — | — | **${avg(rows.map((r) => r.sttMs))}** | **${avg(
      rows.map((r) => r.translationMs)
    )}** | **${avg(rows.map((r) => r.ttsMs))}** | **${avg(
      rows.map((r) => r.serverTotalMs)
    )}** |`
  );
  console.log(
    `| **Slowest (${maxRow.id})** | ${maxRow.category} | ${maxRow.direction} | ${maxRow.sttMs} | ${maxRow.translationMs} | ${maxRow.ttsMs} | **${maxRow.serverTotalMs}** |`
  );

  console.log('\n### Transcript & Translation Output\n');
  for (const r of rows) {
    console.log(`- **${r.id}**: Heard: "${r.transcript}" -> Translated: "${r.translation}"`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
