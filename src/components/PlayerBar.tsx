import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  SkipBack,
  SkipForward,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useVocalisStore } from '../store/useVocalisStore';
import { formatDuration } from '../utils/format';

const SPEED_PRESETS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];

export function PlayerBar() {
  const documents = useVocalisStore((s) => s.documents);
  const activeDocumentId = useVocalisStore((s) => s.activeDocumentId);
  const playerStatus = useVocalisStore((s) => s.playerStatus);
  const activeChunkIndex = useVocalisStore((s) => s.activeChunkIndex);
  const chunkOffsetSec = useVocalisStore((s) => s.chunkOffsetSec);
  const chunkDurationSec = useVocalisStore((s) => s.chunkDurationSec);
  const playbackRate = useVocalisStore((s) => s.playbackRate);
  const volume = useVocalisStore((s) => s.volume);
  const isGeneratingQueue = useVocalisStore((s) => s.isGeneratingQueue);
  const serviceStage = useVocalisStore((s) => s.serviceStage);
  const selectionClipPlaying = useVocalisStore((s) => s.selectionClipPlaying);

  const togglePlayPause = useVocalisStore((s) => s.togglePlayPause);
  const stopPlayback = useVocalisStore((s) => s.stopPlayback);
  const skipSentence = useVocalisStore((s) => s.skipSentence);
  const skipParagraph = useVocalisStore((s) => s.skipParagraph);
  const skipSeconds = useVocalisStore((s) => s.skipSeconds);
  const seekToChunk = useVocalisStore((s) => s.seekToChunk);
  const setPlaybackRate = useVocalisStore((s) => s.setPlaybackRate);
  const setVolume = useVocalisStore((s) => s.setVolume);

  const doc = documents.find((d) => d.id === activeDocumentId) ?? documents[0];
  if (!doc) return null;

  const readyCount = doc.chunks.filter((c) => c.status === 'ready').length;
  const totalChunks = doc.chunks.length;

  // Compute cumulative elapsed time across chunks
  let elapsedTotalSec = chunkOffsetSec;
  let docTotalSec = 0;
  for (let i = 0; i < doc.chunks.length; i++) {
    const d = doc.chunks[i].actualDurationSec ?? doc.chunks[i].estimatedDurationSec;
    if (i < activeChunkIndex) elapsedTotalSec += d;
    docTotalSec += d;
  }

  const isConnecting = serviceStage === 'connecting';
  const isPlaying = playerStatus === 'playing';
  const isBuffering = playerStatus === 'buffering';

  const statusText = isConnecting
    ? 'Connecting to Edge Read Aloud…'
    : selectionClipPlaying
      ? 'Playing selected passage'
      : isBuffering
        ? `Preparing segment ${activeChunkIndex + 1} of ${totalChunks}…`
        : isPlaying
          ? isGeneratingQueue
            ? `Playing segment ${activeChunkIndex + 1} of ${totalChunks} · Buffering ahead`
            : `Playing segment ${activeChunkIndex + 1} of ${totalChunks}`
          : playerStatus === 'paused'
            ? `Paused at segment ${activeChunkIndex + 1} of ${totalChunks}`
            : readyCount > 0
              ? `${readyCount} of ${totalChunks} segments ready`
              : 'Ready to play';

  const handleTimelineScrub = (pct: number) => {
    if (doc.chunks.length === 0) return;
    const targetSec = pct * docTotalSec;
    let acc = 0;
    for (let i = 0; i < doc.chunks.length; i++) {
      const dur = doc.chunks[i].actualDurationSec ?? doc.chunks[i].estimatedDurationSec;
      if (acc + dur >= targetSec || i === doc.chunks.length - 1) {
        const localOffset = Math.max(0, targetSec - acc);
        void seekToChunk(i, localOffset);
        return;
      }
      acc += dur;
    }
  };

  const progressPct = docTotalSec > 0 ? Math.min(100, (elapsedTotalSec / docTotalSec) * 100) : 0;

  return (
    <footer
      aria-label="Audio playback controls"
      className="shrink-0 border-t border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 px-3 sm:px-4 pt-2.5 pb-[calc(0.625rem+env(safe-area-inset-bottom))]"
    >
      <div className="max-w-[1440px] mx-auto flex flex-col gap-2">
        {/* Progress & Seek Scrubber */}
        <div className="flex items-center gap-3">
          <span className="text-[11px] font-mono tabular-nums text-zinc-500 dark:text-zinc-400 w-10 text-right shrink-0">
            {formatDuration(elapsedTotalSec)}
          </span>
          <div className="relative flex-1 flex items-center">
            <input
              type="range"
              aria-label="Seek document audio position"
              min={0}
              max={1000}
              value={Math.round(progressPct * 10)}
              onChange={(e) => handleTimelineScrub(Number(e.target.value) / 1000)}
              className="w-full h-1.5 accent-indigo-600 cursor-pointer bg-zinc-200 dark:bg-zinc-800 rounded-lg"
            />
          </div>
          <span className="text-[11px] font-mono tabular-nums text-zinc-500 dark:text-zinc-400 w-12 shrink-0">
            {readyCount < totalChunks ? `~${formatDuration(docTotalSec)}` : formatDuration(docTotalSec)}
          </span>
        </div>

        {/* Main Transport Row */}
        <div className="flex items-center justify-between gap-2 sm:gap-3">
          {/* Left: Playback Status */}
          <div className="min-w-0 flex-1 hidden sm:block">
            <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100 truncate">
              {statusText}
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums truncate">
              {chunkDurationSec > 0
                ? `Segment ${activeChunkIndex + 1}/${totalChunks} · ${formatDuration(chunkOffsetSec)} / ${formatDuration(chunkDurationSec)}`
                : doc.title}
            </div>
          </div>

          {/* Center: Transport Controls */}
          <div className="flex items-center gap-0.5 sm:gap-1">
            <button
              type="button"
              onClick={() => void skipParagraph(-1)}
              aria-label="Previous paragraph"
              title="Previous paragraph"
              className="hidden sm:inline-flex p-2 rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
            >
              <SkipBack className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => void skipSentence(-1)}
              aria-label="Previous sentence"
              title="Previous sentence (Up arrow)"
              className="p-2 rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => skipSeconds(-10)}
              aria-label="Skip backward 10 seconds"
              title="Back 10s (Left arrow)"
              className="p-2 rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => void togglePlayPause()}
              aria-label={isPlaying ? 'Pause playback' : 'Play audio'}
              className="flex items-center justify-center h-9 w-9 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white transition-colors mx-1 shrink-0"
            >
              {isBuffering || isConnecting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : isPlaying ? (
                <Pause className="h-4 w-4" />
              ) : (
                <Play className="h-4 w-4 ml-0.5" />
              )}
            </button>

            <button
              type="button"
              onClick={stopPlayback}
              aria-label="Stop playback"
              title="Stop"
              className="p-2 rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
            >
              <Square className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => skipSeconds(10)}
              aria-label="Skip forward 10 seconds"
              title="Forward 10s (Right arrow)"
              className="p-2 rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
            >
              <RotateCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void skipSentence(1)}
              aria-label="Next sentence"
              title="Next sentence (Down arrow)"
              className="p-2 rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => void skipParagraph(1)}
              aria-label="Next paragraph"
              title="Next paragraph"
              className="hidden sm:inline-flex p-2 rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100 transition-colors"
            >
              <SkipForward className="h-4 w-4" />
            </button>
          </div>

          {/* Right: Independent Playback Rate & Volume */}
          <div className="flex items-center gap-3 shrink-0">
            <label className="flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-400">
              <span className="sr-only">Playback speed</span>
              <select
                aria-label="Playback speed"
                value={playbackRate}
                onChange={(e) => setPlaybackRate(Number(e.target.value))}
                className="px-2 py-1 text-base sm:text-xs font-mono tabular-nums rounded-md border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100"
              >
                {SPEED_PRESETS.map((rate) => (
                  <option key={rate} value={rate}>
                    {rate.toFixed(rate % 1 === 0 ? 1 : 2)}x
                  </option>
                ))}
              </select>
            </label>

            <div className="hidden md:flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setVolume(volume > 0 ? 0 : 1)}
                aria-label={volume === 0 ? 'Unmute audio' : 'Mute audio'}
                className="p-1 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
              >
                {volume === 0 ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
              </button>
              <input
                type="range"
                aria-label="Audio volume"
                min={0}
                max={100}
                value={Math.round(volume * 100)}
                onChange={(e) => setVolume(Number(e.target.value) / 100)}
                className="w-20 h-1.5 accent-indigo-600 cursor-pointer"
              />
            </div>
          </div>
        </div>
      </div>
    </footer>
  );
}
