import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EDGE_STATUS_PAYLOAD,
  isAbortError,
  isRateLimitErrorMessage,
  isTimeoutErrorMessage,
  synthesizeEdgeWithRetry,
  validateEdgeSynthesisInput,
} from './api/tts/edge.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseCliPort(): number | null {
  const idx = process.argv.indexOf('--port');
  if (idx >= 0 && process.argv[idx + 1]) {
    const parsed = Number.parseInt(process.argv[idx + 1], 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/tts/edge/status', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(EDGE_STATUS_PAYLOAD);
  });

  app.post('/api/tts/edge', async (req, res) => {
    const validated = validateEdgeSynthesisInput(req.body);
    if (!validated.ok) {
      res.status(validated.status).json({ error: validated.error });
      return;
    }

    const abortController = new AbortController();
    const onResponseClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onResponseClose);

    const startMs = performance.now();
    try {
      const mp3Buffer = await synthesizeEdgeWithRetry({
        text: validated.text,
        voice: validated.voice,
        lang: validated.lang,
        rate: validated.rate,
        signal: abortController.signal,
      });

      if (res.writableEnded || abortController.signal.aborted) {
        return;
      }

      const elapsedMs = Math.round(performance.now() - startMs);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Length', String(mp3Buffer.byteLength));
      res.setHeader('X-Sample-Rate', '24000');
      res.setHeader('X-Generation-Ms', String(elapsedMs));
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(mp3Buffer);
    } catch (err) {
      if (isAbortError(err) || res.writableEnded || abortController.signal.aborted) {
        return;
      }
      const rawMessage = err instanceof Error ? err.message : 'Speech synthesis failed.';
      console.error('[server] /api/tts/edge synthesis error:', rawMessage);
      const isRateLimit = isRateLimitErrorMessage(rawMessage);
      const isTimeout = isTimeoutErrorMessage(rawMessage);
      const status = isRateLimit ? 429 : isTimeout ? 504 : 502;
      if (status === 429) {
        res.setHeader('Retry-After', '2');
      } else if (status === 504) {
        res.setHeader('Retry-After', '1');
      }
      res.status(status).json({
        error: isRateLimit
          ? 'Speech service is temporarily busy. Please wait a moment and try again.'
          : isTimeout
            ? 'Speech service took too long to respond. Retrying shortly.'
            : 'Unable to synthesize speech right now. Please try again shortly.',
      });
    } finally {
      res.off('close', onResponseClose);
    }
  });

  const isProduction = process.env.NODE_ENV === 'production';

  if (!isProduction) {
    // Bind port immediately while Vite finishes async initialization
    const vitePromise = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        server: { middlewareMode: true, allowedHosts: true },
        appType: 'spa',
      })
    );

    app.use((req, res, next) => {
      vitePromise
        .then((vite) => {
          vite.middlewares(req, res, next);
        })
        .catch(next);
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.use((req, res, next) => {
      if (req.path.startsWith('/api/')) {
        next();
        return;
      }
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Production build not found. Run npm run build first.');
      }
    });
  }

  const port = parseCliPort() || Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Vocalis Studio server running on http://0.0.0.0:${port}`);
  });
}

void startServer();
