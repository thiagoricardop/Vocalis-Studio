import type { PlayerStatus } from '../types';

export interface PlaybackSnapshot {
  status: PlayerStatus;
  activeChunkIndex: number;
  chunkOffsetSec: number;
  chunkDurationSec: number;
  playbackRate: number;
  volume: number;
}

export interface ProgressivePlayerCallbacks {
  onStateChange: (snapshot: PlaybackSnapshot) => void;
  onChunkEnded: (chunkIndex: number) => void;
  onBufferingStart: (waitingForChunkIndex: number) => void;
  onBufferingEnd: (waitedMs: number) => void;
}

/**
 * Sample-accurate Web Audio API progressive chunk player.
 *
 * - Plays decoded Float32Array PCM chunks immediately upon arrival.
 * - Independent playback speed (0.5x to 3.0x) via AudioBufferSourceNode.playbackRate
 *   without regenerating speech.
 * - Handles seamless chunk handoff, pause/resume, seeking, and buffering recovery.
 */
export class ProgressiveAudioPlayer {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private activeSource: AudioBufferSourceNode | null = null;

  private audioBuffers = new Map<number, AudioBuffer>();
  private rawPcmMap = new Map<number, { pcm: Float32Array; sampleRate: number }>();

  private status: PlayerStatus = 'idle';
  private activeChunkIndex = 0;
  private chunkOffsetSec = 0;
  private chunkStartedCtxTime = 0;
  private playbackRate = 1.0;
  private volume = 1.0;
  private totalChunks = 0;

  private bufferingStartedAt: number | null = null;
  private rafId: number | null = null;
  private callbacks: ProgressivePlayerCallbacks;

  constructor(callbacks: ProgressivePlayerCallbacks) {
    this.callbacks = callbacks;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.volume;
      this.gainNode.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  setTotalChunks(count: number) {
    this.totalChunks = count;
  }

  clearBuffers() {
    this.stopSourceOnly();
    this.audioBuffers.clear();
    this.rawPcmMap.clear();
    this.activeChunkIndex = 0;
    this.chunkOffsetSec = 0;
    this.setStatus('idle');
  }

  /**
   * Registers a synthesized PCM chunk into the player's memory buffer.
   * If the player is currently buffering on this exact chunk, playback resumes immediately!
   */
  registerChunkAudio(chunkIndex: number, pcm: Float32Array, sampleRate: number) {
    this.rawPcmMap.set(chunkIndex, { pcm, sampleRate });

    // Create AudioBuffer eagerly if context exists, otherwise lazy on play
    if (this.ctx) {
      const buf = this.ctx.createBuffer(1, pcm.length, sampleRate);
      buf.copyToChannel(new Float32Array(pcm), 0);
      this.audioBuffers.set(chunkIndex, buf);
    } else {
      this.audioBuffers.delete(chunkIndex);
    }

    if (this.status === 'buffering' && this.activeChunkIndex === chunkIndex) {
      const waitedMs = this.bufferingStartedAt ? performance.now() - this.bufferingStartedAt : 0;
      this.bufferingStartedAt = null;
      this.callbacks.onBufferingEnd(waitedMs);
      this.startChunkPlayback(chunkIndex, this.chunkOffsetSec);
    }
  }

  hasChunkAudio(chunkIndex: number): boolean {
    return this.rawPcmMap.has(chunkIndex);
  }

  getChunkPcm(chunkIndex: number): { pcm: Float32Array; sampleRate: number } | undefined {
    return this.rawPcmMap.get(chunkIndex);
  }

  getAllReadyPcmInOrder(): Array<{ chunkIndex: number; pcm: Float32Array; sampleRate: number }> {
    return Array.from(this.rawPcmMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([chunkIndex, data]) => ({ chunkIndex, ...data }));
  }

  /**
   * Shifts cached buffer keys >= `fromIndex` by `delta` (used when an ungenerated
   * chunk is split on "Play from here" so all existing audio stays aligned).
   */
  shiftChunkIndices(fromIndex: number, delta: number) {
    if (delta === 0) return;
    const nextRaw = new Map<number, { pcm: Float32Array; sampleRate: number }>();
    for (const [idx, val] of this.rawPcmMap.entries()) {
      nextRaw.set(idx >= fromIndex ? idx + delta : idx, val);
    }
    this.rawPcmMap = nextRaw;

    const nextBufs = new Map<number, AudioBuffer>();
    for (const [idx, val] of this.audioBuffers.entries()) {
      nextBufs.set(idx >= fromIndex ? idx + delta : idx, val);
    }
    this.audioBuffers = nextBufs;

    if (this.activeChunkIndex >= fromIndex) {
      this.activeChunkIndex = Math.max(0, this.activeChunkIndex + delta);
    }
  }

  private getOrCreateBuffer(chunkIndex: number): AudioBuffer | null {
    const existing = this.audioBuffers.get(chunkIndex);
    if (existing) return existing;
    const raw = this.rawPcmMap.get(chunkIndex);
    if (!raw) return null;
    const ctx = this.ensureContext();
    const buf = ctx.createBuffer(1, raw.pcm.length, raw.sampleRate);
    buf.copyToChannel(new Float32Array(raw.pcm), 0);
    this.audioBuffers.set(chunkIndex, buf);
    return buf;
  }

  playFromChunk(chunkIndex: number, offsetSec = 0) {
    this.ensureContext();
    this.stopSourceOnly();
    this.activeChunkIndex = Math.max(0, chunkIndex);
    this.chunkOffsetSec = Math.max(0, offsetSec);

    if (this.rawPcmMap.has(this.activeChunkIndex)) {
      this.bufferingStartedAt = null;
      this.startChunkPlayback(this.activeChunkIndex, this.chunkOffsetSec);
    } else {
      this.bufferingStartedAt = performance.now();
      this.setStatus('buffering');
      this.callbacks.onBufferingStart(this.activeChunkIndex);
    }
  }

  private startChunkPlayback(chunkIndex: number, offsetSec: number) {
    const ctx = this.ensureContext();
    const buffer = this.getOrCreateBuffer(chunkIndex);
    if (!buffer) {
      this.bufferingStartedAt = performance.now();
      this.setStatus('buffering');
      this.callbacks.onBufferingStart(chunkIndex);
      return;
    }

    this.stopSourceOnly();

    const safeOffset = Math.max(0, Math.min(buffer.duration - 0.01, offsetSec));
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.playbackRate.value = this.playbackRate;
    source.connect(this.gainNode!);

    this.activeSource = source;
    this.activeChunkIndex = chunkIndex;
    this.chunkOffsetSec = safeOffset;
    this.chunkStartedCtxTime = ctx.currentTime;

    source.onended = () => {
      if (this.activeSource !== source) return;
      this.activeSource = null;
      if (this.status !== 'playing') return;

      this.callbacks.onChunkEnded(chunkIndex);
      const nextIndex = chunkIndex + 1;
      if (nextIndex < this.totalChunks) {
        this.activeChunkIndex = nextIndex;
        this.chunkOffsetSec = 0;
        if (this.rawPcmMap.has(nextIndex)) {
          this.startChunkPlayback(nextIndex, 0);
        } else {
          this.bufferingStartedAt = performance.now();
          this.setStatus('buffering');
          this.callbacks.onBufferingStart(nextIndex);
        }
      } else {
        this.chunkOffsetSec = buffer.duration;
        this.setStatus('completed');
      }
    };

    source.start(0, safeOffset);
    this.setStatus('playing');
    this.startTicker();
  }

  pause() {
    if (this.status !== 'playing' && this.status !== 'buffering') return;
    if (this.status === 'playing') {
      this.chunkOffsetSec = this.getCurrentChunkElapsed();
    }
    this.stopSourceOnly();
    this.setStatus('paused');
  }

  resume() {
    if (this.status === 'paused') {
      this.playFromChunk(this.activeChunkIndex, this.chunkOffsetSec);
    } else if (this.status === 'idle' || this.status === 'completed') {
      this.playFromChunk(this.status === 'completed' ? 0 : this.activeChunkIndex, 0);
    }
  }

  stop() {
    this.stopSourceOnly();
    this.bufferingStartedAt = null;
    this.chunkOffsetSec = 0;
    this.setStatus('idle');
  }

  setPlaybackRate(rate: number) {
    const clamped = Math.max(0.5, Math.min(3.0, rate));
    if (this.status === 'playing' && this.ctx && this.activeSource) {
      // Snapshot elapsed position before mutating playbackRate to keep position math exact
      this.chunkOffsetSec = this.getCurrentChunkElapsed();
      this.chunkStartedCtxTime = this.ctx.currentTime;
      this.activeSource.playbackRate.value = clamped;
    }
    this.playbackRate = clamped;
    this.emitSnapshot();
  }

  setVolume(vol: number) {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.gainNode) {
      this.gainNode.gain.value = this.volume;
    }
    this.emitSnapshot();
  }

  getStatus(): PlayerStatus {
    return this.status;
  }

  getActiveChunkIndex(): number {
    return this.activeChunkIndex;
  }

  getCurrentChunkElapsed(): number {
    const buf = this.audioBuffers.get(this.activeChunkIndex);
    const maxDur = buf?.duration ?? this.getRawDuration(this.activeChunkIndex);
    if (this.status === 'playing' && this.ctx && this.activeSource) {
      const delta = (this.ctx.currentTime - this.chunkStartedCtxTime) * this.playbackRate;
      return Math.max(0, Math.min(maxDur, this.chunkOffsetSec + delta));
    }
    return this.chunkOffsetSec;
  }

  private getRawDuration(chunkIndex: number): number {
    const raw = this.rawPcmMap.get(chunkIndex);
    return raw ? raw.pcm.length / raw.sampleRate : 0;
  }

  private stopSourceOnly() {
    this.stopTicker();
    if (this.activeSource) {
      const src = this.activeSource;
      this.activeSource = null;
      src.onended = null;
      try {
        src.stop();
      } catch {
        // Already stopped
      }
      src.disconnect();
    }
  }

  private setStatus(next: PlayerStatus) {
    this.status = next;
    if (next !== 'playing') {
      this.stopTicker();
    }
    this.emitSnapshot();
  }

  private emitSnapshot() {
    const dur =
      this.audioBuffers.get(this.activeChunkIndex)?.duration ??
      this.getRawDuration(this.activeChunkIndex);
    this.callbacks.onStateChange({
      status: this.status,
      activeChunkIndex: this.activeChunkIndex,
      chunkOffsetSec: this.getCurrentChunkElapsed(),
      chunkDurationSec: dur,
      playbackRate: this.playbackRate,
      volume: this.volume,
    });
  }

  private startTicker() {
    this.stopTicker();
    const tick = () => {
      if (this.status !== 'playing') return;
      this.emitSnapshot();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private stopTicker() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}

/**
 * Standalone lightweight player for voice previews, "Read selection" clips,
 * and Voice Comparison Laboratory A/B/C audition mode.
 */
export class ClipAudioPlayer {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private source: AudioBufferSourceNode | null = null;
  private buffer: AudioBuffer | null = null;
  private startedAt = 0;
  private offsetSec = 0;
  private isPlaying = false;
  private volume = 1;
  private rate = 1;
  private onProgressCb?: (elapsed: number, duration: number, playing: boolean) => void;
  private rafId: number | null = null;

  private ensureCtx(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = this.volume;
      this.gainNode.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  play(
    pcm: Float32Array,
    sampleRate: number,
    options?: {
      startRatio?: number;
      startOffsetSec?: number;
      volume?: number;
      rate?: number;
      onProgress?: (elapsed: number, duration: number, playing: boolean) => void;
    }
  ) {
    this.stop();
    const ctx = this.ensureCtx();
    const buf = ctx.createBuffer(1, pcm.length, sampleRate);
    buf.copyToChannel(new Float32Array(pcm), 0);
    this.buffer = buf;

    this.volume = options?.volume ?? 1;
    this.rate = options?.rate ?? 1;
    if (this.gainNode) this.gainNode.gain.value = this.volume;

    const startOffset =
      options?.startOffsetSec !== undefined
        ? options.startOffsetSec
        : options?.startRatio !== undefined
          ? buf.duration * Math.max(0, Math.min(0.98, options.startRatio))
          : 0;

    this.offsetSec = Math.max(0, Math.min(buf.duration - 0.01, startOffset));
    this.onProgressCb = options?.onProgress;

    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = this.rate;
    src.connect(this.gainNode!);
    this.source = src;
    this.startedAt = ctx.currentTime;
    this.isPlaying = true;

    src.onended = () => {
      if (this.source !== src) return;
      this.source = null;
      this.isPlaying = false;
      this.offsetSec = 0;
      this.stopTick();
      this.onProgressCb?.(buf.duration, buf.duration, false);
    };

    src.start(0, this.offsetSec);
    this.startTick();
  }

  setVolume(vol: number) {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.gainNode) this.gainNode.gain.value = this.volume;
  }

  getProgress(): { elapsed: number; duration: number; ratio: number; playing: boolean } {
    const duration = this.buffer?.duration ?? 0;
    if (!this.isPlaying || !this.ctx || !this.buffer) {
      return { elapsed: this.offsetSec, duration, ratio: duration > 0 ? this.offsetSec / duration : 0, playing: false };
    }
    const elapsed = Math.min(duration, this.offsetSec + (this.ctx.currentTime - this.startedAt) * this.rate);
    return { elapsed, duration, ratio: duration > 0 ? elapsed / duration : 0, playing: true };
  }

  stop() {
    this.stopTick();
    if (this.source) {
      const s = this.source;
      this.source = null;
      s.onended = null;
      try {
        s.stop();
      } catch {
        // ignore
      }
      s.disconnect();
    }
    this.isPlaying = false;
  }

  private startTick() {
    this.stopTick();
    const loop = () => {
      if (!this.isPlaying || !this.buffer) return;
      const p = this.getProgress();
      this.onProgressCb?.(p.elapsed, p.duration, true);
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  private stopTick() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }
}
