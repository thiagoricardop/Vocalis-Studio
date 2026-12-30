import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyCorsHeaders,
  checkRequestOrigin,
  defaultEdgeRateLimiter,
  EDGE_STATUS_PAYLOAD,
  getClientIp,
  isAbortError,
  isRateLimitErrorMessage,
  isTimeoutErrorMessage,
  synthesizeEdgeWithRetry,
  validateEdgeSynthesisInput,
} from './api/tts/edge.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function parseCliArg(flag: string): string | null {
  for (let i = 0; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === flag && process.argv[i + 1]) {
      return process.argv[i + 1];
    }
    if (arg.startsWith(`${flag}=`)) {
      const value = arg.slice(flag.length + 1);
      if (value) return value;
    }
  }
  return null;
}

function parseCliPort(): number | null {
  const raw = parseCliArg('--port');
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  app.options('/api/tts/edge', (req, res) => {
    const originCheck = checkRequestOrigin(req.headers);
    applyCorsHeaders(res, originCheck.corsOrigin);
    if (!originCheck.allowed) {
      res.status(403).json({ error: originCheck.error || 'Origin not allowed.' });
      return;
    }
    res.status(204).end();
  });

  app.get('/api/tts/edge/status', (req, res) => {
    const originCheck = checkRequestOrigin(req.headers);
    applyCorsHeaders(res, originCheck.corsOrigin);
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(EDGE_STATUS_PAYLOAD);
  });

  app.post('/api/tts/edge', async (req, res) => {
    const originCheck = checkRequestOrigin(req.headers);
    applyCorsHeaders(res, originCheck.corsOrigin);
    if (!originCheck.allowed) {
      res.status(403).json({ error: originCheck.error || 'Origin not allowed.' });
      return;
    }

    const validated = validateEdgeSynthesisInput(req.body);
    if (!validated.ok) {
      res.status(validated.status).json({ error: validated.error });
      return;
    }

    const clientIp = getClientIp(req.headers, req.socket?.remoteAddress);
    const rateDecision = defaultEdgeRateLimiter.consume(clientIp, validated.text.length);
    if (!rateDecision.allowed) {
      res.setHeader('Retry-After', String(rateDecision.retryAfterSec));
      res.status(429).json({
        error: `Too many requests. Please wait ${rateDecision.retryAfterSec}s and try again.`,
      });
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
  let viteServer: import('vite').ViteDevServer | null = null;

  if (!isProduction) {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    // Bind port immediately while Vite finishes async initialization
    const vitePromise = import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: {
            middlewareMode: true,
            allowedHosts: true,
            hmr: !disableHmr,
            watch: disableHmr ? null : undefined,
          },
          appType: 'spa',
        })
      )
      .then((server) => {
        viteServer = server;
        return server;
      });

    // Prevent unhandled rejection if Vite fails during background init
    vitePromise.catch((err) => {
      console.error('[server] Vite middleware initialization error:', err);
    });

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
  const host = parseCliArg('--host') || '0.0.0.0';

  const httpServer = app.listen(port, host, () => {
    console.log(`Vocalis Studio server running on http://${host}:${port}`);
  });

  httpServer.on('error', (err) => {
    console.error('[server] HTTP listen error:', err);
    process.exit(1);
  });

  const shutdown = () => {
    httpServer.close(() => {
      void Promise.resolve(viteServer?.close()).finally(() => {
        process.exit(0);
      });
    });
    // Force exit if keep-alive connections linger during restart
    setTimeout(() => process.exit(0), 1500).unref();
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void startServer();
