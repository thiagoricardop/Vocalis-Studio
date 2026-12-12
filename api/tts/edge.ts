import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const ALLOWED_EDGE_VOICES = new Set([
  'en-US-AndrewMultilingualNeural',
  'en-US-AvaMultilingualNeural',
  'en-US-EmmaMultilingualNeural',
  'en-US-BrianMultilingualNeural',
  'en-US-AriaNeural',
  'en-US-GuyNeural',
  'en-US-JennyNeural',
  'en-GB-SoniaNeural',
  'en-GB-RyanNeural',
  'pt-BR-FranciscaNeural',
  'pt-BR-AntonioNeural',
  'pt-BR-ThalitaMultilingualNeural',
  'es-ES-ElviraNeural',
  'es-MX-DaliaNeural',
  'fr-FR-DeniseNeural',
  'de-DE-KatjaNeural',
]);

export const DEFAULT_EDGE_VOICE = 'en-US-AndrewMultilingualNeural';
export const MAX_TEXT_CHARS = 4000;
export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
const EDGE_MIN_SPACING_MS = 180;
const SERVER_CACHE_MAX_ENTRIES = 64;

export const EDGE_STATUS_PAYLOAD = {
  available: true,
  engine: 'edge-read-aloud',
  format: 'audio-24khz-96kbitrate-mono-mp3',
  voices: Array.from(ALLOWED_EDGE_VOICES),
  sampleRate: 24000,
} as const;

type VercelRequest = IncomingMessage & {
  body?: unknown;
};

class PayloadTooLargeError extends Error {}
class InvalidJsonError extends Error {}

const audioLruCache = new Map<string, Buffer>();
let edgeQueueTail: Promise<void> = Promise.resolve();
let lastUpstreamCallAt = 0;

function getCacheKey(voice: string, rate: string, text: string): string {
  return crypto.createHash('sha256').update(`${voice}|${rate}|${text}`).digest('hex');
}

function getCachedAudio(key: string): Buffer | undefined {
  const hit = audioLruCache.get(key);
  if (!hit) return undefined;
  audioLruCache.delete(key);
  audioLruCache.set(key, hit);
  return hit;
}

function setCachedAudio(key: string, buffer: Buffer): void {
  if (audioLruCache.has(key)) {
    audioLruCache.delete(key);
  } else if (audioLruCache.size >= SERVER_CACHE_MAX_ENTRIES) {
    const oldestKey = audioLruCache.keys().next().value;
    if (oldestKey) audioLruCache.delete(oldestKey);
  }
  audioLruCache.set(key, buffer);
}

export function formatEdgeRate(speed: number): string {
  const clamped = Math.max(0.5, Math.min(2.0, Number.isFinite(speed) ? speed : 1.0));
  const pct = Math.round((clamped - 1) * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

export function isRateLimitErrorMessage(message: string): boolean {
  return /\b429\b|too many requests|rate limit/i.test(message);
}

export type EdgeValidationResult =
  | {
      ok: true;
      text: string;
      voice: string;
      lang: string;
      rate: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

export function validateEdgeSynthesisInput(body: unknown): EdgeValidationResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Invalid JSON request payload.' };
  }

  const record = body as Record<string, unknown>;
  // Strip unsafe ASCII control characters while preserving tabs and newlines
  const rawText =
    typeof record.text === 'string'
      ? record.text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim()
      : '';
  const rawVoice =
    typeof record.voice === 'string' && record.voice.trim()
      ? record.voice.trim()
      : DEFAULT_EDGE_VOICE;
  const rawSpeed = typeof record.speed === 'number' ? record.speed : 1.0;

  if (!rawText) {
    return { ok: false, status: 400, error: 'Text input is required for speech synthesis.' };
  }
  if (rawText.length > MAX_TEXT_CHARS) {
    return {
      ok: false,
      status: 400,
      error: `Segment exceeds maximum length of ${MAX_TEXT_CHARS} characters.`,
    };
  }
  if (!ALLOWED_EDGE_VOICES.has(rawVoice)) {
    return { ok: false, status: 400, error: 'Unsupported voice selection.' };
  }

  const lang = rawVoice.split('-').slice(0, 2).join('-');
  const rate = formatEdgeRate(rawSpeed);
  return { ok: true, text: rawText, voice: rawVoice, lang, rate };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function enqueueEdgeTask<T>(task: () => Promise<T>): Promise<T> {
  const resultPromise = edgeQueueTail.then(async () => {
    const elapsed = Date.now() - lastUpstreamCallAt;
    if (lastUpstreamCallAt > 0 && elapsed < EDGE_MIN_SPACING_MS) {
      await sleep(EDGE_MIN_SPACING_MS - elapsed);
    }
    try {
      return await task();
    } finally {
      lastUpstreamCallAt = Date.now();
    }
  });
  edgeQueueTail = resultPromise.then(
    () => undefined,
    () => undefined
  );
  return resultPromise;
}

export async function synthesizeEdgeWithRetry(params: {
  text: string;
  voice: string;
  lang: string;
  rate: string;
}): Promise<Buffer> {
  const cacheKey = getCacheKey(params.voice, params.rate, params.text);
  const cached = getCachedAudio(cacheKey);
  if (cached) {
    return cached;
  }

  return enqueueEdgeTask(async () => {
    const recheck = getCachedAudio(cacheKey);
    if (recheck) {
      return recheck;
    }

    const mod = (await import('node-edge-tts')) as {
      EdgeTTS?: typeof import('node-edge-tts').EdgeTTS;
      default?: { EdgeTTS?: typeof import('node-edge-tts').EdgeTTS };
    };
    const EdgeTTS = mod.EdgeTTS ?? mod.default?.EdgeTTS;
    if (!EdgeTTS) {
      throw new Error('Edge TTS module did not expose EdgeTTS constructor.');
    }

    const maxAttempts = 3;
    const retryDelays = [700, 1800];
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const tmpPath = path.join(os.tmpdir(), `vocalis-edge-${crypto.randomUUID()}.mp3`);
      try {
        const tts = new EdgeTTS({
          voice: params.voice,
          lang: params.lang,
          outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
          rate: params.rate,
          timeout: 20000,
        });
        await tts.ttsPromise(params.text, tmpPath);
        const buffer = await fsp.readFile(tmpPath);
        if (buffer.byteLength < 128) {
          throw new Error('Speech service returned an empty audio stream.');
        }
        setCachedAudio(cacheKey, buffer);
        return buffer;
      } catch (err) {
        lastError = err;
        if (attempt < maxAttempts) {
          const delayMs = retryDelays[attempt - 1] ?? 1500;
          await sleep(delayMs);
          continue;
        }
        throw err;
      } finally {
        await fsp.unlink(tmpPath).catch(() => {});
      }
    }

    throw lastError instanceof Error ? lastError : new Error('Speech synthesis failed.');
  });
}

async function readJsonBody(req: VercelRequest): Promise<unknown> {
  if (req.body !== undefined) {
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > MAX_REQUEST_BODY_BYTES) {
        throw new PayloadTooLargeError('Request payload is too large.');
      }
      try {
        return JSON.parse(req.body);
      } catch {
        throw new InvalidJsonError('Request body must be valid JSON.');
      }
    }
    return req.body;
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError('Request payload is too large.');
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new InvalidJsonError('Request body must be valid JSON.');
  }
}

function sendJson(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

export default async function handler(req: VercelRequest, res: ServerResponse): Promise<void> {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  let body: unknown;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { error: err.message });
      return;
    }
    sendJson(res, 400, { error: 'Request body must be valid JSON.' });
    return;
  }

  const validated = validateEdgeSynthesisInput(body);
  if (!validated.ok) {
    sendJson(res, validated.status, { error: validated.error });
    return;
  }

  const startMs = performance.now();
  try {
    const mp3Buffer = await synthesizeEdgeWithRetry({
      text: validated.text,
      voice: validated.voice,
      lang: validated.lang,
      rate: validated.rate,
    });

    const elapsedMs = Math.round(performance.now() - startMs);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', String(mp3Buffer.byteLength));
    res.setHeader('X-Sample-Rate', '24000');
    res.setHeader('X-Generation-Ms', String(elapsedMs));
    res.setHeader('Cache-Control', 'no-store');
    res.end(mp3Buffer);
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : 'Speech synthesis failed.';
    console.error('[api/tts/edge] synthesis error:', rawMessage);
    const status = isRateLimitErrorMessage(rawMessage) ? 429 : 502;
    if (status === 429) {
      res.setHeader('Retry-After', '2');
    }
    sendJson(res, status, {
      error:
        status === 429
          ? 'Speech service is temporarily busy. Please wait a moment and try again.'
          : 'Unable to synthesize speech right now. Please try again shortly.',
    });
  }
}
