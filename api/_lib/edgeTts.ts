import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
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

    const { EdgeTTS } = await import('node-edge-tts');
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
