import {
  Bookmark,
  BookmarkPlus,
  BookOpen,
  Copy,
  Download,
  FileEdit,
  GitCompare,
  ListTree,
  Loader2,
  Play,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Sun,
  Moon,
  Upload,
  Volume2,
  X,
  Menu,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  concatMp3Bytes,
  concatenatePcmChunks,
  encodeMp3BytesAsync,
  encodeWavBytes,
  verifyMp3Header,
  verifyWavHeader,
} from '../core/audioEncoder';
import { parseUploadedDocument } from '../core/documentParser';
import { getAllVoices, getVoiceById } from '../core/voiceRegistry';
import { useVocalisStore } from '../store/useVocalisStore';
import { cn, formatBytes, formatDuration, sanitizeFilename } from '../utils/format';

interface WorkspaceViewProps {
  onOpenMobileMenu: () => void;
}

export function WorkspaceView({ onOpenMobileMenu }: WorkspaceViewProps) {
  const documents = useVocalisStore((s) => s.documents);
  const activeDocumentId = useVocalisStore((s) => s.activeDocumentId);
  const workspaceMode = useVocalisStore((s) => s.workspaceMode);
  const setWorkspaceMode = useVocalisStore((s) => s.setWorkspaceMode);
  const chapterSidebarOpen = useVocalisStore((s) => s.chapterSidebarOpen);
  const toggleChapterSidebar = useVocalisStore((s) => s.toggleChapterSidebar);
  const setActiveNav = useVocalisStore((s) => s.setActiveNav);

  const selectedVoiceId = useVocalisStore((s) => s.selectedVoiceId);
  const setSelectedVoiceId = useVocalisStore((s) => s.setSelectedVoiceId);
  const synthesisSpeed = useVocalisStore((s) => s.synthesisSpeed);
  const setSynthesisSpeed = useVocalisStore((s) => s.setSynthesisSpeed);
  const exportFormat = useVocalisStore((s) => s.exportFormat);
  const setExportFormat = useVocalisStore((s) => s.setExportFormat);

  const serviceStage = useVocalisStore((s) => s.serviceStage);
  const playerStatus = useVocalisStore((s) => s.playerStatus);
  const activeChunkIndex = useVocalisStore((s) => s.activeChunkIndex);
  const selectedParagraphId = useVocalisStore((s) => s.selectedParagraphId);
  const selectedSentenceId = useVocalisStore((s) => s.selectedSentenceId);
  const activeSpokenSentenceId = useVocalisStore((s) => s.activeSpokenSentenceId);
  const activeSpokenParagraphId = useVocalisStore((s) => s.activeSpokenParagraphId);
  const isGeneratingQueue = useVocalisStore((s) => s.isGeneratingQueue);
  const previewingVoiceId = useVocalisStore((s) => s.previewingVoiceId);
  const selectionClipPlaying = useVocalisStore((s) => s.selectionClipPlaying);
  const settings = useVocalisStore((s) => s.settings);
  const toggleTheme = useVocalisStore((s) => s.toggleTheme);

  const createNewDocument = useVocalisStore((s) => s.createNewDocument);
  const loadSampleAndPlay = useVocalisStore((s) => s.loadSampleAndPlay);
  const updateActiveDocumentText = useVocalisStore((s) => s.updateActiveDocumentText);
  const selectSentence = useVocalisStore((s) => s.selectSentence);
  const generateAndPlay = useVocalisStore((s) => s.generateAndPlay);
  const playFromParagraph = useVocalisStore((s) => s.playFromParagraph);
  const playFromSentence = useVocalisStore((s) => s.playFromSentence);
  const readSelectedText = useVocalisStore((s) => s.readSelectedText);
  const stopSelectionPlayback = useVocalisStore((s) => s.stopSelectionPlayback);
  const seekToChunk = useVocalisStore((s) => s.seekToChunk);
  const previewVoice = useVocalisStore((s) => s.previewVoice);
  const cancelGenerationQueue = useVocalisStore((s) => s.cancelGenerationQueue);
  const addBookmarkAtCurrentPosition = useVocalisStore((s) => s.addBookmarkAtCurrentPosition);
  const jumpToBookmark = useVocalisStore((s) => s.jumpToBookmark);
  const deleteBookmark = useVocalisStore((s) => s.deleteBookmark);
  const setNotice = useVocalisStore((s) => s.setNotice);
  const updateSettings = useVocalisStore((s) => s.updateSettings);
  const synthesizeMissingChunksForExport = useVocalisStore((s) => s.synthesizeMissingChunksForExport);

  const doc = documents.find((d) => d.id === activeDocumentId) ?? documents[0];
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const readerContainerRef = useRef<HTMLDivElement | null>(null);
  const manualScrollUntilRef = useRef<number>(0);

  const [selectedRangeText, setSelectedRangeText] = useState('');
  const [languageFilter, setLanguageFilter] = useState<string>('all');
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [leftDrawerMobileOpen, setLeftDrawerMobileOpen] = useState(false);
  const [rightPanelMobileOpen, setRightPanelMobileOpen] = useState(false);
  const [isQuickDownloading, setIsQuickDownloading] = useState(false);
  const [downloadProgressLabel, setDownloadProgressLabel] = useState('');

  // Undo/Redo local editor history
  const [editDraft, setEditDraft] = useState(doc?.rawText ?? '');
  const [titleDraft, setTitleDraft] = useState(doc?.title ?? '');
  const [undoStack, setUndoStack] = useState<string[]>([]);
  const [redoStack, setRedoStack] = useState<string[]>([]);

  useEffect(() => {
    if (doc) {
      setEditDraft(doc.rawText);
      setTitleDraft(doc.title);
    } else {
      setEditDraft('');
      setTitleDraft('');
    }
    setUndoStack([]);
    setRedoStack([]);
  }, [doc?.id]);

  // Synchronized scroll-follow respecting manual scroll
  useEffect(() => {
    if (!settings.autoScrollFollow || workspaceMode !== 'reader' || playerStatus !== 'playing') return;
    if (Date.now() < manualScrollUntilRef.current) return;
    if (!activeSpokenSentenceId) return;

    const el = document.querySelector(`[data-sentence-id="${activeSpokenSentenceId}"]`);
    if (el && readerContainerRef.current) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [activeSpokenSentenceId, settings.autoScrollFollow, workspaceMode, playerStatus]);

  // Track arbitrary text selection inside reader
  useEffect(() => {
    const onSelectionChange = () => {
      if (workspaceMode !== 'reader') return;
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? '';
      if (text.length >= 2 && readerContainerRef.current && sel?.anchorNode) {
        if (readerContainerRef.current.contains(sel.anchorNode)) {
          setSelectedRangeText(text);
          return;
        }
      }
      setSelectedRangeText('');
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [workspaceMode]);

  const allVoices = getAllVoices();
  const voices = allVoices.filter((v) => {
    if (languageFilter !== 'all' && v.locale !== languageFilter) return false;
    return true;
  });

  const activeVoice = getVoiceById(selectedVoiceId);
  const locales = Array.from(new Set(allVoices.map((v) => v.locale)));

  const handleFileUpload = async (file: File) => {
    try {
      const parsed = await parseUploadedDocument(file);
      createNewDocument(parsed.title, parsed.rawText, parsed.sourceType, parsed.fileName);
      setNotice({
        type: 'success',
        message: `Imported "${parsed.title}" (${parsed.sourceType.toUpperCase()}).`,
      });
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to parse document.',
      });
    }
  };

  const handleEditorChange = (nextText: string) => {
    setUndoStack((prev) => [...prev.slice(-24), editDraft]);
    setRedoStack([]);
    setEditDraft(nextText);
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setRedoStack((r) => [...r, editDraft]);
    setUndoStack((u) => u.slice(0, -1));
    setEditDraft(prev);
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setUndoStack((u) => [...u, editDraft]);
    setRedoStack((r) => r.slice(0, -1));
    setEditDraft(next);
  };

  const commitEditorChanges = () => {
    if (!doc) {
      if (editDraft.trim()) {
        const firstLine = editDraft
          .trim()
          .split(/\r?\n/)[0]
          .replace(/^#+\s*/, '')
          .slice(0, 60)
          .trim();
        createNewDocument(titleDraft.trim() || firstLine || 'Untitled Document', editDraft, 'text');
      }
      return;
    }
    if (editDraft !== doc.rawText || titleDraft !== doc.title) {
      updateActiveDocumentText(editDraft, titleDraft.trim() || doc.title);
      setNotice({
        type: 'info',
        message: 'Document updated. Unchanged audio segments remain cached.',
      });
    }
  };

  const handleCopySelection = async () => {
    if (!selectedRangeText) return;
    await navigator.clipboard?.writeText(selectedRangeText).catch(() => {});
    setNotice({ type: 'info', message: 'Selection copied to clipboard.' });
  };

  const handleClearSelection = () => {
    window.getSelection()?.removeAllRanges();
    setSelectedRangeText('');
  };

  const handleQuickDownload = async () => {
    commitEditorChanges();
    const liveState = useVocalisStore.getState();
    const targetDoc =
      liveState.documents.find((d) => d.id === liveState.activeDocumentId) ?? liveState.documents[0];
    if (!targetDoc || targetDoc.chunks.length === 0) {
      setNotice({ type: 'warning', message: 'Enter or import text before downloading audio.' });
      return;
    }

    setIsQuickDownloading(true);
    setDownloadProgressLabel('Preparing audio…');
    try {
      const indices = targetDoc.chunks.map((c) => c.index);
      const audioMap = await synthesizeMissingChunksForExport(indices, (completed, total) => {
        if (total > 1) {
          setDownloadProgressLabel(
            completed < total ? `Preparing ${completed + 1}/${total}…` : 'Finalizing file…'
          );
        } else {
          setDownloadProgressLabel('Preparing audio…');
        }
      });
      const ordered = indices
        .map((i) => audioMap.get(i))
        .filter(
          (x): x is { pcm: Float32Array; sampleRate: number; mp3Bytes?: Uint8Array } => Boolean(x)
        );

      if (ordered.length === 0) {
        throw new Error('No synthesized audio available to download.');
      }

      const sampleRate = ordered[0].sampleRate;
      let bytes: Uint8Array;
      let mime: string;
      let valid: boolean;

      if (exportFormat === 'mp3') {
        const allHaveNativeMp3 = ordered.every((x) => x.mp3Bytes && x.mp3Bytes.byteLength > 0);
        if (allHaveNativeMp3) {
          setDownloadProgressLabel('Building MP3…');
          bytes = concatMp3Bytes(ordered.map((x) => x.mp3Bytes!));
        } else {
          setDownloadProgressLabel('Encoding MP3…');
          const mergedPcm = concatenatePcmChunks(
            ordered.map((x) => x.pcm),
            sampleRate
          );
          bytes = await encodeMp3BytesAsync(
            mergedPcm,
            sampleRate,
            settings.defaultMp3Bitrate,
            (ratio) => setDownloadProgressLabel(`Encoding MP3 ${Math.round(ratio * 100)}%…`)
          );
        }
        mime = 'audio/mpeg';
        valid = verifyMp3Header(bytes).valid;
      } else {
        setDownloadProgressLabel('Building WAV…');
        const mergedPcm = concatenatePcmChunks(
          ordered.map((x) => x.pcm),
          sampleRate
        );
        bytes = encodeWavBytes(mergedPcm, sampleRate);
        mime = 'audio/wav';
        valid = verifyWavHeader(bytes).valid;
      }

      if (!valid) {
        throw new Error(`Exported ${exportFormat.toUpperCase()} failed header verification.`);
      }

      const filename = `${sanitizeFilename(targetDoc.title)}.${exportFormat}`;
      useVocalisStore.getState().presentDownload(bytes, mime, filename);
      setRightPanelMobileOpen(false);

      setNotice({
        type: 'success',
        message: `${filename} (${formatBytes(bytes.byteLength)}) is ready — tap Save to Files or Save File above.`,
      });
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : 'Audio download failed.',
      });
    } finally {
      setIsQuickDownloading(false);
      setDownloadProgressLabel('');
    }
  };

  const readyChunksCount = doc ? doc.chunks.filter((c) => c.status === 'ready').length : 0;

  const inspectorPanel = (
    <div className="flex flex-col h-full bg-white dark:bg-zinc-950 border-l border-zinc-200 dark:border-zinc-800 overflow-y-auto">
      <div className="px-5 py-4 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between">
        <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Speech Configuration</h2>
        <button
          type="button"
          onClick={() => setRightPanelMobileOpen(false)}
          aria-label="Close synthesis panel"
          className="xl:hidden p-1 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="p-5 space-y-5 flex-1">
        {/* Service Summary */}
        <div className="text-xs space-y-1 pb-4 border-b border-zinc-200 dark:border-zinc-800">
          <div className="flex items-center justify-between">
            <span className="text-zinc-500 dark:text-zinc-400">Voice Engine</span>
            <span className="font-medium text-zinc-900 dark:text-zinc-100">Edge Read Aloud</span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-zinc-500 dark:text-zinc-400">Service Status</span>
            <span
              className={cn(
                'font-medium',
                serviceStage === 'ready'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : serviceStage === 'connecting'
                    ? 'text-amber-600 dark:text-amber-400'
                    : 'text-red-600 dark:text-red-400'
              )}
            >
              {serviceStage === 'ready'
                ? 'Ready'
                : serviceStage === 'connecting'
                  ? 'Connecting…'
                  : 'Unavailable'}
            </span>
          </div>
        </div>

        {/* Language / Locale Filter */}
        {locales.length > 1 && (
          <div className="space-y-1.5">
            <label htmlFor="locale-select" className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Language &amp; Accent
            </label>
            <select
              id="locale-select"
              value={languageFilter}
              onChange={(e) => setLanguageFilter(e.target.value)}
              className="w-full px-3 py-2 text-base sm:text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100"
            >
              <option value="all">All languages ({locales.length})</option>
              {locales.map((loc) => (
                <option key={loc} value={loc}>
                  {loc}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Voice Selector + Preview */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label htmlFor="voice-select" className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
              Neural Voice
            </label>
            <button
              type="button"
              onClick={() => void previewVoice(selectedVoiceId)}
              disabled={previewingVoiceId === selectedVoiceId}
              className="inline-flex items-center gap-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline whitespace-nowrap"
            >
              {previewingVoiceId === selectedVoiceId ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Volume2 className="h-3 w-3" />
              )}
              Preview
            </button>
          </div>
          <select
            id="voice-select"
            value={selectedVoiceId}
            onChange={(e) => setSelectedVoiceId(e.target.value)}
            className="w-full px-3 py-2 text-base sm:text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100"
          >
            {voices.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name} — {v.accent} {v.gender}
              </option>
            ))}
          </select>
          {activeVoice && (
            <p className="text-xs text-zinc-500 dark:text-zinc-400 leading-relaxed">
              {activeVoice.accent} · {activeVoice.gender}. {activeVoice.description}
            </p>
          )}
        </div>

        {/* Speaking Pace */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="synth-speed" className="font-medium text-zinc-700 dark:text-zinc-300">
              Speaking Pace
            </label>
            <span className="font-mono tabular-nums text-zinc-600 dark:text-zinc-400">
              {synthesisSpeed.toFixed(2)}x
            </span>
          </div>
          <input
            id="synth-speed"
            type="range"
            min={0.7}
            max={1.5}
            step={0.05}
            value={synthesisSpeed}
            onChange={(e) => setSynthesisSpeed(Number(e.target.value))}
            className="w-full h-1.5 accent-indigo-600 cursor-pointer"
          />
          <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
            Playback speed (0.5x–3.0x) adjusts live in the player bar without regenerating audio.
          </p>
        </div>

        {/* Default Export Format */}
        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
            Output Format
          </span>
          <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-zinc-100 dark:bg-zinc-900">
            <button
              type="button"
              onClick={() => setExportFormat('mp3')}
              className={cn(
                'py-1.5 text-xs font-medium rounded-md transition-colors',
                exportFormat === 'mp3'
                  ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
              )}
            >
              MP3 ({settings.defaultMp3Bitrate} kbps)
            </button>
            <button
              type="button"
              onClick={() => setExportFormat('wav')}
              className={cn(
                'py-1.5 text-xs font-medium rounded-md transition-colors',
                exportFormat === 'wav'
                  ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                  : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
              )}
            >
              WAV (PCM 16-bit)
            </button>
          </div>
        </div>

        {/* Primary & Secondary Actions */}
        <div className="pt-2 space-y-2.5">
          <button
            type="button"
            onClick={() => {
              commitEditorChanges();
              void generateAndPlay({ playImmediately: true });
              setRightPanelMobileOpen(false);
            }}
            className="w-full flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition-colors whitespace-nowrap"
          >
            <Play className="h-4 w-4 fill-current" aria-hidden="true" />
            Generate &amp; Play
          </button>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => {
                commitEditorChanges();
                void generateAndPlay({ playImmediately: false });
              }}
              className="px-2.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-900 transition-colors whitespace-nowrap"
            >
              Generate Only
            </button>
            <button
              type="button"
              onClick={() => setActiveNav('comparison')}
              className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-900 transition-colors whitespace-nowrap"
            >
              <GitCompare className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              3-Voice Lab
            </button>
          </div>

          <button
            type="button"
            disabled={isQuickDownloading}
            onClick={() => void handleQuickDownload()}
            className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold rounded-lg border border-indigo-200 dark:border-indigo-900 bg-indigo-50/70 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100/80 dark:hover:bg-indigo-950/70 disabled:opacity-60 transition-colors whitespace-nowrap"
          >
            {isQuickDownloading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
                {downloadProgressLabel || `Preparing ${exportFormat.toUpperCase()}…`}
              </>
            ) : (
              <>
                <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Download {exportFormat.toUpperCase()} Audio
              </>
            )}
          </button>

          {isGeneratingQueue && (
            <button
              type="button"
              onClick={cancelGenerationQueue}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 rounded-lg transition-colors"
            >
              <Square className="h-3 w-3" aria-hidden="true" />
              Stop Background Generation
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div
      className="flex flex-col flex-1 min-h-0 overflow-hidden"
      onDragOver={(e) => {
        e.preventDefault();
        setIsDraggingFile(true);
      }}
      onDragLeave={() => setIsDraggingFile(false)}
      onDrop={(e) => {
        e.preventDefault();
        setIsDraggingFile(false);
        const file = e.dataTransfer.files?.[0];
        if (file) void handleFileUpload(file);
      }}
    >
      {/* Top Studio Header */}
      <header className="h-14 shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 px-3 sm:px-4 flex items-center justify-between gap-2 sm:gap-4">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onOpenMobileMenu}
            aria-label="Open navigation menu"
            className="lg:hidden p-1.5 rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 shrink-0"
          >
            <Menu className="h-5 w-5" />
          </button>
          {doc && (
            <button
              type="button"
              onClick={() => {
                if (typeof window !== 'undefined' && window.innerWidth < 1024) {
                  setLeftDrawerMobileOpen((prev) => !prev);
                } else {
                  toggleChapterSidebar();
                }
              }}
              aria-label="Toggle chapters and bookmarks"
              title="Chapters & Bookmarks"
              className="relative inline-flex items-center gap-1 px-1.5 py-1.5 rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 shrink-0"
            >
              <ListTree className="h-4 w-4" />
              {doc.chapters.length > 1 && (
                <span className="text-[10px] font-semibold tabular-nums text-indigo-600 dark:text-indigo-400">
                  {doc.chapters.length}
                </span>
              )}
            </button>
          )}
          <h1 className="hidden sm:block text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
            {doc ? doc.title : 'New Listening Session'}
          </h1>
          {doc && (
            <span className="hidden md:inline text-xs text-zinc-500 dark:text-zinc-400 tabular-nums whitespace-nowrap shrink-0">
              · {doc.wordCount.toLocaleString()} words · ~{formatDuration(doc.estimatedDurationSec)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 sm:gap-2 shrink-0">
          {/* Reader / Editor Segmented Toggle */}
          {doc && (
            <div className="flex items-center p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => {
                  commitEditorChanges();
                  setWorkspaceMode('reader');
                }}
                className={cn(
                  'inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap',
                  workspaceMode === 'reader'
                    ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
                )}
              >
                <BookOpen className="hidden sm:inline h-3.5 w-3.5" aria-hidden="true" />
                Reader
              </button>
              <button
                type="button"
                onClick={() => setWorkspaceMode('editor')}
                className={cn(
                  'inline-flex items-center gap-1 px-2 sm:px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap',
                  workspaceMode === 'editor'
                    ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
                )}
              >
                <FileEdit className="hidden sm:inline h-3.5 w-3.5" aria-hidden="true" />
                <span>Edit<span className="hidden sm:inline"> Text</span></span>
              </button>
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.epub,.docx,.txt,.md,.markdown,.html,.htm"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void handleFileUpload(file);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            aria-label="Import document"
            className="inline-flex items-center gap-1.5 px-2 sm:px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-900 transition-colors whitespace-nowrap"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Import</span>
          </button>

          {doc && (
            <button
              type="button"
              onClick={() => addBookmarkAtCurrentPosition()}
              aria-label="Bookmark current position"
              title="Bookmark current reading position"
              className="inline-flex items-center justify-center p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 shrink-0"
            >
              <BookmarkPlus className="h-4 w-4" />
            </button>
          )}

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={settings.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 shrink-0"
          >
            {settings.theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>

          <button
            type="button"
            onClick={() => setRightPanelMobileOpen(true)}
            aria-label="Open speech configuration"
            className="xl:hidden inline-flex items-center gap-1 px-2 sm:px-3 py-1.5 text-xs font-medium rounded-lg bg-indigo-600 text-white whitespace-nowrap shrink-0"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>Voice</span>
          </button>
        </div>
      </header>

      {/* Main 3-Pane Studio Body */}
      <div className="flex flex-1 min-h-0 overflow-hidden relative">
        {/* Drag-and-drop Overlay */}
        {isDraggingFile && (
          <div className="absolute inset-0 z-40 bg-indigo-600/10 backdrop-blur-[2px] border-2 border-dashed border-indigo-600 m-3 rounded-xl flex items-center justify-center pointer-events-none">
            <div className="bg-white dark:bg-zinc-900 px-6 py-4 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-lg text-center">
              <Upload className="h-6 w-6 text-indigo-600 mx-auto mb-2" />
              <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Drop document to import
              </div>
              <div className="text-xs text-zinc-500 mt-1">PDF, EPUB, DOCX, Markdown, HTML, TXT</div>
            </div>
          </div>
        )}

        {/* Left Collapsible Chapter & Bookmark Sidebar (Desktop >= lg) */}
        {doc && chapterSidebarOpen && (
          <aside className="hidden lg:flex w-56 shrink-0 flex-col border-r border-zinc-200 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/60 overflow-y-auto p-4 space-y-6">
            <div>
              <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400 mb-2">
                Chapters &amp; Sections ({doc.chapters.length})
              </div>
              <div className="space-y-0.5">
                {(() => {
                  const minLevel = Math.min(...doc.chapters.map((c) => c.level ?? 1));
                  return doc.chapters.map((ch) => {
                    const firstParaId = ch.paragraphIds[0];
                    const isCurrent = doc.chunks[activeChunkIndex]?.chapterId === ch.id;
                    const depth = Math.max(0, Math.min(4, (ch.level ?? 1) - minLevel));
                    const indentClass =
                      depth === 0
                        ? 'pl-2.5'
                        : depth === 1
                          ? 'pl-5'
                          : depth === 2
                            ? 'pl-7'
                            : depth === 3
                              ? 'pl-9'
                              : 'pl-11';
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        onClick={() => {
                          if (firstParaId) void playFromParagraph(firstParaId);
                        }}
                        className={cn(
                          'w-full text-left pr-2.5 py-1.5 rounded-md transition-colors relative',
                          indentClass,
                          depth === 0 ? 'text-xs font-medium' : depth === 1 ? 'text-xs' : 'text-[11px]',
                          isCurrent
                            ? 'bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 font-medium border border-zinc-200 dark:border-zinc-800'
                            : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100'
                        )}
                      >
                        {depth > 0 && (
                          <span
                            aria-hidden="true"
                            className="absolute top-1.5 bottom-1.5 w-px bg-zinc-200 dark:bg-zinc-800"
                            style={{ left: `${depth * 10 + 4}px` }}
                          />
                        )}
                        <span className="line-clamp-2 leading-snug">{ch.title}</span>
                      </button>
                    );
                  });
                })()}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                  Bookmarks ({doc.bookmarks.length})
                </span>
                <button
                  type="button"
                  onClick={() => addBookmarkAtCurrentPosition()}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                >
                  <BookmarkPlus className="h-3 w-3" />
                  Add
                </button>
              </div>
              {doc.bookmarks.length === 0 ? (
                <p className="text-xs text-zinc-500 dark:text-zinc-500">
                  Click Add or the bookmark icon in the top bar to save your place.
                </p>
              ) : (
                <div className="space-y-1">
                  {doc.bookmarks.map((bm) => (
                    <div
                      key={bm.id}
                      className="group flex items-start justify-between gap-1 px-2 py-1.5 rounded-md hover:bg-zinc-100 dark:hover:bg-zinc-900"
                    >
                      <button
                        type="button"
                        onClick={() => jumpToBookmark(bm)}
                        className="text-left text-xs text-zinc-700 dark:text-zinc-300 hover:text-indigo-600 dark:hover:text-indigo-400 line-clamp-2 flex items-start gap-1.5 flex-1 min-w-0"
                      >
                        <Bookmark className="h-3 w-3 mt-0.5 shrink-0 text-indigo-600 fill-indigo-600/20" />
                        <span className="leading-snug">{bm.label}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => deleteBookmark(bm.id)}
                        aria-label={`Delete bookmark ${bm.label}`}
                        className="opacity-0 group-hover:opacity-100 p-0.5 text-zinc-400 hover:text-red-500 shrink-0"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        )}

        {/* Left Chapters & Bookmarks Slide-Over Drawer (Mobile Portrait & Landscape < lg) */}
        {doc && leftDrawerMobileOpen && (
          <div className="fixed inset-0 z-50 lg:hidden flex">
            <div
              className="fixed inset-0 bg-zinc-950/40"
              onClick={() => setLeftDrawerMobileOpen(false)}
              aria-hidden="true"
            />
            <aside
              role="dialog"
              aria-label="Chapters and bookmarks"
              className="relative w-72 max-w-[85vw] h-full z-10 shadow-xl bg-white dark:bg-zinc-950 border-r border-zinc-200 dark:border-zinc-800 flex flex-col"
            >
              <div className="px-4 py-3.5 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between shrink-0">
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  Chapters &amp; Bookmarks
                </h2>
                <button
                  type="button"
                  onClick={() => setLeftDrawerMobileOpen(false)}
                  aria-label="Close chapters and bookmarks"
                  className="p-1 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-4 space-y-6">
                <div>
                  <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400 mb-2">
                    Chapters &amp; Sections ({doc.chapters.length})
                  </div>
                  <div className="space-y-0.5">
                    {(() => {
                      const minLevel = Math.min(...doc.chapters.map((c) => c.level ?? 1));
                      return doc.chapters.map((ch) => {
                        const firstParaId = ch.paragraphIds[0];
                        const isCurrent = doc.chunks[activeChunkIndex]?.chapterId === ch.id;
                        const depth = Math.max(0, Math.min(4, (ch.level ?? 1) - minLevel));
                        const indentClass =
                          depth === 0
                            ? 'pl-2.5'
                            : depth === 1
                              ? 'pl-5'
                              : depth === 2
                                ? 'pl-7'
                                : depth === 3
                                  ? 'pl-9'
                                  : 'pl-11';
                        return (
                          <button
                            key={ch.id}
                            type="button"
                            onClick={() => {
                              if (firstParaId) void playFromParagraph(firstParaId);
                              setLeftDrawerMobileOpen(false);
                            }}
                            className={cn(
                              'w-full text-left pr-2.5 py-2 rounded-md transition-colors relative',
                              indentClass,
                              depth === 0 ? 'text-xs font-medium' : depth === 1 ? 'text-xs' : 'text-[11px]',
                              isCurrent
                                ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 font-medium border border-indigo-200 dark:border-indigo-900'
                                : 'text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-900'
                            )}
                          >
                            {depth > 0 && (
                              <span
                                aria-hidden="true"
                                className="absolute top-2 bottom-2 w-px bg-zinc-200 dark:bg-zinc-800"
                                style={{ left: `${depth * 10 + 4}px` }}
                              />
                            )}
                            <span className="line-clamp-2 leading-snug">{ch.title}</span>
                          </button>
                        );
                      });
                    })()}
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                      Bookmarks ({doc.bookmarks.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => addBookmarkAtCurrentPosition()}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/60"
                    >
                      <BookmarkPlus className="h-3 w-3" />
                      Add Bookmark
                    </button>
                  </div>
                  {doc.bookmarks.length === 0 ? (
                    <p className="text-xs text-zinc-500 dark:text-zinc-500">
                      Tap &ldquo;Add Bookmark&rdquo; or the bookmark icon in the top bar to save your place.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {doc.bookmarks.map((bm) => (
                        <div
                          key={bm.id}
                          className="flex items-start justify-between gap-2 px-2 py-2 rounded-md bg-zinc-50 dark:bg-zinc-900/70"
                        >
                          <button
                            type="button"
                            onClick={() => {
                              jumpToBookmark(bm);
                              setLeftDrawerMobileOpen(false);
                            }}
                            className="text-left text-xs text-zinc-800 dark:text-zinc-200 hover:text-indigo-600 dark:hover:text-indigo-400 line-clamp-2 flex items-start gap-1.5 flex-1 min-w-0"
                          >
                            <Bookmark className="h-3.5 w-3.5 mt-0.5 shrink-0 text-indigo-600 fill-indigo-600/20" />
                            <span className="leading-snug">{bm.label}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => deleteBookmark(bm.id)}
                            aria-label={`Delete bookmark ${bm.label}`}
                            className="p-1 text-zinc-400 hover:text-red-500 shrink-0"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </aside>
          </div>
        )}

        {/* Center Document Canvas + Timeline */}
        <div className="flex-1 flex flex-col min-w-0 min-h-0 bg-zinc-50 dark:bg-zinc-950">
          {/* Interactive Document Segment Timeline */}
          {doc && doc.chunks.length > 0 && (
            <div className="shrink-0 px-4 sm:px-5 py-2.5 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/90">
              <div className="flex items-center justify-between gap-3 mb-1.5">
                <div className="flex items-center gap-2 text-[11px] text-zinc-500 dark:text-zinc-400 min-w-0">
                  <span className="font-medium text-zinc-700 dark:text-zinc-300 whitespace-nowrap">
                    Timeline
                  </span>
                  <span className="tabular-nums whitespace-nowrap">
                    · {readyChunksCount}/{doc.chunks.length} segments ready
                  </span>
                  <span className="hidden 2xl:inline text-zinc-400 whitespace-nowrap">
                    · Click any segment to jump &amp; reprioritize
                  </span>
                </div>
                <div className="hidden sm:flex items-center gap-3 text-[11px] text-zinc-500 dark:text-zinc-400 shrink-0 whitespace-nowrap">
                  <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-xs bg-emerald-500 inline-block" /> Ready
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-xs bg-indigo-500 inline-block" /> Generating
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="w-2 h-2 rounded-xs bg-zinc-300 dark:bg-zinc-700 inline-block" /> Pending
                  </span>
                </div>
              </div>

              <div
                role="group"
                aria-label="Document audio segments timeline"
                className="flex items-center gap-0.5 h-2.5 w-full"
              >
                {doc.chunks.map((chunk) => {
                  const isCurrent = chunk.index === activeChunkIndex;
                  const colorClass =
                    chunk.status === 'ready'
                      ? isCurrent
                        ? 'bg-indigo-600'
                        : 'bg-emerald-500/80 hover:bg-emerald-500'
                      : chunk.status === 'generating'
                        ? 'bg-indigo-400 animate-pulse'
                        : chunk.status === 'failed'
                          ? 'bg-red-500'
                          : isCurrent
                            ? 'bg-amber-500'
                            : 'bg-zinc-200 dark:bg-zinc-800 hover:bg-zinc-300 dark:hover:bg-zinc-700';

                  return (
                    <button
                      key={chunk.id}
                      type="button"
                      onClick={() => void seekToChunk(chunk.index, 0)}
                      aria-label={`Jump to segment ${chunk.index + 1} (${chunk.status})`}
                      title={`Segment ${chunk.index + 1} · ${chunk.status} · ${
                        chunk.actualDurationSec
                          ? `${chunk.actualDurationSec.toFixed(1)}s`
                          : `~${chunk.estimatedDurationSec.toFixed(1)}s est.`
                      }`}
                      className={cn(
                        'h-full rounded-[2px] transition-colors cursor-pointer min-w-[4px]',
                        colorClass
                      )}
                      style={{ flexGrow: Math.max(1, Math.round(chunk.estimatedDurationSec)) }}
                    />
                  );
                })}
              </div>
            </div>
          )}

          {/* Floating Contextual Bar when User Selects Arbitrary Text */}
          {(selectedRangeText || selectionClipPlaying) && workspaceMode === 'reader' && (
            <div className="shrink-0 px-5 py-2 bg-indigo-50 dark:bg-indigo-950/50 border-b border-indigo-200 dark:border-indigo-900 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-indigo-900 dark:text-indigo-200 truncate max-w-xl">
                {selectionClipPlaying
                  ? 'Reading selected passage…'
                  : `Selected ${selectedRangeText.split(/\s+/).length} words`}
              </div>
              <div className="flex items-center gap-2">
                {selectionClipPlaying ? (
                  <button
                    type="button"
                    onClick={stopSelectionPlayback}
                    className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded-md bg-indigo-600 text-white hover:bg-indigo-700"
                  >
                    <Square className="h-3 w-3" />
                    Stop Selection
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void readSelectedText(selectedRangeText)}
                    className="inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium rounded-md bg-indigo-600 text-white hover:bg-indigo-700"
                  >
                    <Play className="h-3 w-3 fill-current" />
                    Read selection
                  </button>
                )}
                {selectedRangeText && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCopySelection()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border border-indigo-300 dark:border-indigo-800 text-indigo-800 dark:text-indigo-200 hover:bg-indigo-100 dark:hover:bg-indigo-900/50"
                    >
                      <Copy className="h-3 w-3" />
                      Copy
                    </button>
                    <button
                      type="button"
                      onClick={handleClearSelection}
                      className="px-2 py-1 text-xs text-indigo-700 dark:text-indigo-300 hover:underline"
                    >
                      Clear
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {/* Reader or Editor Viewport */}
          {doc && workspaceMode === 'reader' ? (
            <div
              ref={readerContainerRef}
              onWheel={() => {
                // Respect manual scroll for 6 seconds before re-engaging auto-follow
                manualScrollUntilRef.current = Date.now() + 6000;
              }}
              onTouchMove={() => {
                manualScrollUntilRef.current = Date.now() + 6000;
              }}
              className="flex-1 overflow-y-auto px-5 sm:px-10 py-8"
            >
              <article
                className={cn(
                  'mx-auto',
                  settings.fontFamily === 'serif' ? 'font-serif' : 'font-sans'
                )}
                style={{
                  maxWidth: `${settings.maxWidthCh}ch`,
                  fontSize: `${settings.fontSizePx}px`,
                  lineHeight: settings.lineHeight,
                }}
              >
                {/* Reading Helper Bar */}
                <div className="font-sans flex flex-wrap items-center justify-between gap-2 pb-6 mb-6 border-b border-zinc-200 dark:border-zinc-800 text-xs text-zinc-500 dark:text-zinc-400">
                  <div className="flex flex-wrap items-center gap-2">
                    <span>
                      Click any sentence to select · Hover any paragraph to <strong className="font-medium text-zinc-700 dark:text-zinc-300">Play from here</strong> · Highlight text to read selection
                    </span>
                    {selectedSentenceId && (
                      <button
                        type="button"
                        onClick={() => void playFromSentence(selectedSentenceId)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md bg-indigo-600 text-white hover:bg-indigo-700 transition-colors whitespace-nowrap"
                      >
                        <Play className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                        Play from selected sentence
                      </button>
                    )}
                  </div>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={settings.autoScrollFollow}
                      onChange={(e) => updateSettings({ autoScrollFollow: e.target.checked })}
                      className="accent-indigo-600 rounded"
                    />
                    Auto-follow
                  </label>
                </div>

                {/* Interactive Paragraphs & Sentences */}
                <div className="space-y-5">
                  {doc.paragraphs.map((para) => {
                    const isSpokenPara = para.id === activeSpokenParagraphId && playerStatus === 'playing';
                    const isSelectedPara = para.id === selectedParagraphId;
                    const isHeading = para.type === 'heading';
                    const paraSentences = para.sentenceIds
                      .map((sid) => doc.sentences.find((s) => s.id === sid))
                      .filter(Boolean);

                    return (
                      <div
                        key={para.id}
                        data-paragraph-id={para.id}
                        className={cn(
                          'group relative rounded-lg px-3.5 py-2.5 -mx-3.5 transition-colors',
                          isSpokenPara
                            ? 'bg-indigo-50/70 dark:bg-indigo-950/30'
                            : 'hover:bg-zinc-100/80 dark:hover:bg-zinc-900/60'
                        )}
                      >
                        {/* Unobtrusive "Play from here" action on hover, focus, or selection */}
                        <div className="font-sans flex items-center justify-between mb-1">
                          <span className="text-[11px] text-zinc-400 dark:text-zinc-500 tabular-nums">
                            {isHeading
                              ? (para.headingLevel ?? 2) <= 2
                                ? 'Section'
                                : 'Subsection'
                              : `¶ ${para.index + 1}`}
                          </span>
                          <button
                            type="button"
                            data-play-from-paragraph={para.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              void playFromParagraph(para.id);
                            }}
                            className={cn(
                              'inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-md text-indigo-700 dark:text-indigo-300 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 hover:border-indigo-400 transition-opacity whitespace-nowrap',
                              isSelectedPara
                                ? 'opacity-100'
                                : 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100'
                            )}
                          >
                            <Play className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
                            Play from here
                          </button>
                        </div>

                        <div
                          className={cn(
                            isHeading &&
                              ((para.headingLevel ?? 2) === 1
                                ? 'font-sans font-bold tracking-tight text-zinc-900 dark:text-zinc-50 text-2xl sm:text-3xl leading-tight'
                                : (para.headingLevel ?? 2) === 2
                                  ? 'font-sans font-semibold tracking-tight text-zinc-900 dark:text-zinc-50 text-xl sm:text-2xl leading-snug'
                                  : (para.headingLevel ?? 2) === 3
                                    ? 'font-sans font-semibold tracking-tight text-zinc-900 dark:text-zinc-100 text-lg sm:text-xl leading-snug'
                                    : 'font-sans font-semibold text-zinc-800 dark:text-zinc-200 text-base sm:text-lg leading-snug'),
                            para.type === 'quote' && 'italic text-zinc-700 dark:text-zinc-300 pl-4 border-l border-zinc-300 dark:border-zinc-700',
                            !isHeading && 'text-zinc-800 dark:text-zinc-200'
                          )}
                        >
                          {paraSentences.map((sent) => {
                            if (!sent) return null;
                            const isSpoken = sent.id === activeSpokenSentenceId && (playerStatus === 'playing' || playerStatus === 'buffering');
                            const isSelected = sent.id === selectedSentenceId;
                            return (
                              <span
                                key={sent.id}
                                data-sentence-id={sent.id}
                                role="button"
                                tabIndex={0}
                                onClick={() => selectSentence(sent.id, para.id)}
                                onDoubleClick={() => void playFromSentence(sent.id)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void playFromSentence(sent.id);
                                  }
                                }}
                                className={cn(
                                  'cursor-pointer rounded-xs px-0.5 transition-colors',
                                  isSpoken
                                    ? 'bg-indigo-200/75 dark:bg-indigo-500/35 text-zinc-950 dark:text-white'
                                    : isSelected
                                      ? 'bg-zinc-200/80 dark:bg-zinc-800 underline decoration-indigo-500/60 decoration-2 underline-offset-4'
                                      : 'hover:bg-zinc-200/50 dark:hover:bg-zinc-800/50'
                                )}
                              >
                                {sent.text}{' '}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </article>
            </div>
          ) : (
            /* Editor / Blank Start Mode */
            <div className="flex-1 flex flex-col min-h-0 p-5 sm:p-8 max-w-4xl w-full mx-auto">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                <input
                  type="text"
                  aria-label="Document title"
                  value={titleDraft}
                  onChange={(e) => setTitleDraft(e.target.value)}
                  onBlur={commitEditorChanges}
                  placeholder="Untitled Document"
                  className="text-lg font-semibold bg-transparent border-b border-transparent focus:border-indigo-500 focus:outline-none text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 flex-1 min-w-[200px]"
                />
                <div className="flex items-center gap-2 text-xs">
                  <button
                    type="button"
                    onClick={handleUndo}
                    disabled={undoStack.length === 0}
                    className="px-2.5 py-1 rounded-md border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 disabled:opacity-40"
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    onClick={handleRedo}
                    disabled={redoStack.length === 0}
                    className="px-2.5 py-1 rounded-md border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 disabled:opacity-40"
                  >
                    Redo
                  </button>
                  {!doc && !editDraft.trim() && (
                    <button
                      type="button"
                      onClick={() => void loadSampleAndPlay()}
                      className="inline-flex items-center gap-1.5 px-3 py-1 font-medium rounded-md border border-indigo-200 dark:border-indigo-900 bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition-colors whitespace-nowrap"
                    >
                      <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      Try a Sample
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!editDraft.trim()}
                    onClick={() => {
                      commitEditorChanges();
                      setWorkspaceMode('reader');
                    }}
                    className="px-3 py-1 font-medium rounded-md bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40"
                  >
                    {doc ? 'Apply & Open Reader' : 'Open in Reader'}
                  </button>
                </div>
              </div>

              <textarea
                aria-label="Document text editor"
                value={editDraft}
                onChange={(e) => handleEditorChange(e.target.value)}
                onBlur={commitEditorChanges}
                placeholder="Paste or type your text here, or drop a PDF, EPUB, DOCX, Markdown, HTML, or TXT file anywhere on this page…"
                className="flex-1 w-full p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-base sm:text-sm leading-relaxed text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 resize-none font-sans"
              />

              <div className="flex flex-wrap items-center justify-between gap-2 pt-3 text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
                <span>
                  {editDraft.trim().split(/\s+/).filter(Boolean).length.toLocaleString()} words ·{' '}
                  {editDraft.length.toLocaleString()} characters
                </span>
                <span>
                  {doc
                    ? 'Editing invalidates only modified paragraphs; untouched audio chunks stay cached.'
                    : 'Use #, ##, ###, #### headings for chapters and subsections, or click Import above.'}
                </span>
              </div>

              {!doc && (
                <p className="mt-2.5 flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                  <span>
                    Private by design — your documents stay locally in your browser; text is sent only to synthesize speech and is never stored on a server.
                  </span>
                </p>
              )}
            </div>
          )}
        </div>

        {/* Right Synthesis Configuration Panel (Desktop) */}
        <aside className="hidden xl:block w-80 shrink-0 h-full">{inspectorPanel}</aside>

        {/* Right Panel Drawer (Tablet/Mobile) */}
        {rightPanelMobileOpen && (
          <div className="fixed inset-0 z-50 xl:hidden flex justify-end">
            <div
              className="fixed inset-0 bg-zinc-950/40"
              onClick={() => setRightPanelMobileOpen(false)}
              aria-hidden="true"
            />
            <aside className="relative w-80 max-w-[88vw] h-full z-10 shadow-xl">
              {inspectorPanel}
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}
