import { encodeWavBytes } from '../core/audioEncoder';

interface NavigatorAudioSession {
  type: 'auto' | 'playback' | 'transient' | 'transient-solo' | 'ambient' | 'play-and-record';
}

interface NavigatorWithAudioSession extends Navigator {
  audioSession?: NavigatorAudioSession;
}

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
 * Used on iOS to switch CoreAudio's AVAudioSession from "ambient" (muted by the
 * iPhone Silent Mode / Action Button) into "playback" (audible at full media volume).
 */
export function buildSilentWavBytes(durationSec = 0.5, sampleRate = 8000): Uint8Array {
  const sampleCount = Math.max(80, Math.round(durationSec * sampleRate));
  return encodeWavBytes(new Float32Array(sampleCount), sampleRate);
}

let sharedCtx: AudioContext | null = null;
let silentWavUrl: string | null = null;
let keepAliveAudioEl: HTMLAudioElement | null = null;
let htmlAudioUnlocked = false;
let webAudioUnlocked = false;
let globalListenersInstalled = false;
const activeKeepAliveOwners = new Set<string>();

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
 * Tells iOS 17+ Safari / WebKit to route Web Audio through the "playback" audio session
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
 * Returns the single shared AudioContext used across playback and MP3 decoding.
 * Sharing one context prevents iOS Safari from interrupting active playback when
 * decoding new chunks or hitting WebKit's concurrent AudioContext limit.
 */
export function getSharedAudioContext(): AudioContext {
  setPreferredAudioSessionPlayback();
  if (!sharedCtx || sharedCtx.state === 'closed') {
    const AudioCtx = getAudioContextConstructor();
    sharedCtx = new AudioCtx();
    sharedCtx.addEventListener('statechange', () => {
      if (sharedCtx?.state === 'running') {
        webAudioUnlocked = true;
      }
    });
  }
  return sharedCtx;
}

function getOrCreateKeepAliveAudio(): HTMLAudioElement | null {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return null;
  if (!keepAliveAudioEl) {
    const wavBytes = buildSilentWavBytes(0.5, 8000);
    const wavBuffer = new ArrayBuffer(wavBytes.byteLength);
    new Uint8Array(wavBuffer).set(wavBytes);
    const blob = new Blob([wavBuffer], { type: 'audio/wav' });
    silentWavUrl = URL.createObjectURL(blob);

    const audio = document.createElement('audio');
    audio.src = silentWavUrl;
    audio.loop = true;
    audio.muted = false;
    audio.volume = 1;
    audio.preload = 'auto';
    audio.setAttribute('playsinline', 'true');
    audio.setAttribute('webkit-playsinline', 'true');
    (audio as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
    keepAliveAudioEl = audio;
  }
  return keepAliveAudioEl;
}

function playSilentWebAudioPulse(ctx: AudioContext): void {
  try {
    const silentBuffer = ctx.createBuffer(1, 1, Math.min(48000, Math.max(8000, ctx.sampleRate || 22050)));
    const source = ctx.createBufferSource();
    source.buffer = silentBuffer;
    source.connect(ctx.destination);
    source.start(0);
    source.onended = () => {
      try {
        source.disconnect();
      } catch {
        // Ignore cleanup errors
      }
    };
  } catch {
    // Ignore if context is not ready yet
  }
}

/**
 * MUST be invoked synchronously inside a user tap/click handler (before any `await`).
 * Unlocks WebKit's Web Audio graph and switches iOS CoreAudio into "playback" mode
 * so speech is audible even when the iPhone 15 Pro Silent Action Button is enabled.
 */
export function unlockAudioEngine(options?: { keepAliveOwner?: string }): AudioContext | null {
  if (typeof window === 'undefined') return null;

  setPreferredAudioSessionPlayback();

  let ctx: AudioContext | null = null;
  try {
    ctx = getSharedAudioContext();
    if (shouldResumeAudioContextState(ctx.state)) {
      void ctx.resume().catch(() => {
        // Will retry on next user gesture
      });
    }
    if (!webAudioUnlocked || ctx.state !== 'running') {
      playSilentWebAudioPulse(ctx);
      if (ctx.state === 'running') {
        webAudioUnlocked = true;
      }
    }
  } catch {
    return null;
  }

  if (options?.keepAliveOwner) {
    activeKeepAliveOwners.add(options.keepAliveOwner);
  }

  // On iPhone / iPad, play our silent looping <audio playsinline> element synchronously
  // during the user gesture so AVAudioSession switches to .playback (even in WKWebView /
  // iOS Chrome or when Silent Mode is on).
  if (isAppleTouchDevice()) {
    const audioEl = getOrCreateKeepAliveAudio();
    if (audioEl) {
      const shouldKeepRunning = activeKeepAliveOwners.size > 0;
      if (shouldKeepRunning || !htmlAudioUnlocked) {
        const playPromise = audioEl.play();
        if (playPromise && typeof playPromise.then === 'function') {
          playPromise
            .then(() => {
              htmlAudioUnlocked = true;
              if (activeKeepAliveOwners.size === 0) {
                audioEl.pause();
                audioEl.currentTime = 0;
              }
            })
            .catch(() => {
              // Autoplay blocked outside user gesture — will succeed on next tap
            });
        } else {
          htmlAudioUnlocked = true;
          if (!shouldKeepRunning) {
            audioEl.pause();
          }
        }
      }
    }
  }

  return ctx;
}

/**
 * Keeps iOS in media playback audio session while an audio engine is actively playing or buffering.
 */
export function acquirePlaybackKeepAlive(owner: string): void {
  activeKeepAliveOwners.add(owner);
  setPreferredAudioSessionPlayback();
  if (!isAppleTouchDevice()) return;
  const audioEl = getOrCreateKeepAliveAudio();
  if (audioEl && audioEl.paused) {
    void audioEl.play().catch(() => {
      // May require user gesture if triggered asynchronously after lock screen
    });
  }
}

/**
 * Releases a playback keep-alive owner; pauses the iOS silent channel when nothing is playing.
 */
export function releasePlaybackKeepAlive(owner: string): void {
  activeKeepAliveOwners.delete(owner);
  if (activeKeepAliveOwners.size > 0) return;
  if (keepAliveAudioEl && !keepAliveAudioEl.paused) {
    keepAliveAudioEl.pause();
    try {
      keepAliveAudioEl.currentTime = 0;
    } catch {
      // Ignore seek errors on unbuffered element
    }
  }
}

/**
 * Ensures the shared AudioContext is resumed before reading `ctx.currentTime`
 * or calling `source.start()`, with a short timeout so UI never hangs indefinitely
 * if the browser requires a fresh tap.
 */
export async function ensureSharedContextRunning(timeoutMs = 350): Promise<AudioContext> {
  const ctx = getSharedAudioContext();
  if (shouldResumeAudioContextState(ctx.state)) {
    try {
      await Promise.race([
        ctx.resume(),
        new Promise<void>((resolve) => {
          setTimeout(resolve, timeoutMs);
        }),
      ]);
    } catch {
      // Proceed and let caller inspect ctx.state
    }
  }
  return ctx;
}

/**
 * Decodes MP3 / WAV ArrayBuffer using the single shared AudioContext without creating
 * or closing throwaway contexts (which disrupts iOS Safari's active audio session).
 */
export async function decodeAudioDataSafe(arrayBuffer: ArrayBuffer): Promise<AudioBuffer> {
  const ctx = getSharedAudioContext();
  const copy = arrayBuffer.slice(0);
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
      const maybePromise = ctx.decodeAudioData(copy, onSuccess, onError);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(onSuccess, onError);
      }
    } catch (err) {
      onError(err);
    }
  });
}

/**
 * Updates iOS Lock Screen / Dynamic Island / Control Center metadata when supported.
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
      });
    }
    navigator.mediaSession.playbackState = info.playing ? 'playing' : 'paused';
  } catch {
    // Ignore unsupported MediaSession implementations
  }
}

/**
 * Installs lightweight global first-gesture listeners so any early tap on iPhone/iPad
 * pre-unlocks Web Audio before the user even hits Play or Preview.
 */
export function installGlobalAudioUnlockListeners(): void {
  if (typeof window === 'undefined' || globalListenersInstalled) return;
  globalListenersInstalled = true;

  const handleGesture = () => {
    const needsUnlock =
      !sharedCtx ||
      shouldResumeAudioContextState(sharedCtx.state) ||
      !webAudioUnlocked ||
      (isAppleTouchDevice() && !htmlAudioUnlocked);

    if (needsUnlock) {
      unlockAudioEngine();
    } else if (isAppleTouchDevice() && activeKeepAliveOwners.size > 0 && keepAliveAudioEl?.paused) {
      void keepAliveAudioEl.play().catch(() => {});
    }
  };

  window.addEventListener('touchstart', handleGesture, { capture: true, passive: true });
  window.addEventListener('touchend', handleGesture, { capture: true, passive: true });
  window.addEventListener('pointerdown', handleGesture, { capture: true, passive: true });
  window.addEventListener('click', handleGesture, { capture: true, passive: true });
  window.addEventListener('keydown', handleGesture, { capture: true, passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && sharedCtx) {
      if (activeKeepAliveOwners.size > 0 && shouldResumeAudioContextState(sharedCtx.state)) {
        setPreferredAudioSessionPlayback();
        void sharedCtx.resume().catch(() => {});
      }
    }
  });
}
