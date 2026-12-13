import { validatePcmAudio } from '../core/audioEncoder';
import { buildAudioCacheKey } from '../core/textNormalizer';
import { getVoiceById, VOICE_CATALOG } from '../core/voiceRegistry';
import { decodeAudioDataSafe } from './iosAudioSession';
import type {
  EngineId,
  ServiceStage,
  SynthesizedAudio,
  TTSGenerateParams,
  VoiceMetadata,
} from '../types';

export class RateLimitError extends Error {
  readonly status = 429;
  readonly retryAfterSec: number | null;

  constructor(message: string, retryAfterSec: number | null = null) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterSec = retryAfterSec;
  }
}

function abortableWait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('Synthesis cancelled', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Microsoft Edge Read Aloud neural TTS provider.
 * - Serializes outbound requests with polite spacing to prevent rate-limit spikes.
 * - Retries transient HTTP 429/502/503/504 responses automatically with backoff.
 * - Decodes 24 kHz neural MP3 into validated Float32 PCM for seamless progressive
 *   playback and verified MP3/WAV exports.
 */
export class EdgeReadAloudProvider {
  readonly id: EngineId = 'edge-read-aloud';
  readonly name = 'Microsoft Edge Read Aloud';

  private status: ServiceStage = 'connecting';
  private requestTail: Promise<unknown> = Promise.resolve();
  private lastRequestCompletedAt = 0;

  getStatus(): ServiceStage {
    return this.status;
  }

  getModelVersion(): string {
    return 'edge-24khz-96k';
  }

  getVoices(): VoiceMetadata[] {
    return VOICE_CATALOG;
  }

  async initialize(): Promise<{ initMs: number }> {
    const start = performance.now();
    this.status = 'connecting';
    try {
      const res = await fetch('/api/tts/edge/status', { method: 'GET' });
      if (!res.ok) {
        throw new Error(`Speech service returned HTTP ${res.status}`);
      }
      const data = (await res.json()) as { available?: boolean };
      if (!data.available) {
        this.status = 'error';
        throw new Error('Microsoft Edge Read Aloud service is currently unavailable.');
      }
      this.status = 'ready';
      return { initMs: Math.max(1, performance.now() - start) };
    } catch (err) {
      this.status = 'error';
      throw err instanceof Error ? err : new Error('Unable to connect to the speech service.');
    }
  }

  async generate(params: TTSGenerateParams): Promise<SynthesizedAudio> {
    const run = this.requestTail.then(async () => {
      if (params.signal?.aborted) {
        throw new DOMException('Synthesis cancelled', 'AbortError');
      }

      // Maintain gentle 220ms spacing between consecutive upstream requests
      const sinceLast = Date.now() - this.lastRequestCompletedAt;
      if (this.lastRequestCompletedAt > 0 && sinceLast < 220) {
        await abortableWait(220 - sinceLast, params.signal);
      }

      const start = performance.now();
      const voiceMeta = getVoiceById(params.voiceId);
      const voice = voiceMeta?.edgeVoiceName ?? 'en-US-AndrewMultilingualNeural';
      const speed = params.speed ?? 1.0;

      const maxAttempts = 3;
      const retryDelaysMs = [1100, 2400];
      let arrayBuffer: ArrayBuffer | null = null;

      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          if (params.signal?.aborted) {
            throw new DOMException('Synthesis cancelled', 'AbortError');
          }

          const attemptCtrl = new AbortController();
          let timedOutLocally = false;
          const onOuterAbort = () => attemptCtrl.abort();
          params.signal?.addEventListener('abort', onOuterAbort, { once: true });
          const attemptTimer = setTimeout(() => {
            timedOutLocally = true;
            attemptCtrl.abort();
          }, 35000);

          let res: Response;
          try {
            res = await fetch('/api/tts/edge', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              signal: attemptCtrl.signal,
              body: JSON.stringify({
                text: params.text,
                voice,
                speed,
              }),
            });
          } catch (fetchErr) {
            clearTimeout(attemptTimer);
            params.signal?.removeEventListener('abort', onOuterAbort);
            if (params.signal?.aborted) {
              throw new DOMException('Synthesis cancelled', 'AbortError');
            }
            if (attempt < maxAttempts) {
              const waitMs = retryDelaysMs[attempt - 1] ?? 1800;
              await abortableWait(waitMs, params.signal);
              continue;
            }
            throw timedOutLocally
              ? new Error('Speech synthesis timed out. Please try again.')
              : fetchErr instanceof Error
                ? fetchErr
                : new Error('Unable to reach the speech service.');
          } finally {
            clearTimeout(attemptTimer);
            params.signal?.removeEventListener('abort', onOuterAbort);
          }

          if (res.ok) {
            arrayBuffer = await res.arrayBuffer();
            this.status = 'ready';
            break;
          }

          let msg = `Speech synthesis failed (HTTP ${res.status})`;
          try {
            const errJson = (await res.json()) as { error?: string };
            if (errJson.error) msg = errJson.error;
          } catch {
            // Keep clean HTTP fallback message
          }

          const retryable =
            res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504;

          if (retryable && attempt < maxAttempts) {
            const retryAfterHeader = res.headers.get('Retry-After');
            const retryAfterSec = retryAfterHeader ? Number.parseFloat(retryAfterHeader) : Number.NaN;
            const waitMs =
              Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(4000, Math.ceil(retryAfterSec * 1000))
                : retryDelaysMs[attempt - 1] ?? 1800;
            await abortableWait(waitMs, params.signal);
            continue;
          }

          if (res.status === 429) {
            throw new RateLimitError(
              'Speech service is temporarily busy. Wait a couple of seconds and try again.',
              3
            );
          }
          throw new Error(msg);
        }
      } finally {
        this.lastRequestCompletedAt = Date.now();
      }

      if (!arrayBuffer) {
        throw new Error('Speech service returned an empty response.');
      }

      const decoded = await decodeAudioDataSafe(arrayBuffer);
      const pcm = new Float32Array(decoded.getChannelData(0));
      const validation = validatePcmAudio(pcm, decoded.sampleRate);
      if (!validation.valid) {
        throw new Error(`Invalid audio response: ${validation.reason}`);
      }

      const generationMs = performance.now() - start;
      const cacheKey = buildAudioCacheKey({
        normalizedText: params.text,
        engine: this.id,
        modelVersion: this.getModelVersion(),
        voiceId: params.voiceId,
        speed,
      });

      return {
        pcm,
        sampleRate: decoded.sampleRate,
        durationSec: validation.durationSec,
        generationMs,
        cacheKey,
        mp3Bytes: new Uint8Array(arrayBuffer.slice(0)),
      };
    });

    this.requestTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}

export const edgeProvider = new EdgeReadAloudProvider();
