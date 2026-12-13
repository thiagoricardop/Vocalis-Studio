import { encodeWavBytes } from '../core/audioEncoder';

interface NavigatorAudioSession {
  type: 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
}

interface NavigatorWithAudioSession extends Navigator {
  audioSession?: NavigatorAudioSession;
}

type PitchPreservingAudioElement = HTMLAudioElement & {
  playsInline?: boolean;
  preservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  mozPreservesPitch?: boolean;
};

/**
 * Pure helper to detect iOS / iPadOS devices (including iPadOS desktop-class Safari
 * which reports "Macintosh" with touch points > 1).
 */
export function isAppleTouchDevice(
  userAgent?: string,
  platform?: string,
  maxTouchPoints?: number
): boolean {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const plat = platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '');
  const touches =
    maxTouchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints ?? 0 : 0);

  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  if (plat === 'MacIntel' && touches > 1) return true;
  if (/Macintosh/i.test(ua) && touches > 1) return true;
  return false;
}

/**
 * iOS WebKit introduces a non-standard "interrupted" AudioContextState in addition
 * to "suspended" (e.g. after locking the screen, Siri, or switching apps).
 */
export function shouldResumeAudioContextState(state: string): boolean {
  return state === 'suspended' || state === 'interrupted';
}

/**
 * Generates a valid, spec-compliant 16-bit mono RIFF/WAVE silent buffer.
 * Used to synchronously prime HTML5 <audio> elements during a user tap and to
 * keep the iOS background playback session alive across multi-chunk buffering.
 */
export function buildSilentWavBytes(durationSec = 0.5, sampleRate = 8000): Uint8Array {
  const sampleCount = Math.max(80, Math.round(durationSec * sampleRate));
  return encodeWavBytes(new Float32Array(sampleCount), sampleRate);
}

/**
 * Generates a 2-second inaudible (~ -89 dBFS, 1-LSB) RIFF/WAVE keep-alive buffer.
 * iOS 17/18 CoreAudio/WebKit can suspend background audio sessions if fed pure
 * digital zero for several seconds during inter-chunk buffering; 1-LSB dither is
 * completely silent to human ears while keeping the hardware audio session active.
 */
export function buildKeepAliveWavBytes(durationSec = 2.0, sampleRate = 8000): Uint8Array {
  const sampleCount = Math.max(160, Math.round(durationSec * sampleRate));
  const pcm = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    pcm[i] = i % 2 === 0 ? 0.000035 : -0.000035;
  }
  return encodeWavBytes(pcm, sampleRate);
}

let sharedCtx: AudioContext | null = null;
let silentWavUrl: string | null = null;
let primaryAudioEl: PitchPreservingAudioElement | null = null;
let clipAudioEl: PitchPreservingAudioElement | null = null;
let primaryUnlocked = false;
let clipUnlocked = false;
let globalListenersInstalled = false;

function getAudioContextConstructor(): typeof AudioContext {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('Web Audio API is not supported in this browser.');
  }
  return AudioCtx;
}

/**
 * Tells iOS 17+ Safari / WebKit to route audio through the "playback" audio session
 * instead of "ambient", so speech plays cleanly even when the iPhone is in Silent Mode.
 */
export function setPreferredAudioSessionPlayback(): void {
  if (typeof navigator === 'undefined') return;
  const nav = navigator as NavigatorWithAudioSession;
  if (nav.audioSession && nav.audioSession.type !== 'playback') {
    try {
      nav.audioSession.type = 'playback';
    } catch {
      // Ignore if browser rejects audioSession mutation
    }
  }
}

/**
 * Returns the single shared AudioContext used for audio decoding when OfflineAudioContext
 * is unavailable.
 */
export function getSharedAudioContext(): AudioContext {
  setPreferredAudioSessionPlayback();
  if (!sharedCtx || sharedCtx.state === 'closed') {
    const AudioCtx = getAudioContextConstructor();
    sharedCtx = new AudioCtx();
  }
  return sharedCtx;
}

export function getSilentWavUrl(): string {
  if (!silentWavUrl) {
    const wavBytes = buildKeepAliveWavBytes(2.0, 8000);
    const wavBuffer = new ArrayBuffer(wavBytes.byteLength);
    new Uint8Array(wavBuffer).set(wavBytes);
    const blob = new Blob([wavBuffer], { type: 'audio/wav' });
    silentWavUrl = URL.createObjectURL(blob);
  }
  return silentWavUrl;
}

export function configurePreservesPitch(audio: HTMLAudioElement): void {
  const el = audio as PitchPreservingAudioElement;
  try {
    el.preservesPitch = true;
    el.webkitPreservesPitch = true;
    el.mozPreservesPitch = true;
  } catch {
    // Ignore read-only implementations
  }
}

function attachPersistentAudioToDom(audio: HTMLAudioElement): void {
  if (typeof document === 'undefined' || !document.body) return;
  if (!audio.isConnected) {
    audio.setAttribute('aria-hidden', 'true');
    audio.tabIndex = -1;
    audio.style.position = 'fixed';
    audio.style.width = '0px';
    audio.style.height = '0px';
    audio.style.opacity = '0';
    audio.style.pointerEvents = 'none';
    document.body.appendChild(audio);
  }
}

function createPersistentAudioElement(role: 'primary' | 'clip'): PitchPreservingAudioElement {
  const audio = document.createElement('audio') as PitchPreservingAudioElement;
  audio.preload = 'auto';
  audio.muted = false;
  audio.loop = false;
  audio.setAttribute('playsinline', 'true');
  audio.setAttribute('webkit-playsinline', 'true');
  audio.setAttribute('x-webkit-airplay', 'allow');
  audio.dataset.vocalisRole = role;
  audio.dataset.vocalisState = 'idle';
  audio.playsInline = true;
  configurePreservesPitch(audio);
  attachPersistentAudioToDom(audio);
  return audio;
}

/**
 * Single persistent <audio playsinline> element for document playback.
 * Reusing one element lets iOS Safari and Android Chrome continue playing
 * seamlessly across chunks when the screen is locked or the browser is backgrounded.
 */
export function getPrimaryAudioElement(): HTMLAudioElement {
  if (!primaryAudioEl) {
    primaryAudioEl = createPersistentAudioElement('primary');
  }
  return primaryAudioEl;
}

/**
 * Single persistent <audio playsinline> element for voice previews,
 * "Read selection", and Voice Comparison Lab auditions.
 */
export function getClipAudioElement(): HTMLAudioElement {
  if (!clipAudioEl) {
    clipAudioEl = createPersistentAudioElement('clip');
  }
  return clipAudioEl;
}

/**
 * Synchronously primes an <audio> element during a user tap/click handler BEFORE
 * any `await` (network fetch / IndexedDB). Once primed inside the user gesture,
 * iOS Safari permits swapping `.src` to the synthesized speech Blob after async
 * generation AND allows background/lock-screen playback.
 */
function primeElementSynchronously(
  el: PitchPreservingAudioElement,
  keepSilentLoopPlaying: boolean
): void {
  const state = el.dataset.vocalisState;
  if (state === 'playing-real') {
    return;
  }

  const silentUrl = getSilentWavUrl();
  el.loop = true;
  el.muted = false;
  if (el.src !== silentUrl) {
    el.src = silentUrl;
  }
  el.dataset.vocalisState = keepSilentLoopPlaying ? 'primed' : 'unlocking';

  const markUnlocked = () => {
    if (el === primaryAudioEl) primaryUnlocked = true;
    if (el === clipAudioEl) clipUnlocked = true;
  };

  const playPromise = el.play();
  if (playPromise && typeof playPromise.then === 'function') {
    playPromise
      .then(() => {
        markUnlocked();
        // If this was only a background pre-unlock tap (not an active play request),
        // pause immediately so we don't occupy the Lock Screen media slot while idle.
        if (el.dataset.vocalisState === 'unlocking') {
          el.pause();
          el.loop = false;
          el.dataset.vocalisState = 'idle';
          try {
            el.currentTime = 0;
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {
        if (el.dataset.vocalisState === 'unlocking') {
          el.dataset.vocalisState = 'idle';
        }
      });
  } else {
    markUnlocked();
    if (!keepSilentLoopPlaying && el.dataset.vocalisState === 'unlocking') {
      el.pause();
      el.loop = false;
      el.dataset.vocalisState = 'idle';
    }
  }
}

/**
 * MUST be called synchronously inside a user tap/click handler before any `await`.
 */
export function unlockAudioEngine(options?: {
  keepAliveOwner?: 'progressive' | 'clip';
}): void {
  if (typeof window === 'undefined') return;

  setPreferredAudioSessionPlayback();

  // Warm shared AudioContext for decoding without blocking playback
  try {
    const ctx = getSharedAudioContext();
    if (shouldResumeAudioContextState(ctx.state)) {
      void ctx.resume().catch(() => {});
    }
  } catch {
    // Web Audio not required for HTMLAudio playback
  }

  if (options?.keepAliveOwner === 'progressive') {
    primeElementSynchronously(getPrimaryAudioElement() as PitchPreservingAudioElement, true);
  } else if (options?.keepAliveOwner === 'clip') {
    primeElementSynchronously(getClipAudioElement() as PitchPreservingAudioElement, true);
  } else {
    if (!primaryUnlocked) {
      primeElementSynchronously(getPrimaryAudioElement() as PitchPreservingAudioElement, false);
    }
    if (!clipUnlocked) {
      primeElementSynchronously(getClipAudioElement() as PitchPreservingAudioElement, false);
    }
  }
}

/**
 * Pauses an audio element cleanly if it was only holding a pre-playback silent prime.
 */
export function releasePlaybackKeepAlive(owner: 'progressive' | 'clip'): void {
  const el = owner === 'progressive' ? primaryAudioEl : clipAudioEl;
  if (!el) return;
  if (el.dataset.vocalisState === 'primed' || el.dataset.vocalisState === 'buffering-keepalive') {
    el.pause();
    el.loop = false;
    el.dataset.vocalisState = 'idle';
  }
}

/**
 * Decodes MP3 / WAV ArrayBuffer into an AudioBuffer.
 * Prefers OfflineAudioContext because it does not depend on hardware audio output
 * and continues decoding cleanly on iOS even when the screen is locked in the background.
 */
export async function decodeAudioDataSafe(arrayBuffer: ArrayBuffer): Promise<AudioBuffer> {
  const decodeWithContext = (ctx: BaseAudioContext, bytes: ArrayBuffer): Promise<AudioBuffer> => {
    return new Promise<AudioBuffer>((resolve, reject) => {
      let settled = false;
      const onSuccess = (decoded: AudioBuffer) => {
        if (settled) return;
        settled = true;
        resolve(decoded);
      };
      const onError = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error('Failed to decode audio data.'));
      };
      try {
        const maybePromise = ctx.decodeAudioData(bytes, onSuccess, onError);
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(onSuccess, onError);
        }
      } catch (err) {
        onError(err);
      }
    });
  };

  const OfflineCtx =
    typeof window !== 'undefined'
      ? window.OfflineAudioContext ||
        (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
          .webkitOfflineAudioContext
      : undefined;

  if (OfflineCtx) {
    try {
      const offline = new OfflineCtx(1, 1, 24000);
      return await decodeWithContext(offline, arrayBuffer.slice(0));
    } catch {
      // Fallback to shared live AudioContext
    }
  }

  const ctx = getSharedAudioContext();
  return decodeWithContext(ctx, arrayBuffer.slice(0));
}

/**
 * Updates iOS Lock Screen / Dynamic Island / Control Center / Android Media Notification metadata.
 */
export function updateMediaSessionState(info: {
  title: string;
  artist?: string;
  playing: boolean;
}): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  try {
    if (typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: info.title || 'Vocalis Studio',
        artist: info.artist || 'Microsoft Edge Read Aloud',
        album: 'Vocalis Studio',
        artwork: [
          { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      });
    }
    navigator.mediaSession.playbackState = info.playing ? 'playing' : 'paused';
  } catch {
    // Ignore unsupported MediaSession implementations
  }
}

export function updateMediaSessionPosition(params: {
  duration: number;
  position: number;
  playbackRate: number;
}): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  if (typeof navigator.mediaSession.setPositionState !== 'function') return;
  if (!Number.isFinite(params.duration) || params.duration <= 0) return;
  const safePos = Math.max(0, Math.min(params.duration, params.position));
  const safeRate = Math.max(0.5, Math.min(3.0, params.playbackRate || 1));
  try {
    navigator.mediaSession.setPositionState({
      duration: params.duration,
      position: safePos,
      playbackRate: safeRate,
    });
  } catch {
    // Ignore if browser rejects transient position state
  }
}

export function registerMediaSessionHandlers(handlers: {
  onPlay?: () => void;
  onPause?: () => void;
  onStop?: () => void;
  onSeekBackward?: () => void;
  onSeekForward?: () => void;
  onPreviousTrack?: () => void;
  onNextTrack?: () => void;
}): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const bind = (action: MediaSessionAction, fn?: () => void) => {
    try {
      navigator.mediaSession.setActionHandler(action, fn ?? null);
    } catch {
      // Action unsupported on this browser
    }
  };
  bind('play', handlers.onPlay);
  bind('pause', handlers.onPause);
  bind('stop', handlers.onStop);
  bind('seekbackward', handlers.onSeekBackward);
  bind('seekforward', handlers.onSeekForward);
  bind('previoustrack', handlers.onPreviousTrack);
  bind('nexttrack', handlers.onNextTrack);
}

/**
 * Installs lightweight global first-gesture listeners so any early tap on iPhone/iPad
 * pre-unlocks our persistent audio elements before the user even taps Play or Preview.
 */
export function installGlobalAudioUnlockListeners(): void {
  if (typeof window === 'undefined' || globalListenersInstalled) return;
  globalListenersInstalled = true;

  const handleGesture = () => {
    if (!primaryUnlocked || !clipUnlocked) {
      unlockAudioEngine();
    }
  };

  window.addEventListener('touchstart', handleGesture, { capture: true, passive: true });
  window.addEventListener('touchend', handleGesture, { capture: true, passive: true });
  window.addEventListener('pointerdown', handleGesture, { capture: true, passive: true });
  window.addEventListener('click', handleGesture, { capture: true, passive: true });
}
