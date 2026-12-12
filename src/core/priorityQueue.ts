import type { SpeechChunk } from '../types';

export interface QueueSchedulePlan {
  /** Ordered list of chunk indices to synthesize next, highest priority first. */
  orderedIndices: number[];
  /** Number of chunks immediately needed to satisfy the lookahead buffer target. */
  urgentCount: number;
  /** Current seconds of audio ready ahead of playbackIndex. */
  bufferedAheadSec: number;
  /** Whether generation should continue pre-buffering or pause temporarily if memory cap hit. */
  shouldGenerateNext: boolean;
}

/**
 * Computes the next prioritized chunk synthesis order starting from `playbackIndex`.
 *
 * Rules:
 * 1. Never discard already-ready chunks.
 * 2. Prioritize `playbackIndex` first, then `playbackIndex + 1`, `playbackIndex + 2`, ...
 * 3. Only after everything from `playbackIndex` to end-of-document is ready, optionally fill earlier chunks.
 * 4. Respect lookahead buffer targets and failed-chunk retry limits.
 */
export function computeGenerationOrder(params: {
  chunks: SpeechChunk[];
  playbackIndex: number;
  playbackOffsetInChunkSec?: number;
  bufferTargetSec?: number;
  /** Optional hard lookahead cap: when bufferedAheadSec >= maxLookaheadSec, pause further generation until playback consumes buffer. */
  maxLookaheadSec?: number;
  maxRetries?: number;
  backfillEarlier?: boolean;
}): QueueSchedulePlan {
  const {
    chunks,
    playbackIndex,
    playbackOffsetInChunkSec = 0,
    bufferTargetSec = 25,
    maxLookaheadSec,
    maxRetries = 2,
    backfillEarlier = false,
  } = params;

  if (chunks.length === 0) {
    return { orderedIndices: [], urgentCount: 0, bufferedAheadSec: 0, shouldGenerateNext: false };
  }

  const safeStart = Math.max(0, Math.min(chunks.length - 1, playbackIndex));

  // Measure contiguous ready audio ahead of current playback cursor
  let bufferedAheadSec = 0;
  for (let i = safeStart; i < chunks.length; i++) {
    const c = chunks[i];
    if (c.status !== 'ready') break;
    const dur = c.actualDurationSec ?? c.estimatedDurationSec;
    if (i === safeStart) {
      bufferedAheadSec += Math.max(0, dur - playbackOffsetInChunkSec);
    } else {
      bufferedAheadSec += dur;
    }
  }

  const orderedIndices: number[] = [];
  let urgentCount = 0;
  let projectedBuffer = bufferedAheadSec;

  // Forward pass from active playback position
  for (let i = safeStart; i < chunks.length; i++) {
    const c = chunks[i];
    const needsWork =
      c.status === 'ungenerated' ||
      c.status === 'waiting' ||
      c.status === 'cancelled' ||
      (c.status === 'failed' && c.retries < maxRetries);

    if (needsWork) {
      orderedIndices.push(i);
      if (projectedBuffer < bufferTargetSec) {
        urgentCount++;
        projectedBuffer += c.estimatedDurationSec;
      }
    }
  }

  // Optional backfill pass for earlier chunks (only after forward queue finishes)
  if (backfillEarlier) {
    for (let i = 0; i < safeStart; i++) {
      const c = chunks[i];
      const needsWork =
        c.status === 'ungenerated' ||
        c.status === 'waiting' ||
        c.status === 'cancelled' ||
        (c.status === 'failed' && c.retries < maxRetries);
      if (needsWork) {
        orderedIndices.push(i);
      }
    }
  }

  const lookaheadSatisfied =
    typeof maxLookaheadSec === 'number' &&
    maxLookaheadSec > 0 &&
    bufferedAheadSec >= maxLookaheadSec;

  return {
    orderedIndices,
    urgentCount,
    bufferedAheadSec,
    shouldGenerateNext: orderedIndices.length > 0 && !lookaheadSatisfied,
  };
}

/**
 * Calculates Real-Time Factor (RTF = generation time / audio duration).
 * RTF < 1.0 means synthesis is faster than real-time playback.
 * RTF > 1.0 means synthesis is slower than real-time playback and may buffer.
 */
export function calculateRealtimeFactor(generationMs: number, audioDurationSec: number): number | null {
  if (audioDurationSec <= 0 || generationMs <= 0) return null;
  return generationMs / (audioDurationSec * 1000);
}

/**
 * Recommends an adaptive steady-state chunk character limit based on measured hardware RTF.
 * Faster hardware (WebGPU / fast CPU) benefits from slightly larger chunks for richer prosody.
 * Slower hardware keeps chunks tighter to reduce wait time on seeks and underrun recovery.
 */
export function recommendAdaptiveChunkChars(rtf: number | null, baseChars = 360): number {
  if (rtf === null) return baseChars;
  if (rtf <= 0.35) return Math.min(440, Math.round(baseChars * 1.15));
  if (rtf <= 0.85) return baseChars;
  if (rtf <= 1.4) return Math.max(220, Math.round(baseChars * 0.78));
  return Math.max(170, Math.round(baseChars * 0.6));
}
