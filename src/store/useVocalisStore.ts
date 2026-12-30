import { create } from 'zustand';
import { computeWaveformPeaks } from '../core/audioEncoder';
import { calculateRealtimeFactor, computeGenerationOrder } from '../core/priorityQueue';
import {
  clearAudioCacheDb,
  deleteDocumentFromDb,
  loadAllDocumentsFromDb,
  loadAudioChunkFromDb,
  loadFavoritesFromDb,
  loadLatestComparisonSession,
  loadSettingsFromDb,
  saveAudioChunkToDb,
  saveComparisonSession,
  saveDocumentToDb,
  saveFavoritesToDb,
  saveSettingsToDb,
} from '../core/storage';
import { buildAudioCacheKey, DEFAULT_ACADEMIC_OPTIONS, normalizeTextForSpeech } from '../core/textNormalizer';
import {
  buildDocumentStructure,
  estimateActiveSentenceInChunk,
  estimateTargetOffsetRatioInChunk,
  getSegmentationConfig,
  resolveChunkIndexForTarget,
  splitChunkAtTarget,
} from '../core/textSegmenter';
import { DEFAULT_VOICE_ID, getVoiceById } from '../core/voiceRegistry';
import {
  installGlobalAudioUnlockListeners,
  registerMediaSessionHandlers,
  releasePlaybackKeepAlive,
  unlockAudioEngine,
  updateMediaSessionState,
} from '../engines/iosAudioSession';
import { ClipAudioPlayer, ProgressiveAudioPlayer } from '../engines/progressivePlayer';
import { edgeProvider, RateLimitError } from '../engines/ttsProvider';
import { SAMPLE_DOCUMENT } from '../core/sampleDocument';
import {
  createDownloadableFile,
  type ReadyDownloadFile,
  shouldAutoTriggerAnchorDownload,
  triggerAnchorDownload,
} from '../utils/download';
import type {
  ComparisonSlot,
  DocumentBookmark,
  NavSection,
  PlayerStatus,
  ReaderSettings,
  ServiceStage,
  StudioDocument,
} from '../types';

const DEFAULT_READER_SETTINGS: ReaderSettings = {
  theme: 'light',
  fontFamily: 'serif',
  fontSizePx: 18,
  lineHeight: 1.75,
  maxWidthCh: 68,
  autoScrollFollow: true,
  bufferTargetSec: 25,
  defaultMp3Bitrate: 192,
  academicOptions: DEFAULT_ACADEMIC_OPTIONS,
};

const DEFAULT_COMPARISON_TEXT =
  'Vocalis Studio turns long articles, books, and research papers into natural neural speech. By splitting documents into sentence-aware segments, playback starts on the opening passage while subsequent paragraphs synthesize smoothly in the background.';

const DEFAULT_COMPARISON_SLOTS: ComparisonSlot[] = [
  {
    slotId: 'A',
    voiceId: 'edge_ava',
    engine: 'edge-read-aloud',
    status: 'idle',
    progress: 0,
    rating: 0,
    notes: '',
    volume: 1,
  },
  {
    slotId: 'B',
    voiceId: 'edge_andrew',
    engine: 'edge-read-aloud',
    status: 'idle',
    progress: 0,
    rating: 0,
    notes: '',
    volume: 1,
  },
  {
    slotId: 'C',
    voiceId: 'edge_brian',
    engine: 'edge-read-aloud',
    status: 'idle',
    progress: 0,
    rating: 0,
    notes: '',
    volume: 1,
  },
];

const DEFAULT_FAVORITES = ['edge_andrew', 'edge_ava', 'edge_francisca'];

const LEGACY_SAMPLE_DOC_IDS = new Set([
  'sample_progressive_audio',
  'sample_literature',
  'sample_engineering_spec',
]);

// Runtime audio singletons (not serialized into React state)
let playerInstance: ProgressiveAudioPlayer | null = null;
const clipPlayer = new ClipAudioPlayer();
const comparisonPcmCache = new Map<string, { pcm: Float32Array; sampleRate: number; peaks: number[] }>();
let schedulerRunning = false;
let schedulerAbortController: AbortController | null = null;
let schedulerRunToken = 0;

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface VocalisState {
  // Navigation & UI
  activeNav: NavSection;
  workspaceMode: 'reader' | 'editor';
  chapterSidebarOpen: boolean;
  notice: { type: 'info' | 'success' | 'warning' | 'error'; message: string } | null;
  readyDownload: ReadyDownloadFile | null;

  // Voice & Service State
  selectedVoiceId: string;
  synthesisSpeed: number;
  exportFormat: 'mp3' | 'wav';
  serviceStage: ServiceStage;

  // Documents
  documents: StudioDocument[];
  activeDocumentId: string;
  selectedParagraphId: string | null;
  selectedSentenceId: string | null;
  activeSpokenSentenceId: string | null;
  activeSpokenParagraphId: string | null;

  // Playback & Queue
  playerStatus: PlayerStatus;
  activeChunkIndex: number;
  chunkOffsetSec: number;
  chunkDurationSec: number;
  playbackRate: number;
  volume: number;
  isGeneratingQueue: boolean;
  generatingChunkIndex: number | null;
  selectionClipPlaying: boolean;
  selectionClipText: string | null;

  // Voice Explorer
  favoriteVoiceIds: string[];
  previewingVoiceId: string | null;

  // Comparison Laboratory
  comparisonText: string;
  comparisonSpeed: number;
  comparisonSlots: ComparisonSlot[];
  comparisonWinnerSlotId: 'A' | 'B' | 'C' | null;
  comparisonAuditionMode: 'individual' | 'abc';
  comparisonPlayingSlotId: 'A' | 'B' | 'C' | null;
  comparisonElapsedSec: number;
  comparisonDurationSec: number;
  comparisonWaveforms: Record<'A' | 'B' | 'C', number[]>;

  // Settings
  settings: ReaderSettings;

  // Actions
  bootstrap: () => Promise<void>;
  setActiveNav: (nav: NavSection) => void;
  setWorkspaceMode: (mode: 'reader' | 'editor') => void;
  toggleChapterSidebar: () => void;
  setNotice: (notice: VocalisState['notice']) => void;
  clearNotice: () => void;
  presentDownload: (bytesOrBlob: Uint8Array | Blob, mime: string, filename: string) => ReadyDownloadFile;
  clearReadyDownload: () => void;

  // Settings & Theme
  updateSettings: (partial: Partial<ReaderSettings>) => void;
  toggleTheme: () => void;
  clearAudioCache: () => Promise<void>;

  // Voice Config
  setSelectedVoiceId: (voiceId: string) => void;
  setSynthesisSpeed: (speed: number) => void;
  setExportFormat: (fmt: 'mp3' | 'wav') => void;
  toggleFavoriteVoice: (voiceId: string) => void;

  // Document Management
  createNewDocument: (
    title?: string,
    rawText?: string,
    sourceType?: StudioDocument['sourceType'],
    fileName?: string
  ) => void;
  loadSampleAndPlay: () => Promise<void>;
  selectDocument: (docId: string) => void;
  deleteDocument: (docId: string) => void;
  updateActiveDocumentText: (newRawText: string, newTitle?: string) => void;
  selectSentence: (sentenceId: string, paragraphId: string) => void;
  addBookmarkAtCurrentPosition: (label?: string) => void;
  jumpToBookmark: (bookmark: DocumentBookmark) => void;
  deleteBookmark: (bookmarkId: string) => void;

  // Progressive Generation & Playback
  generateAndPlay: (options?: {
    startChunkIndex?: number;
    startParagraphId?: string;
    startSentenceId?: string;
    playImmediately?: boolean;
  }) => Promise<void>;
  playFromParagraph: (paragraphId: string) => Promise<void>;
  playFromSentence: (sentenceId: string) => Promise<void>;
  readSelectedText: (selectedText: string) => Promise<void>;
  stopSelectionPlayback: () => void;
  togglePlayPause: () => Promise<void>;
  stopPlayback: () => void;
  restartDocument: () => Promise<void>;
  skipSentence: (delta: -1 | 1) => Promise<void>;
  skipParagraph: (delta: -1 | 1) => Promise<void>;
  skipSeconds: (deltaSec: number) => void;
  seekToChunk: (chunkIndex: number, offsetSec?: number) => Promise<void>;
  setPlaybackRate: (rate: number) => void;
  setVolume: (vol: number) => void;
  cancelGenerationQueue: () => void;

  // Voice Preview
  previewVoice: (voiceId: string) => Promise<void>;

  // Comparison Lab
  setComparisonText: (text: string) => void;
  setComparisonSpeed: (speed: number) => void;
  setComparisonSlotVoice: (slotId: 'A' | 'B' | 'C', voiceId: string) => void;
  setComparisonSlotRating: (slotId: 'A' | 'B' | 'C', rating: number) => void;
  setComparisonSlotNotes: (slotId: 'A' | 'B' | 'C', notes: string) => void;
  setComparisonSlotVolume: (slotId: 'A' | 'B' | 'C', volume: number) => void;
  setComparisonAuditionMode: (mode: 'individual' | 'abc') => void;
  generateComparison: (onlySlotId?: 'A' | 'B' | 'C') => Promise<void>;
  playComparisonSlot: (slotId: 'A' | 'B' | 'C', seekRatio?: number) => void;
  stopComparisonPlayback: () => void;
  chooseComparisonWinner: (slotId: 'A' | 'B' | 'C', applyToDocument?: boolean) => void;
  getComparisonPcm: (slotId: 'A' | 'B' | 'C') => { pcm: Float32Array; sampleRate: number } | undefined;

  // Audio Export Helper
  getDocumentReadyPcmMap: () => Map<number, { pcm: Float32Array; sampleRate: number }>;
  synthesizeMissingChunksForExport: (
    chunkIndices: number[],
    onProgress?: (completed: number, total: number) => void
  ) => Promise<Map<number, { pcm: Float32Array; sampleRate: number; mp3Bytes?: Uint8Array }>>;
}

function getActiveDoc(state: VocalisState): StudioDocument | undefined {
  return state.documents.find((d) => d.id === state.activeDocumentId) ?? state.documents[0];
}

function applyThemeClass(theme: 'light' | 'dark') {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (theme === 'dark') root.classList.add('dark');
  else root.classList.remove('dark');
}

export const useVocalisStore = create<VocalisState>((set, get) => {
  const ensurePlayer = (): ProgressiveAudioPlayer => {
    if (!playerInstance) {
      playerInstance = new ProgressiveAudioPlayer({
        onStateChange: (snap) => {
          const state = get();
          const doc = getActiveDoc(state);
          let spokenSentenceId = state.activeSpokenSentenceId;
          let spokenParagraphId = state.activeSpokenParagraphId;

          if (doc && doc.chunks[snap.activeChunkIndex]) {
            const chunk = doc.chunks[snap.activeChunkIndex];
            const ratio = snap.chunkDurationSec > 0 ? snap.chunkOffsetSec / snap.chunkDurationSec : 0;
            spokenSentenceId = estimateActiveSentenceInChunk(doc, chunk, ratio);
            const sentObj = doc.sentences.find((s) => s.id === spokenSentenceId);
            spokenParagraphId = sentObj?.paragraphId ?? chunk.paragraphIds[0] ?? null;
          }

          if (state.playerStatus !== snap.status) {
            const activeVoice = getVoiceById(state.selectedVoiceId);
            updateMediaSessionState({
              title: doc?.title || 'Vocalis Studio',
              artist: activeVoice?.name || 'Microsoft Edge Read Aloud',
              playing: snap.status === 'playing',
            });
          }

          set({
            playerStatus: snap.status,
            activeChunkIndex: snap.activeChunkIndex,
            chunkOffsetSec: snap.chunkOffsetSec,
            chunkDurationSec: snap.chunkDurationSec,
            playbackRate: snap.playbackRate,
            volume: snap.volume,
            activeSpokenSentenceId: spokenSentenceId,
            activeSpokenParagraphId: spokenParagraphId,
          });
        },
        onChunkEnded: (chunkIndex) => {
          const state = get();
          const doc = getActiveDoc(state);
          if (!doc) return;
          const nextChunk = doc.chunks[chunkIndex + 1];
          if (nextChunk) {
            const updatedDoc: StudioDocument = {
              ...doc,
              lastChunkIndex: nextChunk.index,
              lastParagraphId: nextChunk.paragraphIds[0],
              lastSentenceId: nextChunk.sentenceIds[0],
            };
            void saveDocumentToDb(updatedDoc);
            if (
              !schedulerRunning &&
              doc.chunks.slice(nextChunk.index).some((c) => c.status !== 'ready')
            ) {
              void runGenerationScheduler(false, nextChunk.index, 0, true);
            }
          }
        },
        onBufferingStart: () => {},
        onBufferingEnd: () => {},
      });
    }
    return playerInstance;
  };

  const ensureServiceReady = async (): Promise<void> => {
    if (edgeProvider.getStatus() === 'ready') return;
    set({ serviceStage: 'connecting' });
    try {
      await edgeProvider.initialize();
      set({ serviceStage: 'ready' });
    } catch (err) {
      set({ serviceStage: 'error' });
      throw err;
    }
  };

  /**
   * Progressive Background Generation Loop.
   * - Anchors playback immediately so stale RAF callbacks never overwrite activeChunkIndex.
   * - Checks IndexedDB cache before calling synthesis for zero-latency replays.
   * - Uses lookahead buffering during live listening and stops gracefully on cancellation or rate limits.
   */
  const runGenerationScheduler = async (
    playWhenFirstReady: boolean,
    startChunkIdx: number,
    startOffsetSec = 0,
    enforceLookaheadCap = playWhenFirstReady
  ) => {
    const runToken = ++schedulerRunToken;
    if (schedulerAbortController) {
      schedulerAbortController.abort();
    }
    const abortCtrl = new AbortController();
    schedulerAbortController = abortCtrl;
    schedulerRunning = true;

    const player = ensurePlayer();
    const state = get();
    const doc = getActiveDoc(state);
    if (!doc || doc.chunks.length === 0) {
      schedulerRunning = false;
      return;
    }

    const safeStartIdx = Math.max(0, Math.min(doc.chunks.length - 1, startChunkIdx));
    player.setTotalChunks(doc.chunks.length);

    if (playWhenFirstReady) {
      player.playFromChunk(safeStartIdx, startOffsetSec);
    }

    set({ isGeneratingQueue: true });

    const modelVersion = edgeProvider.getModelVersion();
    const voiceId = state.selectedVoiceId;
    const speed = state.synthesisSpeed;

    // Fast-path hydration for the immediate starting chunk
    const firstChunk = doc.chunks[safeStartIdx];
    if (firstChunk && !player.hasChunkAudio(safeStartIdx)) {
      const firstCacheKey = buildAudioCacheKey({
        normalizedText: firstChunk.normalizedText,
        engine: 'edge-read-aloud',
        modelVersion,
        voiceId,
        speed,
      });
      const cachedFirst = await loadAudioChunkFromDb(firstCacheKey);
      if (abortCtrl.signal.aborted || runToken !== schedulerRunToken) return;
      if (cachedFirst) {
        player.registerChunkAudio(safeStartIdx, cachedFirst.pcm, cachedFirst.sampleRate);
        set((s) => ({
          documents: s.documents.map((d) =>
            d.id === doc.id
              ? {
                  ...d,
                  chunks: d.chunks.map((c, idx) =>
                    idx === safeStartIdx
                      ? {
                          ...c,
                          status: 'ready' as const,
                          actualDurationSec: cachedFirst.durationSec,
                          generationMs: cachedFirst.generationMs,
                          rtf:
                            calculateRealtimeFactor(
                              cachedFirst.generationMs,
                              cachedFirst.durationSec
                            ) ?? undefined,
                        }
                      : c
                  ),
                }
              : d
          ),
        }));
      }
    }

    // Sequential priority synthesis loop
    while (!abortCtrl.signal.aborted && runToken === schedulerRunToken) {
      const liveState = get();
      const liveDoc = getActiveDoc(liveState);
      if (!liveDoc || liveDoc.id !== doc.id) break;

      const maxLookaheadSec = enforceLookaheadCap
        ? Math.max(liveState.settings.bufferTargetSec, 35)
        : undefined;
      const effectivePlaybackIdx = enforceLookaheadCap ? liveState.activeChunkIndex : safeStartIdx;

      const plan = computeGenerationOrder({
        chunks: liveDoc.chunks,
        playbackIndex: effectivePlaybackIdx,
        playbackOffsetInChunkSec: enforceLookaheadCap ? liveState.chunkOffsetSec : 0,
        bufferTargetSec: liveState.settings.bufferTargetSec,
        maxLookaheadSec,
        backfillEarlier: false,
      });

      if (plan.orderedIndices.length === 0) {
        break;
      }

      if (!plan.shouldGenerateNext) {
        const currentPlayerStatus = player.getStatus();
        if (currentPlayerStatus !== 'playing' && currentPlayerStatus !== 'buffering') {
          break;
        }
        await abortableSleep(1000, abortCtrl.signal);
        continue;
      }

      const nextIdx = plan.orderedIndices[0];
      const chunk = liveDoc.chunks[nextIdx];
      if (!chunk) break;

      set((s) => ({
        generatingChunkIndex: nextIdx,
        documents: s.documents.map((d) =>
          d.id === liveDoc.id
            ? {
                ...d,
                chunks: d.chunks.map((c, idx) =>
                  idx === nextIdx ? { ...c, status: 'generating', error: undefined } : c
                ),
              }
            : d
        ),
      }));

      try {
        const existingRam = player.getChunkPcm(nextIdx);
        const cacheKey = buildAudioCacheKey({
          normalizedText: chunk.normalizedText,
          engine: 'edge-read-aloud',
          modelVersion,
          voiceId,
          speed,
        });
        const cached = existingRam ? null : await loadAudioChunkFromDb(cacheKey);
        let pcm: Float32Array;
        let sampleRate: number;
        let durationSec: number;
        let generationMs: number;
        let mp3Bytes: Uint8Array | undefined;

        if (existingRam) {
          const ramEntry = player.getChunkAudio(nextIdx);
          pcm = existingRam.pcm;
          sampleRate = existingRam.sampleRate;
          mp3Bytes = ramEntry?.mp3Bytes;
          durationSec = chunk.actualDurationSec ?? pcm.length / sampleRate;
          generationMs = chunk.generationMs ?? 0;
        } else if (cached) {
          pcm = cached.pcm;
          sampleRate = cached.sampleRate;
          durationSec = cached.durationSec;
          generationMs = cached.generationMs;
          mp3Bytes = cached.mp3Bytes;
        } else {
          const result = await edgeProvider.generate({
            text: chunk.normalizedText,
            voiceId,
            speed,
            signal: abortCtrl.signal,
          });
          pcm = result.pcm;
          sampleRate = result.sampleRate;
          durationSec = result.durationSec;
          generationMs = result.generationMs;
          mp3Bytes = result.mp3Bytes;

          void saveAudioChunkToDb({
            cacheKey: result.cacheKey,
            pcm,
            sampleRate,
            durationSec,
            generationMs,
            mp3Bytes,
            createdAt: Date.now(),
          });
        }

        if (abortCtrl.signal.aborted || runToken !== schedulerRunToken) return;

        player.registerChunkAudio(nextIdx, pcm, sampleRate, mp3Bytes);
        const chunkRtf = calculateRealtimeFactor(generationMs, durationSec);

        set((s) => ({
          generatingChunkIndex: null,
          serviceStage: 'ready',
          documents: s.documents.map((d) =>
            d.id === liveDoc.id
              ? {
                  ...d,
                  chunks: d.chunks.map((c, idx) =>
                    idx === nextIdx
                      ? {
                          ...c,
                          status: 'ready' as const,
                          actualDurationSec: durationSec,
                          generationMs,
                          rtf: chunkRtf ?? undefined,
                        }
                      : c
                  ),
                }
              : d
          ),
        }));
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        const message = err instanceof Error ? err.message : 'Segment synthesis failed.';

        if (err instanceof RateLimitError) {
          if (player.getStatus() === 'buffering' && player.getActiveChunkIndex() === nextIdx) {
            player.pause();
          }
          set((s) => ({
            generatingChunkIndex: null,
            notice: { type: 'warning', message },
            documents: s.documents.map((d) =>
              d.id === liveDoc.id
                ? {
                    ...d,
                    chunks: d.chunks.map((c, idx) =>
                      idx === nextIdx
                        ? { ...c, status: 'ungenerated' as const, error: message, retries: 0 }
                        : c
                    ),
                  }
                : d
            ),
          }));
          break;
        }

        if (player.getStatus() === 'buffering' && player.getActiveChunkIndex() === nextIdx) {
          player.pause();
        }
        set((s) => ({
          generatingChunkIndex: null,
          notice: { type: 'error', message },
          documents: s.documents.map((d) =>
            d.id === liveDoc.id
              ? {
                  ...d,
                  chunks: d.chunks.map((c, idx) =>
                    idx === nextIdx
                      ? { ...c, status: 'failed' as const, error: message, retries: c.retries + 1 }
                      : c
                  ),
                }
              : d
          ),
        }));
        break;
      }
    }

    if (runToken === schedulerRunToken) {
      schedulerRunning = false;
      set({ isGeneratingQueue: false, generatingChunkIndex: null });
    }
  };

  return {
    activeNav: 'workspace',
    workspaceMode: 'reader',
    chapterSidebarOpen: true,
    notice: null,
    readyDownload: null,

    selectedVoiceId: DEFAULT_VOICE_ID,
    synthesisSpeed: 1.0,
    exportFormat: 'mp3',
    serviceStage: 'connecting',

    documents: [],
    activeDocumentId: '',
    selectedParagraphId: null,
    selectedSentenceId: null,
    activeSpokenSentenceId: null,
    activeSpokenParagraphId: null,

    playerStatus: 'idle',
    activeChunkIndex: 0,
    chunkOffsetSec: 0,
    chunkDurationSec: 0,
    playbackRate: 1.0,
    volume: 1.0,
    isGeneratingQueue: false,
    generatingChunkIndex: null,
    selectionClipPlaying: false,
    selectionClipText: null,

    favoriteVoiceIds: DEFAULT_FAVORITES,
    previewingVoiceId: null,

    comparisonText: DEFAULT_COMPARISON_TEXT,
    comparisonSpeed: 1.0,
    comparisonSlots: DEFAULT_COMPARISON_SLOTS,
    comparisonWinnerSlotId: null,
    comparisonAuditionMode: 'abc',
    comparisonPlayingSlotId: null,
    comparisonElapsedSec: 0,
    comparisonDurationSec: 0,
    comparisonWaveforms: { A: [], B: [], C: [] },

    settings: DEFAULT_READER_SETTINGS,

    bootstrap: async () => {
      installGlobalAudioUnlockListeners();
      registerMediaSessionHandlers({
        onPlay: () => {
          if (get().playerStatus !== 'playing') {
            void get().togglePlayPause();
          }
        },
        onPause: () => {
          if (get().playerStatus === 'playing' || get().playerStatus === 'buffering') {
            void get().togglePlayPause();
          }
        },
        onStop: () => get().stopPlayback(),
        onSeekBackward: () => get().skipSeconds(-10),
        onSeekForward: () => get().skipSeconds(10),
        onPreviousTrack: () => void get().skipParagraph(-1),
        onNextTrack: () => void get().skipParagraph(1),
      });
      const savedSettings = await loadSettingsFromDb();
      const mergedSettings: ReaderSettings = {
        ...DEFAULT_READER_SETTINGS,
        ...savedSettings,
        academicOptions: {
          ...DEFAULT_ACADEMIC_OPTIONS,
          ...savedSettings?.academicOptions,
        },
      };
      applyThemeClass(mergedSettings.theme);

      const savedFavorites = await loadFavoritesFromDb();
      const validFavorites = savedFavorites
        ? savedFavorites.filter((id) => Boolean(getVoiceById(id)))
        : DEFAULT_FAVORITES;

      const savedDocs = await loadAllDocumentsFromDb();
      const savedComparison = await loadLatestComparisonSession();

      // Remove any legacy auto-seeded sample documents
      const docs: StudioDocument[] = [];
      for (const d of savedDocs) {
        if (LEGACY_SAMPLE_DOC_IDS.has(d.id)) {
          void deleteDocumentFromDb(d.id);
        } else {
          docs.push(d);
        }
      }

      // Initialize Microsoft Edge Read Aloud status
      let stage: ServiceStage = 'ready';
      try {
        await edgeProvider.initialize();
        stage = 'ready';
      } catch {
        stage = 'error';
      }

      // Upgrade any saved documents that still have tiny/oversized legacy chunks, raw Markdown syntax,
      // legacy auto-generated bookmarks, or chapters missing heading levels (##, ###, ####).
      const optimizedDocs = docs.map((d) => {
        const hasLegacyTinyChunks =
          d.rawText.length > 900 &&
          d.chunks.length > 3 &&
          d.chunks.every((c) => c.normalizedText.length <= 500);
        const hasOversizedChunks = d.chunks.some((c) => c.normalizedText.length > 1850);
        const hasUnparsedMarkdown =
          d.paragraphs.some((p) => /(?:^|\s)#{1,6}\s|\*\*[^*]+\*\*/.test(p.text)) ||
          d.sentences.some((s) => /(?:^|\s)#{1,6}\s|\*\*[^*]+\*\*/.test(s.normalizedText));
        const hasLegacyAutoBookmarks = d.bookmarks.some(
          (bm) => Boolean((bm as { auto?: boolean }).auto)
        );
        const hasMissingChapterLevels =
          d.chapters.some((ch) => typeof ch.level !== 'number') ||
          (/(?:^|\n)[ \t\u00A0\u200B]*(?:#{4,6}|＃{4,6})/m.test(d.rawText) &&
            !d.chapters.some((ch) => (ch.level ?? 1) >= 4));
        if (
          !hasLegacyTinyChunks &&
          !hasOversizedChunks &&
          !hasUnparsedMarkdown &&
          !hasLegacyAutoBookmarks &&
          !hasMissingChapterLevels
        ) {
          return d;
        }
        const rebuilt = buildDocumentStructure({
          id: d.id,
          title: d.title,
          rawText: d.rawText,
          sourceType: d.sourceType,
          fileName: d.fileName,
          existingChunks: hasUnparsedMarkdown ? undefined : d.chunks,
          createdAt: d.createdAt,
          bookmarks: d.bookmarks,
          config: getSegmentationConfig(mergedSettings),
        });
        void saveDocumentToDb(rebuilt);
        return rebuilt;
      });

      // Migrate & hydrate saved comparison session from IndexedDB
      const hydratedWaveforms: Record<'A' | 'B' | 'C', number[]> = { A: [], B: [], C: [] };
      let restoredComparisonSlots = DEFAULT_COMPARISON_SLOTS;
      let restoredComparisonText = DEFAULT_COMPARISON_TEXT;
      let restoredComparisonSpeed = 1.0;
      let restoredWinner: 'A' | 'B' | 'C' | null = null;

      if (savedComparison) {
        restoredComparisonText = savedComparison.text || DEFAULT_COMPARISON_TEXT;
        restoredComparisonSpeed = savedComparison.speed || 1.0;
        restoredWinner = savedComparison.winnerSlotId ?? null;

        const migratedSlots: ComparisonSlot[] = [];
        for (let i = 0; i < DEFAULT_COMPARISON_SLOTS.length; i++) {
          const fallbackSlot = DEFAULT_COMPARISON_SLOTS[i];
          const savedSlot = savedComparison.slots.find((s) => s.slotId === fallbackSlot.slotId);
          const validVoice = savedSlot && getVoiceById(savedSlot.voiceId) ? savedSlot.voiceId : fallbackSlot.voiceId;

          let hydratedStatus: ComparisonSlot['status'] = 'idle';
          let hydratedDuration = savedSlot?.durationSec;
          let hydratedGenMs = savedSlot?.generationMs;
          let hydratedFromCache = savedSlot?.fromCache;
          let hydratedCacheKey = savedSlot?.cacheKey;

          // Hydrate cached comparison PCM into memory so Play works right after reload
          if (savedSlot && validVoice === savedSlot.voiceId && savedSlot.cacheKey) {
            const cachedAudio = await loadAudioChunkFromDb(savedSlot.cacheKey);
            if (cachedAudio) {
              const peaks = computeWaveformPeaks(cachedAudio.pcm, 48);
              comparisonPcmCache.set(fallbackSlot.slotId, {
                pcm: cachedAudio.pcm,
                sampleRate: cachedAudio.sampleRate,
                peaks,
              });
              hydratedWaveforms[fallbackSlot.slotId] = peaks;
              hydratedStatus = 'ready';
              hydratedDuration = cachedAudio.durationSec;
              hydratedGenMs = cachedAudio.generationMs;
              hydratedFromCache = true;
            } else {
              hydratedCacheKey = undefined;
              hydratedDuration = undefined;
            }
          }

          migratedSlots.push({
            slotId: fallbackSlot.slotId,
            voiceId: validVoice,
            engine: 'edge-read-aloud',
            status: hydratedStatus,
            progress: hydratedStatus === 'ready' ? 100 : 0,
            error: undefined,
            durationSec: hydratedDuration,
            generationMs: hydratedGenMs,
            cacheKey: hydratedCacheKey,
            fromCache: hydratedFromCache,
            rating: savedSlot?.rating ?? 0,
            notes: savedSlot?.notes ?? '',
            volume: savedSlot?.volume ?? 1,
          });
        }
        restoredComparisonSlots = migratedSlots;
      }

      const activeDoc = optimizedDocs[0];
      set({
        settings: mergedSettings,
        favoriteVoiceIds: validFavorites.length > 0 ? validFavorites : DEFAULT_FAVORITES,
        documents: optimizedDocs,
        activeDocumentId: activeDoc?.id ?? '',
        workspaceMode: activeDoc ? 'reader' : 'editor',
        activeChunkIndex: Math.min(
          activeDoc?.lastChunkIndex ?? 0,
          Math.max(0, (activeDoc?.chunks.length ?? 1) - 1)
        ),
        selectedParagraphId: activeDoc?.lastParagraphId ?? null,
        selectedSentenceId: activeDoc?.lastSentenceId ?? null,
        serviceStage: stage,
        comparisonText: restoredComparisonText,
        comparisonSpeed: restoredComparisonSpeed,
        comparisonSlots: restoredComparisonSlots,
        comparisonWinnerSlotId: restoredWinner,
        comparisonWaveforms: hydratedWaveforms,
      });
    },

    setActiveNav: (nav) => set({ activeNav: nav }),
    setWorkspaceMode: (mode) => set({ workspaceMode: mode }),
    toggleChapterSidebar: () => set((s) => ({ chapterSidebarOpen: !s.chapterSidebarOpen })),
    setNotice: (notice) => set({ notice }),
    clearNotice: () => set({ notice: null }),
    presentDownload: (bytesOrBlob, mime, filename) => {
      const prev = get().readyDownload;
      if (prev) {
        URL.revokeObjectURL(prev.url);
      }
      const next = createDownloadableFile(bytesOrBlob, mime, filename);
      if (shouldAutoTriggerAnchorDownload()) {
        triggerAnchorDownload(next);
      }
      set({ readyDownload: next });
      return next;
    },
    clearReadyDownload: () => {
      const prev = get().readyDownload;
      if (prev) {
        URL.revokeObjectURL(prev.url);
      }
      set({ readyDownload: null });
    },

    updateSettings: (partial) => {
      set((s) => {
        const next: ReaderSettings = {
          ...s.settings,
          ...partial,
          academicOptions: {
            ...s.settings.academicOptions,
            ...(partial.academicOptions ?? {}),
          },
        };
        applyThemeClass(next.theme);
        void saveSettingsToDb(next);
        return { settings: next };
      });
    },

    toggleTheme: () => {
      const next = get().settings.theme === 'dark' ? 'light' : 'dark';
      get().updateSettings({ theme: next });
    },

    clearAudioCache: async () => {
      get().cancelGenerationQueue();
      ensurePlayer().clearBuffers();
      comparisonPcmCache.clear();
      await clearAudioCacheDb();
      set((s) => ({
        documents: s.documents.map((d) => ({
          ...d,
          chunks: d.chunks.map((c) => ({ ...c, status: 'ungenerated' as const })),
        })),
        comparisonSlots: s.comparisonSlots.map((slot) => ({
          ...slot,
          status: 'idle',
          progress: 0,
          durationSec: undefined,
          cacheKey: undefined,
          fromCache: undefined,
          error: undefined,
        })),
        comparisonWaveforms: { A: [], B: [], C: [] },
        notice: { type: 'info', message: 'Cleared locally cached audio segments.' },
      }));
    },

    setSelectedVoiceId: (voiceId) => {
      const voice = getVoiceById(voiceId);
      if (!voice) return;
      get().cancelGenerationQueue();
      ensurePlayer().clearBuffers();

      set((s) => ({
        selectedVoiceId: voiceId,
        documents: s.documents.map((d) =>
          d.id === s.activeDocumentId
            ? {
                ...d,
                chunks: d.chunks.map((c) => ({ ...c, status: 'ungenerated' as const })),
              }
            : d
        ),
      }));
    },

    setSynthesisSpeed: (speed) => set({ synthesisSpeed: Math.max(0.5, Math.min(2.0, speed)) }),
    setExportFormat: (fmt) => set({ exportFormat: fmt }),

    toggleFavoriteVoice: (voiceId) => {
      set((s) => {
        const exists = s.favoriteVoiceIds.includes(voiceId);
        const next = exists
          ? s.favoriteVoiceIds.filter((id) => id !== voiceId)
          : [...s.favoriteVoiceIds, voiceId];
        void saveFavoritesToDb(next);
        return { favoriteVoiceIds: next };
      });
    },

    createNewDocument: (title = 'Untitled Document', rawText = '', sourceType = 'text', fileName) => {
      const state = get();
      const id = `doc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const doc = buildDocumentStructure({
        id,
        title,
        rawText,
        sourceType,
        fileName,
        config: getSegmentationConfig(state.settings),
      });
      void saveDocumentToDb(doc);
      get().cancelGenerationQueue();
      ensurePlayer().clearBuffers();
      set((s) => ({
        documents: [doc, ...s.documents],
        activeDocumentId: doc.id,
        activeNav: 'workspace',
        workspaceMode: rawText.trim().length > 0 ? 'reader' : 'editor',
        activeChunkIndex: 0,
        chunkOffsetSec: 0,
        selectedParagraphId: null,
        selectedSentenceId: null,
      }));
    },

    loadSampleAndPlay: async () => {
      // Unlock iOS/Safari audio synchronously inside the user's tap gesture before async synthesis
      unlockAudioEngine();
      get().createNewDocument(
        SAMPLE_DOCUMENT.title,
        SAMPLE_DOCUMENT.rawText,
        SAMPLE_DOCUMENT.sourceType
      );
      await get().generateAndPlay({ startChunkIndex: 0, playImmediately: true });
    },

    selectDocument: (docId) => {
      const doc = get().documents.find((d) => d.id === docId);
      if (!doc) return;
      get().cancelGenerationQueue();
      ensurePlayer().clearBuffers();
      set({
        activeDocumentId: docId,
        activeNav: 'workspace',
        workspaceMode: doc.rawText.trim().length > 0 ? 'reader' : 'editor',
        activeChunkIndex: Math.min(doc.lastChunkIndex ?? 0, Math.max(0, doc.chunks.length - 1)),
        chunkOffsetSec: 0,
        selectedParagraphId: doc.lastParagraphId ?? null,
        selectedSentenceId: doc.lastSentenceId ?? null,
      });
    },

    deleteDocument: (docId) => {
      void deleteDocumentFromDb(docId);
      set((s) => {
        const remaining = s.documents.filter((d) => d.id !== docId);
        const nextActive =
          s.activeDocumentId === docId ? (remaining[0]?.id ?? '') : s.activeDocumentId;
        return {
          documents: remaining,
          activeDocumentId: nextActive,
          workspaceMode: remaining.length === 0 ? 'editor' : s.workspaceMode,
        };
      });
    },

    updateActiveDocumentText: (newRawText, newTitle) => {
      const state = get();
      const existing = getActiveDoc(state);
      if (!existing) return;

      get().cancelGenerationQueue();
      ensurePlayer().clearBuffers();

      const rebuilt = buildDocumentStructure({
        id: existing.id,
        title: newTitle ?? existing.title,
        rawText: newRawText,
        sourceType: existing.sourceType,
        fileName: existing.fileName,
        existingChunks: existing.chunks,
        createdAt: existing.createdAt,
        bookmarks: existing.bookmarks,
        config: getSegmentationConfig(state.settings),
      });

      void saveDocumentToDb(rebuilt);
      set((s) => ({
        documents: s.documents.map((d) => (d.id === rebuilt.id ? rebuilt : d)),
        activeChunkIndex: Math.min(s.activeChunkIndex, Math.max(0, rebuilt.chunks.length - 1)),
      }));
    },

    selectSentence: (sentenceId, paragraphId) => {
      set({ selectedSentenceId: sentenceId, selectedParagraphId: paragraphId });
    },

    addBookmarkAtCurrentPosition: (label) => {
      const state = get();
      const doc = getActiveDoc(state);
      if (!doc) return;
      const chunk = doc.chunks[state.activeChunkIndex] ?? doc.chunks[0];
      if (!chunk) return;
      const paragraphId = state.activeSpokenParagraphId ?? state.selectedParagraphId ?? chunk.paragraphIds[0];
      const sentenceId = state.activeSpokenSentenceId ?? state.selectedSentenceId ?? chunk.sentenceIds[0];
      const sent = doc.sentences.find((s) => s.id === sentenceId);
      const bm: DocumentBookmark = {
        id: `bm_${Date.now()}`,
        label: label ?? (sent?.text.slice(0, 56) || `Segment ${chunk.index + 1}`),
        paragraphId,
        sentenceId,
        chunkIndex: chunk.index,
        createdAt: Date.now(),
      };
      const updatedDoc: StudioDocument = { ...doc, bookmarks: [bm, ...doc.bookmarks] };
      void saveDocumentToDb(updatedDoc);
      set((s) => ({
        documents: s.documents.map((d) => (d.id === updatedDoc.id ? updatedDoc : d)),
        notice: { type: 'success', message: 'Bookmark saved at current position.' },
      }));
    },

    jumpToBookmark: (bookmark) => {
      void get().playFromSentence(bookmark.sentenceId);
    },

    deleteBookmark: (bookmarkId) => {
      const state = get();
      const doc = getActiveDoc(state);
      if (!doc) return;
      const updatedDoc: StudioDocument = {
        ...doc,
        bookmarks: doc.bookmarks.filter((b) => b.id !== bookmarkId),
      };
      void saveDocumentToDb(updatedDoc);
      set((s) => ({
        documents: s.documents.map((d) => (d.id === updatedDoc.id ? updatedDoc : d)),
      }));
    },

    generateAndPlay: async (options) => {
      const playImmediately = options?.playImmediately ?? true;
      // MUST unlock synchronously inside the user tap before any await (iOS Safari requirement)
      unlockAudioEngine(playImmediately ? { keepAliveOwner: 'progressive' } : undefined);

      const state = get();
      let doc = getActiveDoc(state);
      if (!doc || doc.chunks.length === 0) {
        if (playImmediately) releasePlaybackKeepAlive('progressive');
        set({
          notice: {
            type: 'warning',
            message: 'Enter or import some text before generating speech.',
          },
        });
        return;
      }

      try {
        await ensureServiceReady();
      } catch (err) {
        if (playImmediately) releasePlaybackKeepAlive('progressive');
        set({
          notice: {
            type: 'error',
            message: err instanceof Error ? err.message : 'Unable to reach speech service.',
          },
        });
        return;
      }
      const explicitTarget =
        options?.startSentenceId || options?.startParagraphId
          ? { sentenceId: options.startSentenceId, paragraphId: options.startParagraphId }
          : options?.startChunkIndex === undefined &&
              state.playerStatus === 'idle' &&
              (state.selectedSentenceId || state.selectedParagraphId)
            ? {
                sentenceId: state.selectedSentenceId ?? undefined,
                paragraphId: state.selectedParagraphId ?? undefined,
              }
            : null;

      let startChunkIndex = options?.startChunkIndex ?? state.activeChunkIndex;
      if (explicitTarget) {
        startChunkIndex = resolveChunkIndexForTarget(doc, explicitTarget);
      }
      startChunkIndex = Math.max(0, Math.min(doc.chunks.length - 1, startChunkIndex));

      const player = ensurePlayer();
      let startOffsetSec = 0;

      // Exact "Play from here" positioning:
      // - Cached chunk: seek directly into the target sentence/paragraph offset.
      // - Ungenerated multi-paragraph chunk: split cleanly at the target boundary so playback starts on its exact first word.
      if (explicitTarget) {
        const targetChunk = doc.chunks[startChunkIndex];
        if (targetChunk) {
          const modelVersion = edgeProvider.getModelVersion();
          let hasAudio = player.hasChunkAudio(startChunkIndex);
          let chunkDur = targetChunk.actualDurationSec;

          if (!hasAudio) {
            const cacheKey = buildAudioCacheKey({
              normalizedText: targetChunk.normalizedText,
              engine: 'edge-read-aloud',
              modelVersion,
              voiceId: state.selectedVoiceId,
              speed: state.synthesisSpeed,
            });
            const cached = await loadAudioChunkFromDb(cacheKey);
            if (cached) {
              player.registerChunkAudio(startChunkIndex, cached.pcm, cached.sampleRate, cached.mp3Bytes);
              hasAudio = true;
              chunkDur = cached.durationSec;
              const docId = doc.id;
              set((s) => ({
                documents: s.documents.map((d) =>
                  d.id === docId
                    ? {
                        ...d,
                        chunks: d.chunks.map((c, idx) =>
                          idx === startChunkIndex
                            ? {
                                ...c,
                                status: 'ready' as const,
                                actualDurationSec: cached.durationSec,
                                generationMs: cached.generationMs,
                              }
                            : c
                        ),
                      }
                    : d
                ),
              }));
              doc = getActiveDoc(get()) ?? doc;
            }
          }

          if (hasAudio) {
            const ratio = estimateTargetOffsetRatioInChunk(doc, targetChunk, explicitTarget);
            const ramPcm = player.getChunkPcm(startChunkIndex);
            const resolvedDur =
              chunkDur ??
              (ramPcm ? ramPcm.pcm.length / ramPcm.sampleRate : targetChunk.estimatedDurationSec);
            startOffsetSec = Math.max(0, ratio * resolvedDur);
          } else {
            const split = splitChunkAtTarget(doc, startChunkIndex, explicitTarget);
            if (split.didSplit) {
              player.shiftChunkIndices(startChunkIndex + 1, 1);
              player.setTotalChunks(split.doc.chunks.length);
              doc = split.doc;
              startChunkIndex = split.targetChunkIndex;
              void saveDocumentToDb(doc);
              const updatedDoc = doc;
              set((s) => ({
                documents: s.documents.map((d) => (d.id === updatedDoc.id ? updatedDoc : d)),
              }));
            }
          }
        }
      }

      const targetDocId = doc.id;
      const needsReset = doc.chunks
        .slice(startChunkIndex)
        .some((c) => c.status === 'failed' || c.status === 'cancelled');
      if (needsReset) {
        set((s) => ({
          documents: s.documents.map((d) =>
            d.id === targetDocId
              ? {
                  ...d,
                  chunks: d.chunks.map((c, idx) =>
                    idx >= startChunkIndex && (c.status === 'failed' || c.status === 'cancelled')
                      ? { ...c, status: 'ungenerated' as const, error: undefined, retries: 0 }
                      : c
                  ),
                }
              : d
          ),
        }));
      }

      clipPlayer.stop();
      set({
        selectionClipPlaying: false,
        activeChunkIndex: startChunkIndex,
        chunkOffsetSec: startOffsetSec,
        workspaceMode: 'reader',
      });

      await runGenerationScheduler(playImmediately, startChunkIndex, startOffsetSec, playImmediately);
    },

    playFromParagraph: async (paragraphId) => {
      unlockAudioEngine({ keepAliveOwner: 'progressive' });
      const doc = getActiveDoc(get());
      if (!doc) {
        releasePlaybackKeepAlive('progressive');
        return;
      }
      const para = doc.paragraphs.find((p) => p.id === paragraphId);
      set({
        selectedParagraphId: paragraphId,
        selectedSentenceId: para?.sentenceIds[0] ?? null,
      });
      await get().generateAndPlay({ startParagraphId: paragraphId, playImmediately: true });
    },

    playFromSentence: async (sentenceId) => {
      unlockAudioEngine({ keepAliveOwner: 'progressive' });
      const doc = getActiveDoc(get());
      if (!doc) {
        releasePlaybackKeepAlive('progressive');
        return;
      }
      const sent = doc.sentences.find((s) => s.id === sentenceId);
      set({
        selectedSentenceId: sentenceId,
        selectedParagraphId: sent?.paragraphId ?? null,
      });
      await get().generateAndPlay({ startSentenceId: sentenceId, playImmediately: true });
    },

    readSelectedText: async (selectedText) => {
      const trimmed = selectedText.trim();
      if (!trimmed) return;
      unlockAudioEngine({ keepAliveOwner: 'clip' });
      const state = get();

      try {
        await ensureServiceReady();
      } catch (err) {
        releasePlaybackKeepAlive('clip');
        set({
          notice: {
            type: 'error',
            message: err instanceof Error ? err.message : 'Unable to reach speech service.',
          },
        });
        return;
      }

      ensurePlayer().pause();
      set({ selectionClipPlaying: true, selectionClipText: trimmed });

      try {
        const normalized = normalizeTextForSpeech(trimmed, state.settings.academicOptions);
        const cacheKey = buildAudioCacheKey({
          normalizedText: normalized,
          engine: 'edge-read-aloud',
          modelVersion: edgeProvider.getModelVersion(),
          voiceId: state.selectedVoiceId,
          speed: state.synthesisSpeed,
        });
        const cached = await loadAudioChunkFromDb(cacheKey);
        const audio =
          cached ??
          (await edgeProvider.generate({
            text: normalized,
            voiceId: state.selectedVoiceId,
            speed: state.synthesisSpeed,
          }));

        if (!cached && 'cacheKey' in audio) {
          void saveAudioChunkToDb({
            cacheKey: audio.cacheKey,
            pcm: audio.pcm,
            sampleRate: audio.sampleRate,
            durationSec: audio.durationSec,
            generationMs: audio.generationMs,
            createdAt: Date.now(),
          });
        }

        clipPlayer.play(audio.pcm, audio.sampleRate, {
          volume: state.volume,
          rate: state.playbackRate,
          mp3Bytes: 'mp3Bytes' in audio ? audio.mp3Bytes : undefined,
          onProgress: (_elapsed, _dur, playing) => {
            if (!playing) {
              set({ selectionClipPlaying: false });
            }
          },
        });
      } catch (err) {
        releasePlaybackKeepAlive('clip');
        set({
          selectionClipPlaying: false,
          notice: {
            type: 'error',
            message: err instanceof Error ? err.message : 'Failed to read selected text.',
          },
        });
      }
    },

    stopSelectionPlayback: () => {
      clipPlayer.stop();
      set({ selectionClipPlaying: false, selectionClipText: null });
    },

    togglePlayPause: async () => {
      const state = get();
      const player = ensurePlayer();
      if (state.playerStatus === 'playing' || state.playerStatus === 'buffering') {
        player.pause();
      } else if (state.playerStatus === 'paused') {
        unlockAudioEngine({ keepAliveOwner: 'progressive' });
        if (player.hasChunkAudio(state.activeChunkIndex)) {
          player.resume();
          if (!schedulerRunning) {
            void runGenerationScheduler(false, state.activeChunkIndex, state.chunkOffsetSec, true);
          }
        } else {
          await get().generateAndPlay({
            startChunkIndex: state.activeChunkIndex,
            playImmediately: true,
          });
        }
      } else {
        unlockAudioEngine({ keepAliveOwner: 'progressive' });
        await get().generateAndPlay({
          startChunkIndex: state.activeChunkIndex,
          playImmediately: true,
        });
      }
    },

    stopPlayback: () => {
      clipPlayer.stop();
      ensurePlayer().stop();
      set({ selectionClipPlaying: false });
    },

    restartDocument: async () => {
      unlockAudioEngine({ keepAliveOwner: 'progressive' });
      await get().generateAndPlay({ startChunkIndex: 0, playImmediately: true });
    },

    skipSentence: async (delta) => {
      unlockAudioEngine({ keepAliveOwner: 'progressive' });
      const state = get();
      const doc = getActiveDoc(state);
      if (!doc || doc.sentences.length === 0) return;
      const currentId = state.activeSpokenSentenceId ?? state.selectedSentenceId ?? doc.sentences[0].id;
      const idx = Math.max(0, doc.sentences.findIndex((s) => s.id === currentId));
      const nextIdx = Math.max(0, Math.min(doc.sentences.length - 1, idx + delta));
      await get().playFromSentence(doc.sentences[nextIdx].id);
    },

    skipParagraph: async (delta) => {
      unlockAudioEngine({ keepAliveOwner: 'progressive' });
      const state = get();
      const doc = getActiveDoc(state);
      if (!doc || doc.paragraphs.length === 0) return;
      const currentId = state.activeSpokenParagraphId ?? state.selectedParagraphId ?? doc.paragraphs[0].id;
      const idx = Math.max(0, doc.paragraphs.findIndex((p) => p.id === currentId));
      const nextIdx = Math.max(0, Math.min(doc.paragraphs.length - 1, idx + delta));
      await get().playFromParagraph(doc.paragraphs[nextIdx].id);
    },

    skipSeconds: (deltaSec) => {
      unlockAudioEngine({ keepAliveOwner: 'progressive' });
      const state = get();
      const doc = getActiveDoc(state);
      if (!doc) return;
      const player = ensurePlayer();
      const targetOffset = state.chunkOffsetSec + deltaSec;
      if (targetOffset < 0 && state.activeChunkIndex > 0) {
        void get().seekToChunk(state.activeChunkIndex - 1, 0);
      } else if (targetOffset >= state.chunkDurationSec && state.activeChunkIndex + 1 < doc.chunks.length) {
        void get().seekToChunk(state.activeChunkIndex + 1, 0);
      } else {
        const clamped = Math.max(0, Math.min(Math.max(0, state.chunkDurationSec - 0.1), targetOffset));
        if (player.hasChunkAudio(state.activeChunkIndex)) {
          player.playFromChunk(state.activeChunkIndex, clamped);
        }
      }
    },

    seekToChunk: async (chunkIndex, offsetSec = 0) => {
      unlockAudioEngine({ keepAliveOwner: 'progressive' });
      const state = get();
      const doc = getActiveDoc(state);
      if (!doc || doc.chunks.length === 0) {
        releasePlaybackKeepAlive('progressive');
        return;
      }
      const safeIdx = Math.max(0, Math.min(doc.chunks.length - 1, chunkIndex));
      const player = ensurePlayer();
      set({ activeChunkIndex: safeIdx, chunkOffsetSec: offsetSec });

      if (player.hasChunkAudio(safeIdx)) {
        player.playFromChunk(safeIdx, offsetSec);
        if (!schedulerRunning) {
          void runGenerationScheduler(false, safeIdx, offsetSec, true);
        }
      } else {
        await get().generateAndPlay({ startChunkIndex: safeIdx, playImmediately: true });
      }
    },

    setPlaybackRate: (rate) => {
      ensurePlayer().setPlaybackRate(rate);
      set({ playbackRate: rate });
    },

    setVolume: (vol) => {
      ensurePlayer().setVolume(vol);
      clipPlayer.setVolume(vol);
      set({ volume: vol });
    },

    cancelGenerationQueue: () => {
      schedulerRunToken++;
      if (schedulerAbortController) {
        schedulerAbortController.abort();
        schedulerAbortController = null;
      }
      schedulerRunning = false;
      set((s) => ({
        isGeneratingQueue: false,
        generatingChunkIndex: null,
        documents: s.documents.map((d) =>
          d.id === s.activeDocumentId
            ? {
                ...d,
                chunks: d.chunks.map((c) =>
                  c.status === 'generating' || c.status === 'waiting'
                    ? { ...c, status: 'cancelled' as const }
                    : c
                ),
              }
            : d
        ),
      }));
    },

    previewVoice: async (voiceId) => {
      const voice = getVoiceById(voiceId);
      if (!voice) return;

      // MUST unlock synchronously inside the tap handler before any await (iOS Safari requirement)
      clipPlayer.stop();
      ensurePlayer().pause();
      unlockAudioEngine({ keepAliveOwner: 'clip' });
      set({ previewingVoiceId: voiceId });

      try {
        const cleanName = voice.name
          .replace(/\s*\([^)]*\)$/i, '')
          .replace(/\s+Multilingual$/i, '');
        const sampleText = voice.locale.startsWith('pt')
          ? `Olá, eu sou ${cleanName}. O Vocalis Studio transforma textos e documentos em áudio neural natural com reprodução progressiva.`
          : voice.locale.startsWith('es')
            ? `Hola, soy ${cleanName}. Vocalis Studio convierte tus documentos en voz neuronal natural con reproducción progresiva.`
            : voice.locale.startsWith('fr')
              ? `Bonjour, je suis ${cleanName}. Vocalis Studio transforme vos documents en parole neuronale naturelle.`
              : voice.locale.startsWith('de')
                ? `Hallo, ich bin ${cleanName}. Vocalis Studio verwandelt Ihre Dokumente in natürliche neuronale Sprache.`
                : `Hello, I am ${cleanName}. Vocalis Studio turns your articles and books into natural neural speech with progressive playback.`;

        const cacheKey = buildAudioCacheKey({
          normalizedText: sampleText,
          engine: 'edge-read-aloud',
          modelVersion: edgeProvider.getModelVersion(),
          voiceId: voice.id,
          speed: 1.0,
        });
        const cached = await loadAudioChunkFromDb(cacheKey);
        const audio =
          cached ??
          (await edgeProvider.generate({
            text: sampleText,
            voiceId: voice.id,
            speed: 1.0,
          }));

        if (!cached && 'cacheKey' in audio) {
          void saveAudioChunkToDb({
            cacheKey: audio.cacheKey,
            pcm: audio.pcm,
            sampleRate: audio.sampleRate,
            durationSec: audio.durationSec,
            generationMs: audio.generationMs,
            createdAt: Date.now(),
          });
        }

        clipPlayer.play(audio.pcm, audio.sampleRate, {
          volume: get().volume,
          mp3Bytes: 'mp3Bytes' in audio ? audio.mp3Bytes : undefined,
          onProgress: (_e, _d, playing) => {
            if (!playing && get().previewingVoiceId === voiceId) {
              set({ previewingVoiceId: null });
            }
          },
        });
      } catch (err) {
        releasePlaybackKeepAlive('clip');
        set({
          previewingVoiceId: null,
          notice: {
            type: 'error',
            message: err instanceof Error ? err.message : 'Voice preview failed.',
          },
        });
      }
    },

    // --- Three-Voice Comparison Laboratory ---
    setComparisonText: (text) => set({ comparisonText: text }),
    setComparisonSpeed: (speed) => set({ comparisonSpeed: Math.max(0.5, Math.min(2.0, speed)) }),

    setComparisonSlotVoice: (slotId, voiceId) => {
      const voice = getVoiceById(voiceId);
      if (!voice) return;
      comparisonPcmCache.delete(slotId);
      if (get().comparisonPlayingSlotId === slotId) {
        clipPlayer.stop();
      }
      set((s) => ({
        comparisonPlayingSlotId: s.comparisonPlayingSlotId === slotId ? null : s.comparisonPlayingSlotId,
        comparisonWaveforms: { ...s.comparisonWaveforms, [slotId]: [] },
        comparisonSlots: s.comparisonSlots.map((slot) =>
          slot.slotId === slotId
            ? {
                ...slot,
                voiceId,
                engine: 'edge-read-aloud',
                status: 'idle',
                progress: 0,
                durationSec: undefined,
                cacheKey: undefined,
                fromCache: undefined,
                error: undefined,
              }
            : slot
        ),
      }));
    },

    setComparisonSlotRating: (slotId, rating) => {
      set((s) => {
        const slots = s.comparisonSlots.map((slot) =>
          slot.slotId === slotId ? { ...slot, rating } : slot
        );
        void saveComparisonSession({
          id: 'active',
          text: s.comparisonText,
          speed: s.comparisonSpeed,
          slots,
          winnerSlotId: s.comparisonWinnerSlotId ?? undefined,
          updatedAt: Date.now(),
        });
        return { comparisonSlots: slots };
      });
    },

    setComparisonSlotNotes: (slotId, notes) => {
      set((s) => {
        const slots = s.comparisonSlots.map((slot) =>
          slot.slotId === slotId ? { ...slot, notes } : slot
        );
        void saveComparisonSession({
          id: 'active',
          text: s.comparisonText,
          speed: s.comparisonSpeed,
          slots,
          winnerSlotId: s.comparisonWinnerSlotId ?? undefined,
          updatedAt: Date.now(),
        });
        return { comparisonSlots: slots };
      });
    },

    setComparisonSlotVolume: (slotId, volume) => {
      set((s) => ({
        comparisonSlots: s.comparisonSlots.map((slot) =>
          slot.slotId === slotId ? { ...slot, volume } : slot
        ),
      }));
      if (get().comparisonPlayingSlotId === slotId) {
        clipPlayer.setVolume(volume);
      }
    },

    setComparisonAuditionMode: (mode) => set({ comparisonAuditionMode: mode }),

    generateComparison: async (onlySlotId) => {
      const state = get();
      const rawText = state.comparisonText.trim();
      if (!rawText) {
        set({ notice: { type: 'warning', message: 'Enter a paragraph to compare three voices.' } });
        return;
      }

      clipPlayer.stop();
      set({ comparisonPlayingSlotId: null, comparisonElapsedSec: 0 });

      const targetSlots = onlySlotId
        ? state.comparisonSlots.filter((s) => s.slotId === onlySlotId)
        : state.comparisonSlots;

      const normalized = normalizeTextForSpeech(rawText, state.settings.academicOptions);
      const speed = state.comparisonSpeed;
      const modelVersion = edgeProvider.getModelVersion();

      for (let i = 0; i < targetSlots.length; i++) {
        const slot = targetSlots[i];
        set((s) => ({
          comparisonSlots: s.comparisonSlots.map((item) =>
            item.slotId === slot.slotId
              ? { ...item, status: 'generating', progress: 25, error: undefined }
              : item
          ),
        }));

        try {
          const cacheKey = buildAudioCacheKey({
            normalizedText: normalized,
            engine: 'edge-read-aloud',
            modelVersion,
            voiceId: slot.voiceId,
            speed,
          });

          const cached = await loadAudioChunkFromDb(cacheKey);
          let pcm: Float32Array;
          let sampleRate: number;
          let durationSec: number;
          let generationMs: number;
          let fromCache = false;

          if (cached && !onlySlotId) {
            pcm = cached.pcm;
            sampleRate = cached.sampleRate;
            durationSec = cached.durationSec;
            generationMs = cached.generationMs;
            fromCache = true;
          } else {
            const out = await edgeProvider.generate({
              text: normalized,
              voiceId: slot.voiceId,
              speed,
            });
            pcm = out.pcm;
            sampleRate = out.sampleRate;
            durationSec = out.durationSec;
            generationMs = out.generationMs;

            void saveAudioChunkToDb({
              cacheKey: out.cacheKey,
              pcm,
              sampleRate,
              durationSec,
              generationMs,
              createdAt: Date.now(),
            });
          }

          const peaks = computeWaveformPeaks(pcm, 48);
          comparisonPcmCache.set(slot.slotId, { pcm, sampleRate, peaks });

          set((s) => ({
            serviceStage: 'ready',
            comparisonWaveforms: { ...s.comparisonWaveforms, [slot.slotId]: peaks },
            comparisonSlots: s.comparisonSlots.map((item) =>
              item.slotId === slot.slotId
                ? {
                    ...item,
                    status: 'ready',
                    progress: 100,
                    durationSec,
                    generationMs,
                    cacheKey,
                    fromCache,
                    error: undefined,
                  }
                : item
            ),
          }));
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Voice generation failed.';
          set((s) => ({
            comparisonSlots: s.comparisonSlots.map((item) =>
              item.slotId === slot.slotId
                ? { ...item, status: 'error', progress: 0, error: msg }
                : item
            ),
          }));
        }
      }

      const finalState = get();
      void saveComparisonSession({
        id: 'active',
        text: finalState.comparisonText,
        speed: finalState.comparisonSpeed,
        slots: finalState.comparisonSlots,
        winnerSlotId: finalState.comparisonWinnerSlotId ?? undefined,
        updatedAt: Date.now(),
      });
    },

    playComparisonSlot: (slotId, seekRatio) => {
      const state = get();
      const slot = state.comparisonSlots.find((s) => s.slotId === slotId);
      const cachedAudio = comparisonPcmCache.get(slotId);
      if (!slot || !cachedAudio) return;

      ensurePlayer().pause();

      if (state.comparisonPlayingSlotId === slotId && seekRatio === undefined) {
        clipPlayer.stop();
        set({ comparisonPlayingSlotId: null });
        return;
      }

      unlockAudioEngine({ keepAliveOwner: 'clip' });

      // In A/B/C audition mode, preserve relative playback position when switching between voices
      let startRatio = seekRatio;
      if (
        startRatio === undefined &&
        state.comparisonAuditionMode === 'abc' &&
        state.comparisonPlayingSlotId !== null &&
        state.comparisonPlayingSlotId !== slotId
      ) {
        const current = clipPlayer.getProgress();
        if (current.playing && current.ratio > 0.01 && current.ratio < 0.96) {
          startRatio = current.ratio;
        }
      }

      set({ comparisonPlayingSlotId: slotId });
      clipPlayer.play(cachedAudio.pcm, cachedAudio.sampleRate, {
        startRatio: startRatio ?? 0,
        volume: slot.volume,
        onProgress: (elapsed, duration, playing) => {
          set({
            comparisonElapsedSec: elapsed,
            comparisonDurationSec: duration,
            ...(playing ? {} : { comparisonPlayingSlotId: null }),
          });
        },
      });
    },

    stopComparisonPlayback: () => {
      clipPlayer.stop();
      set({ comparisonPlayingSlotId: null, comparisonElapsedSec: 0 });
    },

    chooseComparisonWinner: (slotId, applyToDocument = true) => {
      const slot = get().comparisonSlots.find((s) => s.slotId === slotId);
      if (!slot) return;
      const voice = getVoiceById(slot.voiceId);

      set({ comparisonWinnerSlotId: slotId });
      if (applyToDocument) {
        get().setSelectedVoiceId(slot.voiceId);
        set({
          notice: {
            type: 'success',
            message: `${voice?.name ?? slot.voiceId} selected as your active workspace voice.`,
          },
        });
      }
    },

    getComparisonPcm: (slotId) => {
      const entry = comparisonPcmCache.get(slotId);
      return entry ? { pcm: entry.pcm, sampleRate: entry.sampleRate } : undefined;
    },

    getDocumentReadyPcmMap: () => {
      const map = new Map<number, { pcm: Float32Array; sampleRate: number }>();
      for (const item of ensurePlayer().getAllReadyPcmInOrder()) {
        map.set(item.chunkIndex, { pcm: item.pcm, sampleRate: item.sampleRate });
      }
      return map;
    },

    synthesizeMissingChunksForExport: async (chunkIndices, onProgress) => {
      const state = get();
      const doc = getActiveDoc(state);
      const map = new Map<number, { pcm: Float32Array; sampleRate: number; mp3Bytes?: Uint8Array }>();
      if (!doc) return map;

      // Cancel competing background playback generation so export synthesis is never stalled behind it
      get().cancelGenerationQueue();
      await ensureServiceReady();

      const player = ensurePlayer();
      const modelVersion = edgeProvider.getModelVersion();
      const total = chunkIndices.length;
      let completed = 0;
      onProgress?.(0, total);

      for (const idx of chunkIndices) {
        const existing = player.getChunkAudio(idx);
        if (existing) {
          map.set(idx, existing);
          completed++;
          onProgress?.(completed, total);
          continue;
        }
        const chunk = doc.chunks[idx];
        if (!chunk) {
          completed++;
          onProgress?.(completed, total);
          continue;
        }

        const cacheKey = buildAudioCacheKey({
          normalizedText: chunk.normalizedText,
          engine: 'edge-read-aloud',
          modelVersion,
          voiceId: state.selectedVoiceId,
          speed: state.synthesisSpeed,
        });
        const cached = await loadAudioChunkFromDb(cacheKey);
        if (cached) {
          player.registerChunkAudio(idx, cached.pcm, cached.sampleRate, cached.mp3Bytes);
          map.set(idx, {
            pcm: cached.pcm,
            sampleRate: cached.sampleRate,
            mp3Bytes: cached.mp3Bytes,
          });
          completed++;
          onProgress?.(completed, total);
          continue;
        }

        const out = await edgeProvider.generate({
          text: chunk.normalizedText,
          voiceId: state.selectedVoiceId,
          speed: state.synthesisSpeed,
        });
        void saveAudioChunkToDb({
          cacheKey: out.cacheKey,
          pcm: out.pcm,
          sampleRate: out.sampleRate,
          durationSec: out.durationSec,
          generationMs: out.generationMs,
          mp3Bytes: out.mp3Bytes,
          createdAt: Date.now(),
        });
        player.registerChunkAudio(idx, out.pcm, out.sampleRate, out.mp3Bytes);
        set((s) => ({
          documents: s.documents.map((d) =>
            d.id === doc.id
              ? {
                  ...d,
                  chunks: d.chunks.map((c, ci) =>
                    ci === idx
                      ? {
                          ...c,
                          status: 'ready' as const,
                          actualDurationSec: out.durationSec,
                          generationMs: out.generationMs,
                        }
                      : c
                  ),
                }
              : d
          ),
        }));
        map.set(idx, {
          pcm: out.pcm,
          sampleRate: out.sampleRate,
          mp3Bytes: out.mp3Bytes,
        });
        completed++;
        onProgress?.(completed, total);
      }

      return map;
    },
  };
});
