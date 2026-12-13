import { encodeWavBytes } from '../core/audioEncoder';
import type { PlayerStatus } from '../types';
import {
  configurePreservesPitch,
  getClipAudioElement,
  getPrimaryAudioElement,
  getSilentWavUrl,
  releasePlaybackKeepAlive,
  setPreferredAudioSessionPlayback,
  unlockAudioEngine,
  updateMediaSessionPosition,
} from './iosAudioSession';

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

interface StoredChunkAudio {
  pcm: Float32Array;
  sampleRate: number;
  mp3Bytes?: Uint8Array;
  durationSec: number;
  blobUrl?: string;
}

function buildAudioBlobUrl(entry: StoredChunkAudio): string {
  if (entry.blobUrl) return entry.blobUrl;
  let blob: Blob;
  if (entry.mp3Bytes && entry.mp3Bytes.byteLength > 0) {
    const copy = new Uint8Array(entry.mp3Bytes.byteLength);
    copy.set(entry.mp3Bytes);
    blob = new Blob([copy], { type: 'audio/mpeg' });
  } else {
    const wavBytes = encodeWavBytes(entry.pcm, entry.sampleRate);
    const copy = new Uint8Array(wavBytes.byteLength);
    copy.set(wavBytes);
    blob = new Blob([copy], { type: 'audio/wav' });
  }
  entry.blobUrl = URL.createObjectURL(blob);
  return entry.blobUrl;
}

/**
 * Background-safe native HTML5 <audio> progressive chunk player.
 *
 * - Reuses a single gesture-primed <audio playsinline> element so iOS Safari,
 *   iOS Chrome, Android Chrome, and desktop browsers keep playing seamlessly when
 *   the screen turns off or the user switches apps.
 * - Preserves natural vocal pitch across 0.5x–3.0x playback speeds.
 * - Maintains the iOS background media session during inter-chunk buffering so
 *   long documents stream continuously with screen locked.
 */
export class ProgressiveAudioPlayer {
  private audioEl: HTMLAudioElement | null = null;
  private playbackToken = 0;
  private isInternalTransition = false;
  private lastPositionSyncAt = 0;

  private chunkAudioMap = new Map<number, StoredChunkAudio>();

  private status: PlayerStatus = 'idle';
  private activeChunkIndex = 0;
  private chunkOffsetSec = 0;
  private playbackRate = 1.0;
  private volume = 1.0;
  private totalChunks = 0;

  private bufferingStartedAt: number | null = null;
  private rafId: number | null = null;
  private callbacks: ProgressivePlayerCallbacks;

  constructor(callbacks: ProgressivePlayerCallbacks) {
    this.callbacks = callbacks;
  }

  private getAudio(): HTMLAudioElement {
    if (!this.audioEl) {
      this.audioEl = getPrimaryAudioElement();
      this.audioEl.addEventListener('timeupdate', this.handleTimeUpdate);
      this.audioEl.addEventListener('ended', this.handleEnded);
      this.audioEl.addEventListener('pause', this.handleExternalPause);
      this.audioEl.addEventListener('play', this.handleExternalPlay);
    }
    return this.audioEl;
  }

  private handleTimeUpdate = () => {
    if (this.status !== 'playing' || !this.audioEl) return;
    if (this.audioEl.dataset.vocalisState !== 'playing-real') return;
    const t = this.audioEl.currentTime;
    if (Number.isFinite(t)) {
      this.chunkOffsetSec = t;
    }
    this.emitSnapshot();
    const now = Date.now();
    if (now - this.lastPositionSyncAt > 900) {
      this.lastPositionSyncAt = now;
      updateMediaSessionPosition({
        duration: this.getChunkDuration(this.activeChunkIndex),
        position: this.getCurrentChunkElapsed(),
        playbackRate: this.playbackRate,
      });
    }
  };

  private handleEnded = () => {
    if (this.isInternalTransition) return;
    if (!this.audioEl || this.audioEl.dataset.vocalisState !== 'playing-real') return;
    if (this.status !== 'playing') return;

    const finishedChunk = this.activeChunkIndex;
    this.callbacks.onChunkEnded(finishedChunk);
    const nextIndex = finishedChunk + 1;

    if (nextIndex < this.totalChunks) {
      this.activeChunkIndex = nextIndex;
      this.chunkOffsetSec = 0;
      if (this.chunkAudioMap.has(nextIndex)) {
        this.startChunkPlayback(nextIndex, 0);
      } else {
        this.enterBufferingWithKeepAlive(nextIndex);
      }
    } else {
      this.chunkOffsetSec = this.getChunkDuration(finishedChunk);
      this.stopElementSilently();
      this.setStatus('completed');
    }
  };

  private handleExternalPause = () => {
    if (this.isInternalTransition) return;
    if (!this.audioEl || this.audioEl.dataset.vocalisState !== 'playing-real') return;
    if (this.status === 'playing' && !this.audioEl.ended) {
      // External pause from iOS Lock Screen, AirPods, or incoming call
      this.chunkOffsetSec = this.getCurrentChunkElapsed();
      this.audioEl.dataset.vocalisState = 'idle';
      this.setStatus('paused');
    }
  };

  private handleExternalPlay = () => {
    if (this.isInternalTransition) return;
    if (!this.audioEl || this.audioEl.dataset.vocalisState !== 'idle') return;
    if (this.status === 'paused' && this.chunkAudioMap.has(this.activeChunkIndex)) {
      this.audioEl.dataset.vocalisState = 'playing-real';
      this.setStatus('playing');
      this.startTicker();
    }
  };

  setTotalChunks(count: number) {
    this.totalChunks = count;
  }

  clearBuffers() {
    this.playbackToken++;
    this.stopElementSilently();
    releasePlaybackKeepAlive('progressive');
    for (const entry of this.chunkAudioMap.values()) {
      if (entry.blobUrl) {
        URL.revokeObjectURL(entry.blobUrl);
      }
    }
    this.chunkAudioMap.clear();
    this.activeChunkIndex = 0;
    this.chunkOffsetSec = 0;
    this.setStatus('idle');
  }

  /**
   * Registers a synthesized chunk into memory.
   * If the player is waiting on this exact chunk, playback starts immediately—
   * even in the background while the screen is locked.
   */
  registerChunkAudio(
    chunkIndex: number,
    pcm: Float32Array,
    sampleRate: number,
    mp3Bytes?: Uint8Array
  ) {
    const prev = this.chunkAudioMap.get(chunkIndex);
    if (prev?.blobUrl) {
      URL.revokeObjectURL(prev.blobUrl);
    }
    this.chunkAudioMap.set(chunkIndex, {
      pcm,
      sampleRate,
      mp3Bytes,
      durationSec: sampleRate > 0 ? pcm.length / sampleRate : 0,
    });

    if (this.status === 'buffering' && this.activeChunkIndex === chunkIndex) {
      const waitedMs = this.bufferingStartedAt ? performance.now() - this.bufferingStartedAt : 0;
      this.bufferingStartedAt = null;
      this.callbacks.onBufferingEnd(waitedMs);
      this.startChunkPlayback(chunkIndex, this.chunkOffsetSec);
    }
  }

  hasChunkAudio(chunkIndex: number): boolean {
    return this.chunkAudioMap.has(chunkIndex);
  }

  getChunkPcm(chunkIndex: number): { pcm: Float32Array; sampleRate: number } | undefined {
    const entry = this.chunkAudioMap.get(chunkIndex);
    return entry ? { pcm: entry.pcm, sampleRate: entry.sampleRate } : undefined;
  }

  getChunkAudio(
    chunkIndex: number
  ): { pcm: Float32Array; sampleRate: number; mp3Bytes?: Uint8Array } | undefined {
    const entry = this.chunkAudioMap.get(chunkIndex);
    return entry
      ? { pcm: entry.pcm, sampleRate: entry.sampleRate, mp3Bytes: entry.mp3Bytes }
      : undefined;
  }

  getAllReadyPcmInOrder(): Array<{ chunkIndex: number; pcm: Float32Array; sampleRate: number }> {
    return Array.from(this.chunkAudioMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([chunkIndex, data]) => ({
        chunkIndex,
        pcm: data.pcm,
        sampleRate: data.sampleRate,
      }));
  }

  /**
   * Shifts cached buffer keys >= `fromIndex` by `delta` (used when an ungenerated
   * chunk is split on "Play from here" so all existing audio stays aligned).
   */
  shiftChunkIndices(fromIndex: number, delta: number) {
    if (delta === 0) return;
    const nextMap = new Map<number, StoredChunkAudio>();
    for (const [idx, val] of this.chunkAudioMap.entries()) {
      nextMap.set(idx >= fromIndex ? idx + delta : idx, val);
    }
    this.chunkAudioMap = nextMap;

    if (this.activeChunkIndex >= fromIndex) {
      this.activeChunkIndex = Math.max(0, this.activeChunkIndex + delta);
    }
  }

  playFromChunk(chunkIndex: number, offsetSec = 0) {
    unlockAudioEngine({ keepAliveOwner: 'progressive' });
    this.playbackToken++;
    this.activeChunkIndex = Math.max(0, chunkIndex);
    this.chunkOffsetSec = Math.max(0, offsetSec);

    if (this.chunkAudioMap.has(this.activeChunkIndex)) {
      this.bufferingStartedAt = null;
      this.startChunkPlayback(this.activeChunkIndex, this.chunkOffsetSec);
    } else {
      this.enterBufferingWithKeepAlive(this.activeChunkIndex);
    }
  }

  private enterBufferingWithKeepAlive(waitingChunkIndex: number) {
    this.bufferingStartedAt = performance.now();
    this.setStatus('buffering');
    this.callbacks.onBufferingStart(waitingChunkIndex);

    // Keep the persistent <audio> element playing silent audio while waiting for
    // the next chunk so iOS never terminates the background audio session.
    const audio = this.getAudio();
    const silentUrl = getSilentWavUrl();
    this.isInternalTransition = true;
    try {
      audio.loop = true;
      audio.dataset.vocalisState = 'buffering-keepalive';
      if (audio.src !== silentUrl) {
        audio.src = silentUrl;
      }
      void audio.play().catch(() => {});
    } finally {
      this.isInternalTransition = false;
    }
  }

  private startChunkPlayback(chunkIndex: number, offsetSec: number) {
    const entry = this.chunkAudioMap.get(chunkIndex);
    if (!entry) {
      this.enterBufferingWithKeepAlive(chunkIndex);
      return;
    }

    setPreferredAudioSessionPlayback();
    const audio = this.getAudio();
    const chunkUrl = buildAudioBlobUrl(entry);
    const maxDur = entry.durationSec;
    const safeOffset = Math.max(0, Math.min(Math.max(0, maxDur - 0.05), offsetSec));
    const token = ++this.playbackToken;

    this.activeChunkIndex = chunkIndex;
    this.chunkOffsetSec = safeOffset;
    this.isInternalTransition = true;

    try {
      audio.loop = false;
      audio.muted = false;
      audio.dataset.vocalisState = 'playing-real';
      configurePreservesPitch(audio);
      try {
        audio.volume = this.volume;
      } catch {
        // Read-only on iOS
      }

      const applySeekAndRate = () => {
        if (token !== this.playbackToken) return;
        configurePreservesPitch(audio);
        audio.playbackRate = this.playbackRate;
        if (safeOffset > 0.02 && Number.isFinite(audio.duration) && audio.duration > 0) {
          const clampedSeek = Math.min(Math.max(0, audio.duration - 0.05), safeOffset);
          try {
            audio.currentTime = clampedSeek;
          } catch {
            // Ignore seek failure
          }
        }
      };

      const isSameSrc = audio.src === chunkUrl;
      if (!isSameSrc) {
        audio.src = chunkUrl;
      }

      if (audio.readyState >= 1) {
        applySeekAndRate();
      } else {
        const onMeta = () => {
          audio.removeEventListener('loadedmetadata', onMeta);
          applySeekAndRate();
        };
        audio.addEventListener('loadedmetadata', onMeta);
      }

      const startPlayWithRetry = (allowCanPlayRetry: boolean) => {
        if (token !== this.playbackToken) return;
        audio.playbackRate = this.playbackRate;
        const playPromise = audio.play();
        if (playPromise && typeof playPromise.then === 'function') {
          playPromise
            .then(() => {
              if (token !== this.playbackToken) return;
              audio.playbackRate = this.playbackRate;
              updateMediaSessionPosition({
                duration: this.getChunkDuration(chunkIndex),
                position: this.getCurrentChunkElapsed(),
                playbackRate: this.playbackRate,
              });
            })
            .catch(() => {
              if (token !== this.playbackToken) return;
              // On iOS Safari during background chunk handoff, swapping src + immediate play()
              // can reject once before the new blob metadata is buffered — retry once on canplay.
              if (allowCanPlayRetry && audio.readyState < 2) {
                const onCanPlay = () => {
                  audio.removeEventListener('canplay', onCanPlay);
                  startPlayWithRetry(false);
                };
                audio.addEventListener('canplay', onCanPlay, { once: true });
                return;
              }
              if (this.status === 'playing') {
                audio.dataset.vocalisState = 'idle';
                this.setStatus('paused');
              }
            });
        }
      };

      startPlayWithRetry(true);
    } finally {
      this.isInternalTransition = false;
    }

    this.setStatus('playing');
    this.startTicker();
  }

  pause() {
    this.playbackToken++;
    if (this.status !== 'playing' && this.status !== 'buffering') {
      releasePlaybackKeepAlive('progressive');
      return;
    }
    if (this.status === 'playing') {
      this.chunkOffsetSec = this.getCurrentChunkElapsed();
    }
    this.stopElementSilently();
    releasePlaybackKeepAlive('progressive');
    this.setStatus('paused');
  }

  resume() {
    unlockAudioEngine({ keepAliveOwner: 'progressive' });
    if (this.status === 'paused') {
      this.playFromChunk(this.activeChunkIndex, this.chunkOffsetSec);
    } else if (this.status === 'idle' || this.status === 'completed') {
      this.playFromChunk(this.status === 'completed' ? 0 : this.activeChunkIndex, 0);
    }
  }

  stop() {
    this.playbackToken++;
    this.stopElementSilently();
    releasePlaybackKeepAlive('progressive');
    this.bufferingStartedAt = null;
    this.chunkOffsetSec = 0;
    this.setStatus('idle');
  }

  setPlaybackRate(rate: number) {
    const clamped = Math.max(0.5, Math.min(3.0, rate));
    this.playbackRate = clamped;
    if (this.audioEl) {
      configurePreservesPitch(this.audioEl);
      this.audioEl.playbackRate = clamped;
    }
    this.emitSnapshot();
  }

  setVolume(vol: number) {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.audioEl) {
      try {
        this.audioEl.volume = this.volume;
      } catch {
        // Read-only on iOS
      }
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
    const maxDur = this.getChunkDuration(this.activeChunkIndex);
    if (
      this.status === 'playing' &&
      this.audioEl &&
      this.audioEl.dataset.vocalisState === 'playing-real' &&
      Number.isFinite(this.audioEl.currentTime)
    ) {
      return Math.max(0, Math.min(maxDur || this.audioEl.duration || 0, this.audioEl.currentTime));
    }
    return this.chunkOffsetSec;
  }

  private getChunkDuration(chunkIndex: number): number {
    if (
      chunkIndex === this.activeChunkIndex &&
      this.audioEl &&
      this.audioEl.dataset.vocalisState === 'playing-real' &&
      Number.isFinite(this.audioEl.duration) &&
      this.audioEl.duration > 0
    ) {
      return this.audioEl.duration;
    }
    const entry = this.chunkAudioMap.get(chunkIndex);
    return entry ? entry.durationSec : 0;
  }

  private stopElementSilently() {
    this.stopTicker();
    if (!this.audioEl) return;
    this.isInternalTransition = true;
    try {
      this.audioEl.loop = false;
      this.audioEl.dataset.vocalisState = 'idle';
      this.audioEl.pause();
    } finally {
      this.isInternalTransition = false;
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
    this.callbacks.onStateChange({
      status: this.status,
      activeChunkIndex: this.activeChunkIndex,
      chunkOffsetSec: this.getCurrentChunkElapsed(),
      chunkDurationSec: this.getChunkDuration(this.activeChunkIndex),
      playbackRate: this.playbackRate,
      volume: this.volume,
    });
  }

  private startTicker() {
    this.stopTicker();
    const tick = () => {
      if (this.status !== 'playing') return;
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        this.emitSnapshot();
      }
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
 * Lightweight native HTML5 <audio> player for voice previews, "Read selection" clips,
 * and Voice Comparison Laboratory A/B/C audition mode.
 * Shares a single persistent gesture-primed <audio playsinline> element so voice
 * previews and auditions play reliably on iPhone 15 Pro even in Silent Mode.
 */
export class ClipAudioPlayer {
  private audioEl: HTMLAudioElement | null = null;
  private activeBlobUrl: string | null = null;
  private playToken = 0;
  private durationSec = 0;
  private offsetSec = 0;
  private isPlaying = false;
  private volume = 1;
  private rate = 1;
  private onProgressCb?: (elapsed: number, duration: number, playing: boolean) => void;
  private rafId: number | null = null;

  private getAudio(): HTMLAudioElement {
    if (!this.audioEl) {
      this.audioEl = getClipAudioElement();
      this.audioEl.addEventListener('ended', this.handleEnded);
    }
    return this.audioEl;
  }

  private handleEnded = () => {
    if (!this.isPlaying || !this.audioEl) return;
    if (this.audioEl.dataset.vocalisState !== 'playing-real') return;
    const dur = this.getDuration();
    this.isPlaying = false;
    this.offsetSec = 0;
    this.audioEl.dataset.vocalisState = 'idle';
    this.stopTick();
    this.onProgressCb?.(dur, dur, false);
  };

  play(
    pcm: Float32Array,
    sampleRate: number,
    options?: {
      startRatio?: number;
      startOffsetSec?: number;
      volume?: number;
      rate?: number;
      mp3Bytes?: Uint8Array;
      onProgress?: (elapsed: number, duration: number, playing: boolean) => void;
    }
  ) {
    this.stop();
    setPreferredAudioSessionPlayback();

    const audio = this.getAudio();
    this.durationSec = sampleRate > 0 ? pcm.length / sampleRate : 0;

    let blob: Blob;
    if (options?.mp3Bytes && options.mp3Bytes.byteLength > 0) {
      const copy = new Uint8Array(options.mp3Bytes.byteLength);
      copy.set(options.mp3Bytes);
      blob = new Blob([copy], { type: 'audio/mpeg' });
    } else {
      const wavBytes = encodeWavBytes(pcm, sampleRate);
      const copy = new Uint8Array(wavBytes.byteLength);
      copy.set(wavBytes);
      blob = new Blob([copy], { type: 'audio/wav' });
    }
    const url = URL.createObjectURL(blob);
    this.activeBlobUrl = url;

    this.volume = options?.volume ?? 1;
    this.rate = options?.rate ?? 1;
    try {
      audio.volume = this.volume;
    } catch {
      // Read-only on iOS
    }

    const startOffset =
      options?.startOffsetSec !== undefined
        ? options.startOffsetSec
        : options?.startRatio !== undefined
          ? this.durationSec * Math.max(0, Math.min(0.98, options.startRatio))
          : 0;

    this.offsetSec = Math.max(0, Math.min(Math.max(0, this.durationSec - 0.05), startOffset));
    this.onProgressCb = options?.onProgress;
    const token = ++this.playToken;

    audio.loop = false;
    audio.muted = false;
    audio.dataset.vocalisState = 'playing-real';
    configurePreservesPitch(audio);
    audio.src = url;
    audio.load();

    const applySeekAndRate = () => {
      if (token !== this.playToken) return;
      configurePreservesPitch(audio);
      audio.playbackRate = this.rate;
      if (this.offsetSec > 0.02 && Number.isFinite(audio.duration) && audio.duration > 0) {
        try {
          audio.currentTime = Math.min(Math.max(0, audio.duration - 0.05), this.offsetSec);
        } catch {
          // ignore
        }
      }
    };

    if (audio.readyState >= 1) {
      applySeekAndRate();
    } else {
      const onMeta = () => {
        audio.removeEventListener('loadedmetadata', onMeta);
        applySeekAndRate();
      };
      audio.addEventListener('loadedmetadata', onMeta);
    }

    audio.playbackRate = this.rate;
    this.isPlaying = true;
    this.startTick();

    const playPromise = audio.play();
    if (playPromise && typeof playPromise.then === 'function') {
      playPromise.catch(() => {
        if (token === this.playToken) {
          this.isPlaying = false;
          audio.dataset.vocalisState = 'idle';
          this.stopTick();
          this.onProgressCb?.(0, this.durationSec, false);
        }
      });
    }
  }

  setVolume(vol: number) {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.audioEl) {
      try {
        this.audioEl.volume = this.volume;
      } catch {
        // Read-only on iOS
      }
    }
  }

  private getDuration(): number {
    if (
      this.audioEl &&
      this.audioEl.dataset.vocalisState === 'playing-real' &&
      Number.isFinite(this.audioEl.duration) &&
      this.audioEl.duration > 0
    ) {
      return this.audioEl.duration;
    }
    return this.durationSec;
  }

  getProgress(): { elapsed: number; duration: number; ratio: number; playing: boolean } {
    const duration = this.getDuration();
    if (!this.isPlaying || !this.audioEl) {
      return {
        elapsed: this.offsetSec,
        duration,
        ratio: duration > 0 ? this.offsetSec / duration : 0,
        playing: false,
      };
    }
    const elapsed = Number.isFinite(this.audioEl.currentTime)
      ? Math.min(duration || this.audioEl.currentTime, this.audioEl.currentTime)
      : this.offsetSec;
    return { elapsed, duration, ratio: duration > 0 ? elapsed / duration : 0, playing: true };
  }

  stop() {
    this.playToken++;
    this.stopTick();
    if (this.audioEl) {
      this.audioEl.loop = false;
      this.audioEl.dataset.vocalisState = 'idle';
      this.audioEl.pause();
    }
    if (this.activeBlobUrl) {
      URL.revokeObjectURL(this.activeBlobUrl);
      this.activeBlobUrl = null;
    }
    this.isPlaying = false;
    releasePlaybackKeepAlive('clip');
  }

  private startTick() {
    this.stopTick();
    const loop = () => {
      if (!this.isPlaying) return;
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
