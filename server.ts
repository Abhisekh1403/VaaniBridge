import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import type { VoiceName } from './src/types/translator.ts';
import { getPublicConfig, getServerConfig } from './src/server/config.ts';
import { extractErrorMessage, getHttpStatusFromError } from './src/server/geminiClient.ts';
import {
  PipelineValidationError,
  UpstreamQuotaError,
  runSpeechTranslationPipeline,
  runSpeechTranslationPipelineStream,
  synthesizeSampleAudio,
} from './src/server/pipeline.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// keep uploaded audio in memory only
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 20 * 1024 * 1024, // 20 MB max
  },
});

function sanitizeLang(input: unknown, fallback: string): string {
  if (typeof input !== 'string') return fallback;
  const trimmed = input.trim().slice(0, 60);
  return trimmed || fallback;
}

function sanitizeVoice(input: unknown, fallback: VoiceName): VoiceName {
  const valid: VoiceName[] = ['hannah', 'troy', 'diana', 'austin', 'daniel', 'autumn'];
  if (typeof input === 'string' && (valid as string[]).includes(input.trim().toLowerCase())) {
    return input.trim().toLowerCase() as VoiceName;
  }
  return fallback;
}

export async function createServer() {
  const app = express();
  const cfg = getServerConfig();

  app.use(express.json({ limit: '20mb' }));

  app.get('/api/health', (_req, res) => {
    const serverCfg = getServerConfig();
    res.json({
      status: 'ok',
      groqConfigured: Boolean(serverCfg.groqApiKey),
      geminiConfigured: Boolean(
        serverCfg.geminiApiKey || serverCfg.geminiSttApiKey || serverCfg.geminiTranslationApiKey
      ),
      cartesiaConfigured: Boolean(serverCfg.cartesiaApiKey),
    });
  });

  app.get('/api/config', (_req, res) => {
    res.json(getPublicConfig());
  });

  // JSON or multipart audio upload
  app.post('/api/translate-speech', upload.single('audio'), async (req, res) => {
    try {
      const serverCfg = getServerConfig();
      if (
        !serverCfg.geminiApiKey &&
        !serverCfg.geminiSttApiKey &&
        !serverCfg.geminiTranslationApiKey &&
        !serverCfg.groqApiKey
      ) {
        return res.status(503).json({
          error: 'Neither GROQ_API_KEY nor GEMINI_API_KEY is configured on the server.',
        });
      }

      let audioBuffer: Buffer | null = null;
      let mimeType = 'audio/webm';

      if (req.file?.buffer) {
        audioBuffer = req.file.buffer;
        mimeType = req.file.mimetype || 'audio/webm';
      } else if (typeof req.body?.audioBase64 === 'string' && req.body.audioBase64.trim()) {
        audioBuffer = Buffer.from(req.body.audioBase64.trim(), 'base64');
        mimeType =
          typeof req.body.mimeType === 'string' && req.body.mimeType.trim()
            ? req.body.mimeType.trim()
            : 'audio/webm';
      }

      if (!audioBuffer || audioBuffer.length === 0) {
        return res.status(400).json({
          error: 'No audio payload received. Record or upload an audio clip first.',
        });
      }

      const sourceLang = sanitizeLang(req.body?.sourceLang, serverCfg.defaultSourceLang);
      const targetLang = sanitizeLang(req.body?.targetLang, serverCfg.defaultTargetLang);
      const voiceName = sanitizeVoice(req.body?.voiceName, serverCfg.defaultVoice);

      const result = await runSpeechTranslationPipeline({
        audioBuffer,
        mimeType,
        sourceLang,
        targetLang,
        voiceName,
      });

      return res.json(result);
    } catch (err) {
      if (err instanceof PipelineValidationError) {
        console.warn(`[VaaniBridge] Validation: ${err.message}`);
        return res.status(err.statusCode).json({ error: err.message });
      }
      if (err instanceof UpstreamQuotaError) {
        console.error(`[VaaniBridge] Upstream Error (${err.statusCode}): ${err.message}`);
        return res.status(err.statusCode).json({ error: err.message });
      }
      const status = getHttpStatusFromError(err) || 500;
      const msg = extractErrorMessage(err);
      console.error(`[VaaniBridge] Unexpected Error (${status}): ${msg}`);
      return res.status(status).json({ error: msg });
    }
  });

  // SSE streaming pipeline
  app.post('/api/translate-speech-stream', upload.single('audio'), async (req, res) => {
    const sendSse = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const serverCfg = getServerConfig();
      if (
        !serverCfg.geminiApiKey &&
        !serverCfg.geminiSttApiKey &&
        !serverCfg.geminiTranslationApiKey &&
        !serverCfg.groqApiKey
      ) {
        return res.status(503).json({
          error: 'Neither GROQ_API_KEY nor GEMINI_API_KEY is configured on the server.',
        });
      }

      let audioBuffer: Buffer | null = null;
      let mimeType = 'audio/webm';

      if (req.file?.buffer) {
        audioBuffer = req.file.buffer;
        mimeType = req.file.mimetype || 'audio/webm';
      } else if (typeof req.body?.audioBase64 === 'string' && req.body.audioBase64.trim()) {
        audioBuffer = Buffer.from(req.body.audioBase64.trim(), 'base64');
        mimeType =
          typeof req.body.mimeType === 'string' && req.body.mimeType.trim()
            ? req.body.mimeType.trim()
            : 'audio/webm';
      }

      if (!audioBuffer || audioBuffer.length === 0) {
        return res.status(400).json({
          error: 'No audio payload received. Record or upload an audio clip first.',
        });
      }

      const sourceLang = sanitizeLang(req.body?.sourceLang, serverCfg.defaultSourceLang);
      const targetLang = sanitizeLang(req.body?.targetLang, serverCfg.defaultTargetLang);
      const voiceName = sanitizeVoice(req.body?.voiceName, serverCfg.defaultVoice);

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      let clientClosed = false;
      const keepalive = setInterval(() => {
        if (!clientClosed && !res.writableEnded && !res.destroyed) {
          res.write(': keepalive\n\n');
        }
      }, 4000);

      res.on('close', () => {
        clearInterval(keepalive);
        if (!res.writableEnded) {
          clientClosed = true;
        }
      });

      try {
        await runSpeechTranslationPipelineStream(
          {
            audioBuffer,
            mimeType,
            sourceLang,
            targetLang,
            voiceName,
          },
          (event, data) => {
            if (!clientClosed) {
              sendSse(event, data);
            }
          }
        );
      } finally {
        clearInterval(keepalive);
      }

      if (!res.writableEnded) {
        res.end();
      }
      return;
    } catch (err) {
      if (!res.headersSent) {
        if (err instanceof PipelineValidationError) {
          return res.status(err.statusCode).json({ error: err.message });
        }
        if (err instanceof UpstreamQuotaError) {
          return res.status(err.statusCode).json({ error: err.message });
        }
        const status = getHttpStatusFromError(err) || 500;
        return res.status(status).json({ error: extractErrorMessage(err) });
      }

      const status =
        err instanceof PipelineValidationError || err instanceof UpstreamQuotaError
          ? err.statusCode
          : getHttpStatusFromError(err) || 500;
      const msg = extractErrorMessage(err);
      if (err instanceof PipelineValidationError) {
        console.warn(`[VaaniBridge] Stream Validation: ${msg}`);
      } else {
        console.error(`[VaaniBridge] Stream Error (${status}): ${msg}`);
      }
      sendSse('error', { error: msg, statusCode: status });
      if (!res.writableEnded) {
        res.end();
      }
      return;
    }
  });

  // generate sample audio for the 12-sentence test suite
  app.post('/api/synthesize-sample', async (req, res) => {
    try {
      const serverCfg = getServerConfig();
      if (!serverCfg.geminiApiKey && !serverCfg.groqApiKey && !serverCfg.cartesiaApiKey) {
        return res.status(503).json({
          error: 'Configure GROQ_API_KEY, CARTESIA_API_KEY, or GEMINI_API_KEY to synthesize audio samples.',
        });
      }

      const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
      if (!text || text.length > 600) {
        return res.status(400).json({
          error: 'Text must be between 1 and 600 characters.',
        });
      }

      const language = sanitizeLang(req.body?.language, serverCfg.defaultSourceLang);
      const voiceName = sanitizeVoice(req.body?.voiceName, serverCfg.defaultVoice);

      const sample = await synthesizeSampleAudio(text, language, voiceName);
      return res.json(sample);
    } catch (err) {
      if (err instanceof PipelineValidationError || err instanceof UpstreamQuotaError) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      const status = getHttpStatusFromError(err) || 500;
      return res.status(status).json({ error: extractErrorMessage(err) });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  return { app, port: cfg.port };
}

const isMainModule =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainModule) {
  createServer()
    .then(({ app, port }) => {
      app.listen(port, '0.0.0.0', () => {
        console.log(`[VaaniBridge] Server listening on http://0.0.0.0:${port}`);
      });
    })
    .catch((err) => {
      console.error('[VaaniBridge] Failed to start server:', err);
      process.exit(1);
    });
}
