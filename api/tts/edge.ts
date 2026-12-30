import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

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

/**
 * Maximum characters sent in a single Edge Read Aloud WebSocket SSML turn.
 * Keeping each upstream turn <= 1,250 chars matches client steady chunks (1 turn)
 * while preventing Microsoft Edge's WSS endpoint from timing out on huge passages.
 */
export const EDGE_MAX_TURN_CHARS = 1250;

const EDGE_MIN_SPACING_MS = 120;
const MAX_UPSTREAM_CONCURRENCY = 2;
const SERVER_CACHE_MAX_ENTRIES = 80;
const FIRST_BYTE_TIMEOUT_MS = 10000;
const IDLE_STREAM_TIMEOUT_MS = 9000;
const MAX_TURN_TIMEOUT_MS = 26000;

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
class SynthesisAbortError extends Error {
  constructor(message = 'Speech synthesis request was cancelled.') {
    super(message);
    this.name = 'AbortError';
  }
}

const audioLruCache = new Map<string, Buffer>();
const inFlightSynthesis = new Map<string, Promise<Buffer>>();
let activeUpstreamCount = 0;
const upstreamWaiters: Array<() => void> = [];
let spacingTail: Promise<void> = Promise.resolve();
let lastUpstreamLaunchAt = 0;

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

export function isTimeoutErrorMessage(message: string): boolean {
  return /timed?\s*out|timeout|stalled|ETIMEDOUT/i.test(message);
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError';
}

/**
 * Strips XML-unsafe control characters, invisible zero-width format characters,
 * and unpaired UTF-16 surrogates while preserving natural line breaks and tabs.
 */
export function sanitizeEdgeText(input: string): string {
  // Replace lone surrogates without corrupting valid surrogate pairs (emojis, CJK ext)
  let out = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input[i] + input[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += input[i];
  }

  return out
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFFE\uFFFF]/g, '')
    .trim();
}

/**
 * Splits long text cleanly into compact Edge TTS WebSocket turns at paragraph,
 * sentence, clause, or word boundaries so upstream turns finish quickly and
 * avoid silent `Path:turn.end` timeouts.
 */
export function splitTextForEdgeTurn(text: string, maxChars = EDGE_MAX_TURN_CHARS): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const segments: string[] = [];
  let remaining = trimmed;

  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars);
    const minSplit = Math.floor(maxChars * 0.4);

    // Prefer paragraph break -> sentence boundary -> clause boundary -> word space
    let splitIdx = -1;
    const paraBreak = window.lastIndexOf('\n');
    if (paraBreak >= minSplit) {
      splitIdx = paraBreak + 1;
    }

    if (splitIdx < 0) {
      const sentenceMatches = Array.from(window.matchAll(/[.!?]["'”’)\]]?(?=\s|$)/g));
      for (let i = sentenceMatches.length - 1; i >= 0; i--) {
        const m = sentenceMatches[i];
        const endPos = (m.index ?? 0) + m[0].length;
        if (endPos >= minSplit) {
          splitIdx = endPos;
          break;
        }
      }
    }

    if (splitIdx < 0) {
      const clauseIdx = Math.max(
        window.lastIndexOf('; '),
        window.lastIndexOf(': '),
        window.lastIndexOf(' — '),
        window.lastIndexOf(', ')
      );
      if (clauseIdx >= minSplit) {
        splitIdx = clauseIdx + 1;
      }
    }

    if (splitIdx < 0) {
      const spaceIdx = window.lastIndexOf(' ');
      splitIdx = spaceIdx > 0 ? spaceIdx + 1 : maxChars;
    }

    const piece = remaining.slice(0, splitIdx).trim();
    if (piece) segments.push(piece);
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining) {
    segments.push(remaining);
  }
  return segments;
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
  const rawText = typeof record.text === 'string' ? sanitizeEdgeText(record.text) : '';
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

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(new SynthesisAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new SynthesisAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function acquireUpstreamSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new SynthesisAbortError();
  }
  while (activeUpstreamCount >= MAX_UPSTREAM_CONCURRENCY) {
    await new Promise<void>((resolve, reject) => {
      const onWake = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = upstreamWaiters.indexOf(onWake);
        if (idx >= 0) upstreamWaiters.splice(idx, 1);
        reject(new SynthesisAbortError());
      };
      upstreamWaiters.push(onWake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    if (signal?.aborted) {
      throw new SynthesisAbortError();
    }
  }
  activeUpstreamCount++;
}

function releaseUpstreamSlot(): void {
  activeUpstreamCount = Math.max(0, activeUpstreamCount - 1);
  const next = upstreamWaiters.shift();
  if (next) next();
}

async function waitForPoliteLaunchSpacing(signal?: AbortSignal): Promise<void> {
  const gate = spacingTail.then(async () => {
    if (signal?.aborted) throw new SynthesisAbortError();
    const elapsed = Date.now() - lastUpstreamLaunchAt;
    if (lastUpstreamLaunchAt > 0 && elapsed < EDGE_MIN_SPACING_MS) {
      await sleep(EDGE_MIN_SPACING_MS - elapsed, signal);
    }
    lastUpstreamLaunchAt = Date.now();
  });
  spacingTail = gate.then(
    () => undefined,
    () => undefined
  );
  await gate;
}

async function enqueueEdgeTask<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  await acquireUpstreamSlot(signal);
  try {
    await waitForPoliteLaunchSpacing(signal);
    if (signal?.aborted) {
      throw new SynthesisAbortError();
    }
    return await task();
  } finally {
    releaseUpstreamSlot();
  }
}

type EdgeTTSConstructor = typeof import('node-edge-tts').EdgeTTS;
let cachedEdgeTTSConstructor: EdgeTTSConstructor | null = null;

async function getEdgeTTSConstructor(): Promise<EdgeTTSConstructor> {
  if (cachedEdgeTTSConstructor) return cachedEdgeTTSConstructor;
  const mod = (await import('node-edge-tts')) as {
    EdgeTTS?: EdgeTTSConstructor;
    default?: { EdgeTTS?: EdgeTTSConstructor };
  };
  const ctor = mod.EdgeTTS ?? mod.default?.EdgeTTS;
  if (!ctor) {
    throw new Error('Edge TTS module did not expose EdgeTTS constructor.');
  }
  cachedEdgeTTSConstructor = ctor;
  return ctor;
}

/**
 * Streams a single Edge TTS turn directly into memory with fast first-byte
 * stall detection and a sliding inactivity watchdog so hung WebSockets fail
 * fast and retry cleanly instead of waiting out a long monolithic timeout.
 */
async function synthesizeSingleTurn(params: {
  text: string;
  voice: string;
  lang: string;
  rate: string;
  signal?: AbortSignal;
}): Promise<Buffer> {
  if (params.signal?.aborted) {
    throw new SynthesisAbortError();
  }

  const EdgeTTS = await getEdgeTTSConstructor();
  const tts = new EdgeTTS({
    voice: params.voice,
    lang: params.lang,
    outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
    rate: params.rate,
    timeout: MAX_TURN_TIMEOUT_MS,
  });

  const stream = tts.streamAudio(params.text);
  const chunks: Buffer[] = [];
  let receivedAudio = false;

  const nextWithWatchdog = (): Promise<IteratorResult<Buffer | { part: string; start: number; end: number }>> => {
    const limitMs = receivedAudio ? IDLE_STREAM_TIMEOUT_MS : FIRST_BYTE_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        params.signal?.removeEventListener('abort', onAbort);
        fn();
      };

      const onAbort = () => {
        finish(() => reject(new SynthesisAbortError()));
      };

      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new Error(
              receivedAudio
                ? 'Timed out waiting for Edge TTS stream to finish'
                : 'Timed out waiting for Edge TTS'
            )
          )
        );
      }, limitMs);

      if (params.signal?.aborted) {
        onAbort();
        return;
      }
      params.signal?.addEventListener('abort', onAbort, { once: true });

      stream.next().then(
        (result) => finish(() => resolve(result)),
        (err) => finish(() => reject(err))
      );
    });
  };

  try {
    while (true) {
      const step = await nextWithWatchdog();
      if (step.done) break;
      if (Buffer.isBuffer(step.value) && step.value.length > 0) {
        receivedAudio = true;
        chunks.push(step.value);
      }
    }
  } catch (err) {
    await stream.return?.(undefined).catch(() => {});
    throw err;
  }

  const buffer = Buffer.concat(chunks);
  if (buffer.byteLength < 128) {
    throw new Error('Speech service returned an empty audio stream.');
  }
  return buffer;
}

async function synthesizeSegmentWithRetry(params: {
  text: string;
  voice: string;
  lang: string;
  rate: string;
  signal?: AbortSignal;
  depth?: number;
}): Promise<Buffer> {
  const depth = params.depth ?? 0;
  const maxAttempts = depth === 0 ? 3 : 2;
  const retryDelays = [350, 900];
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (params.signal?.aborted) {
      throw new SynthesisAbortError();
    }
    try {
      return await enqueueEdgeTask(
        () =>
          synthesizeSingleTurn({
            text: params.text,
            voice: params.voice,
            lang: params.lang,
            rate: params.rate,
            signal: params.signal,
          }),
        params.signal
      );
    } catch (err) {
      if (isAbortError(err)) {
        throw err;
      }
      lastError = err;
      const msg = err instanceof Error ? err.message : '';

      // If a longer segment timed out, split it in half on retry so Edge responds quickly
      if (isTimeoutErrorMessage(msg) && depth < 2 && params.text.length > 360) {
        const halves = splitTextForEdgeTurn(params.text, Math.ceil(params.text.length / 2));
        if (halves.length > 1) {
          const buffers: Buffer[] = [];
          for (const part of halves) {
            buffers.push(
              await synthesizeSegmentWithRetry({
                text: part,
                voice: params.voice,
                lang: params.lang,
                rate: params.rate,
                signal: params.signal,
                depth: depth + 1,
              })
            );
          }
          return Buffer.concat(buffers);
        }
      }

      if (attempt < maxAttempts) {
        const delayMs = retryDelays[attempt - 1] ?? 900;
        await sleep(delayMs, params.signal);
        continue;
      }
      throw err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Speech synthesis failed.');
}

export async function synthesizeEdgeWithRetry(params: {
  text: string;
  voice: string;
  lang: string;
  rate: string;
  signal?: AbortSignal;
}): Promise<Buffer> {
  const cacheKey = getCacheKey(params.voice, params.rate, params.text);
  const cached = getCachedAudio(cacheKey);
  if (cached) {
    return cached;
  }

  // Coalesce identical concurrent requests when not using an isolated abort signal
  const existingFlight = !params.signal ? inFlightSynthesis.get(cacheKey) : undefined;
  if (existingFlight) {
    return existingFlight;
  }

  const runPromise = (async () => {
    const segments = splitTextForEdgeTurn(params.text, EDGE_MAX_TURN_CHARS);
    const buffers = new Array<Buffer>(segments.length);

    let nextIdx = 0;
    const workerCount = Math.min(MAX_UPSTREAM_CONCURRENCY, segments.length);
    const runWorker = async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= segments.length) return;
        const seg = segments[idx];
        const segKey = getCacheKey(params.voice, params.rate, seg);
        const segCached = getCachedAudio(segKey);
        if (segCached) {
          buffers[idx] = segCached;
          continue;
        }
        const segBuffer = await synthesizeSegmentWithRetry({
          text: seg,
          voice: params.voice,
          lang: params.lang,
          rate: params.rate,
          signal: params.signal,
        });
        setCachedAudio(segKey, segBuffer);
        buffers[idx] = segBuffer;
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    const fullBuffer = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
    setCachedAudio(cacheKey, fullBuffer);
    return fullBuffer;
  })();

  if (!params.signal) {
    inFlightSynthesis.set(cacheKey, runPromise);
  }
  try {
    return await runPromise;
  } finally {
    if (inFlightSynthesis.get(cacheKey) === runPromise) {
      inFlightSynthesis.delete(cacheKey);
    }
  }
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

type HeaderBag = Record<string, string | string[] | undefined> | undefined;

function readHeader(headers: HeaderBag, name: string): string {
  if (!headers) return '';
  const direct = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(direct)) return (direct[0] ?? '').trim();
  return typeof direct === 'string' ? direct.trim() : '';
}

export function parseAllowedOrigins(rawEnv?: string): Set<string> {
  const allowed = new Set<string>();
  const source = rawEnv ?? process.env.ALLOWED_ORIGINS ?? '';
  for (const entry of source.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        allowed.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore malformed entries
    }
  }
  return allowed;
}

export interface OriginCheckResult {
  allowed: boolean;
  corsOrigin?: string;
  error?: string;
}

/**
 * Protects /api/tts/edge from unauthorized cross-site embedding or scraping while
 * supporting same-origin browser requests and explicit ALLOWED_ORIGINS personal relays.
 */
export function checkRequestOrigin(
  headers: HeaderBag,
  allowedOriginsEnv?: string
): OriginCheckResult {
  const originHeader = readHeader(headers, 'origin');
  const refererHeader = readHeader(headers, 'referer');
  const secFetchSite = readHeader(headers, 'sec-fetch-site').toLowerCase();
  const forwardedHost = readHeader(headers, 'x-forwarded-host').split(',')[0]?.trim() || '';
  const hostHeader = (forwardedHost || readHeader(headers, 'host')).toLowerCase();
  const allowedOrigins = parseAllowedOrigins(allowedOriginsEnv);

  if (originHeader) {
    try {
      const parsed = new URL(originHeader);
      const originLower = parsed.origin.toLowerCase();
      if (hostHeader && parsed.host.toLowerCase() === hostHeader) {
        return { allowed: true };
      }
      if (allowedOrigins.has(originLower)) {
        return { allowed: true, corsOrigin: parsed.origin };
      }
      return {
        allowed: false,
        error: 'Cross-origin requests are not allowed for this speech endpoint.',
      };
    } catch {
      return {
        allowed: false,
        error: 'Invalid request origin.',
      };
    }
  }

  if (secFetchSite === 'cross-site') {
    return {
      allowed: false,
      error: 'Cross-site requests are not allowed for this speech endpoint.',
    };
  }

  if (refererHeader && hostHeader) {
    try {
      const parsed = new URL(refererHeader);
      const refOriginLower = parsed.origin.toLowerCase();
      if (parsed.host.toLowerCase() === hostHeader || allowedOrigins.has(refOriginLower)) {
        return { allowed: true };
      }
      return {
        allowed: false,
        error: 'Cross-origin requests are not allowed for this speech endpoint.',
      };
    } catch {
      return { allowed: false, error: 'Invalid request referer.' };
    }
  }

  return { allowed: true };
}

export function applyCorsHeaders(res: ServerResponse, corsOrigin?: string): void {
  if (!corsOrigin) return;
  res.setHeader('Access-Control-Allow-Origin', corsOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Max-Age', '600');
}

export function getClientIp(headers: HeaderBag, remoteAddress?: string | null): string {
  const vercelFwd = readHeader(headers, 'x-vercel-forwarded-for');
  if (vercelFwd) return vercelFwd.split(',')[0].trim();
  const fwd = readHeader(headers, 'x-forwarded-for');
  if (fwd) return fwd.split(',')[0].trim();
  const realIp = readHeader(headers, 'x-real-ip');
  if (realIp) return realIp;
  return (remoteAddress || 'local').trim();
}

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSec: number;
  remainingRequests: number;
}

interface RateBucketEntry {
  ts: number;
  chars: number;
}

export function createSlidingWindowRateLimiter(options?: {
  windowMs?: number;
  maxRequests?: number;
  maxChars?: number;
  maxTrackedKeys?: number;
}) {
  const windowMs = options?.windowMs ?? 60_000;
  const maxRequests = options?.maxRequests ?? 45;
  const maxChars = options?.maxChars ?? 60_000;
  const maxTrackedKeys = options?.maxTrackedKeys ?? 2000;
  const buckets = new Map<string, RateBucketEntry[]>();

  return {
    consume(key: string, charCount: number, now = Date.now()): RateLimitDecision {
      const cutoff = now - windowMs;
      const existing = buckets.get(key) ?? [];
      const active = existing.filter((entry) => entry.ts > cutoff);

      const usedChars = active.reduce((sum, entry) => sum + entry.chars, 0);
      if (active.length >= maxRequests || usedChars + charCount > maxChars) {
        const oldestTs = active[0]?.ts ?? now;
        const retryAfterSec = Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000));
        buckets.set(key, active);
        return {
          allowed: false,
          retryAfterSec,
          remainingRequests: Math.max(0, maxRequests - active.length),
        };
      }

      active.push({ ts: now, chars: Math.max(1, charCount) });
      // Refresh LRU insertion order
      buckets.delete(key);
      buckets.set(key, active);

      if (buckets.size > maxTrackedKeys) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey) buckets.delete(oldestKey);
      }

      return {
        allowed: true,
        retryAfterSec: 0,
        remainingRequests: Math.max(0, maxRequests - active.length),
      };
    },
  };
}

export const defaultEdgeRateLimiter = createSlidingWindowRateLimiter();

export default async function handler(req: VercelRequest, res: ServerResponse): Promise<void> {
  const originCheck = checkRequestOrigin(req.headers);
  applyCorsHeaders(res, originCheck.corsOrigin);

  if (req.method === 'OPTIONS') {
    if (!originCheck.allowed) {
      sendJson(res, 403, { error: originCheck.error || 'Origin not allowed.' });
      return;
    }
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    sendJson(res, 405, { error: 'Method not allowed.' });
    return;
  }

  if (!originCheck.allowed) {
    sendJson(res, 403, { error: originCheck.error || 'Origin not allowed.' });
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

  const clientIp = getClientIp(req.headers, req.socket?.remoteAddress);
  const rateDecision = defaultEdgeRateLimiter.consume(clientIp, validated.text.length);
  if (!rateDecision.allowed) {
    res.setHeader('Retry-After', String(rateDecision.retryAfterSec));
    sendJson(res, 429, {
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
  if (typeof res.on === 'function') {
    res.on('close', onResponseClose);
  }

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
    res.statusCode = 200;
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', String(mp3Buffer.byteLength));
    res.setHeader('X-Sample-Rate', '24000');
    res.setHeader('X-Generation-Ms', String(elapsedMs));
    res.setHeader('Cache-Control', 'no-store');
    res.end(mp3Buffer);
  } catch (err) {
    if (isAbortError(err) || res.writableEnded || abortController.signal.aborted) {
      return;
    }
    const rawMessage = err instanceof Error ? err.message : 'Speech synthesis failed.';
    console.error('[api/tts/edge] synthesis error:', rawMessage);
    const isRateLimit = isRateLimitErrorMessage(rawMessage);
    const isTimeout = isTimeoutErrorMessage(rawMessage);
    const status = isRateLimit ? 429 : isTimeout ? 504 : 502;
    if (status === 429) {
      res.setHeader('Retry-After', '2');
    } else if (status === 504) {
      res.setHeader('Retry-After', '1');
    }
    sendJson(res, status, {
      error: isRateLimit
        ? 'Speech service is temporarily busy. Please wait a moment and try again.'
        : isTimeout
          ? 'Speech service took too long to respond. Retrying shortly.'
          : 'Unable to synthesize speech right now. Please try again shortly.',
    });
  } finally {
    if (typeof res.off === 'function') {
      res.off('close', onResponseClose);
    }
  }
}
