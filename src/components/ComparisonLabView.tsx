import JSZip from 'jszip';
import {
  Check,
  Download,
  Heart,
  Loader2,
  Menu,
  Pause,
  Play,
  RefreshCw,
  Square,
  Star,
  Volume2,
} from 'lucide-react';
import { encodeMp3Bytes, encodeWavBytes, verifyMp3Header } from '../core/audioEncoder';
import { getAllVoices, getVoiceById } from '../core/voiceRegistry';
import { useVocalisStore } from '../store/useVocalisStore';
import { cn, formatDuration, formatMs, sanitizeFilename } from '../utils/format';

interface ComparisonLabViewProps {
  onOpenMobileMenu: () => void;
}

function triggerDownload(bytes: Uint8Array, mime: string, filename: string) {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function ComparisonLabView({ onOpenMobileMenu }: ComparisonLabViewProps) {
  const comparisonText = useVocalisStore((s) => s.comparisonText);
  const setComparisonText = useVocalisStore((s) => s.setComparisonText);
  const comparisonSpeed = useVocalisStore((s) => s.comparisonSpeed);
  const setComparisonSpeed = useVocalisStore((s) => s.setComparisonSpeed);
  const comparisonSlots = useVocalisStore((s) => s.comparisonSlots);
  const comparisonWinnerSlotId = useVocalisStore((s) => s.comparisonWinnerSlotId);
  const comparisonAuditionMode = useVocalisStore((s) => s.comparisonAuditionMode);
  const setComparisonAuditionMode = useVocalisStore((s) => s.setComparisonAuditionMode);
  const comparisonPlayingSlotId = useVocalisStore((s) => s.comparisonPlayingSlotId);
  const comparisonElapsedSec = useVocalisStore((s) => s.comparisonElapsedSec);
  const comparisonDurationSec = useVocalisStore((s) => s.comparisonDurationSec);
  const comparisonWaveforms = useVocalisStore((s) => s.comparisonWaveforms);
  const favoriteVoiceIds = useVocalisStore((s) => s.favoriteVoiceIds);
  const settings = useVocalisStore((s) => s.settings);

  const setComparisonSlotVoice = useVocalisStore((s) => s.setComparisonSlotVoice);
  const setComparisonSlotRating = useVocalisStore((s) => s.setComparisonSlotRating);
  const setComparisonSlotNotes = useVocalisStore((s) => s.setComparisonSlotNotes);
  const setComparisonSlotVolume = useVocalisStore((s) => s.setComparisonSlotVolume);
  const generateComparison = useVocalisStore((s) => s.generateComparison);
  const playComparisonSlot = useVocalisStore((s) => s.playComparisonSlot);
  const stopComparisonPlayback = useVocalisStore((s) => s.stopComparisonPlayback);
  const chooseComparisonWinner = useVocalisStore((s) => s.chooseComparisonWinner);
  const getComparisonPcm = useVocalisStore((s) => s.getComparisonPcm);
  const toggleFavoriteVoice = useVocalisStore((s) => s.toggleFavoriteVoice);
  const setNotice = useVocalisStore((s) => s.setNotice);

  const voices = getAllVoices();
  const isAnyGenerating = comparisonSlots.some((s) => s.status === 'generating');
  const readySlots = comparisonSlots.filter((s) => s.status === 'ready');

  const handleDownloadSlot = (slotId: 'A' | 'B' | 'C', format: 'mp3' | 'wav') => {
    const pcmData = getComparisonPcm(slotId);
    const slot = comparisonSlots.find((s) => s.slotId === slotId);
    if (!pcmData || !slot) {
      setNotice({ type: 'warning', message: `Generate Voice ${slotId} before downloading.` });
      return;
    }
    const voice = getVoiceById(slot.voiceId);
    const base = sanitizeFilename(`vocalis-compare-${slotId}-${voice?.name ?? slot.voiceId}`);
    if (format === 'wav') {
      const wav = encodeWavBytes(pcmData.pcm, pcmData.sampleRate);
      triggerDownload(wav, 'audio/wav', `${base}.wav`);
    } else {
      const mp3 = encodeMp3Bytes(pcmData.pcm, pcmData.sampleRate, settings.defaultMp3Bitrate);
      const check = verifyMp3Header(mp3);
      if (!check.valid) {
        setNotice({ type: 'error', message: 'MP3 encoding check failed. Try again.' });
        return;
      }
      triggerDownload(mp3, 'audio/mpeg', `${base}.mp3`);
    }
  };

  const handleDownloadAllZip = async () => {
    if (readySlots.length === 0) return;
    const zip = new JSZip();
    for (const slot of readySlots) {
      const pcmData = getComparisonPcm(slot.slotId);
      if (!pcmData) continue;
      const voice = getVoiceById(slot.voiceId);
      const base = sanitizeFilename(`${slot.slotId}-${voice?.name ?? slot.voiceId}`);
      const mp3 = encodeMp3Bytes(pcmData.pcm, pcmData.sampleRate, settings.defaultMp3Bitrate);
      zip.file(`${base}.mp3`, mp3);
    }
    const blob = await zip.generateAsync({ type: 'blob' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'vocalis-voice-comparison.zip';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const wordCount = comparisonText.trim().split(/\s+/).filter(Boolean).length;

  return (
    <div className="flex flex-col flex-1 min-h-0 overflow-hidden bg-zinc-50 dark:bg-zinc-950">
      <header className="h-14 shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 px-5 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onOpenMobileMenu}
            aria-label="Open navigation menu"
            className="lg:hidden p-1.5 rounded-md text-zinc-600 dark:text-zinc-400"
          >
            <Menu className="h-5 w-5" />
          </button>
          <h1 className="text-base font-semibold text-zinc-900 dark:text-zinc-100 truncate">
            Voice Comparison
          </h1>
          <span className="hidden sm:inline text-xs text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
            · Side-by-side 3-voice audition
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {readySlots.length > 0 && (
            <button
              type="button"
              onClick={() => void handleDownloadAllZip()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Download All ({readySlots.length})
            </button>
          )}
          <button
            type="button"
            onClick={() => void generateComparison()}
            disabled={isAnyGenerating || !comparisonText.trim()}
            className="inline-flex items-center gap-2 px-4 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
          >
            {isAnyGenerating ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
            )}
            {isAnyGenerating ? 'Generating…' : 'Generate Comparison'}
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-5 sm:p-8">
        <div className="max-w-6xl mx-auto space-y-6">
          {/* Source Passage & Shared Speaking Pace */}
          <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  Shared Audition Passage
                </h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                  All three Microsoft Edge neural voices read the exact same text and pace. Generated samples are cached locally for instant replay.
                </p>
              </div>
              <div className="flex items-center gap-4 text-xs">
                <label className="flex items-center gap-2 text-zinc-700 dark:text-zinc-300">
                  <span>Pace</span>
                  <input
                    type="range"
                    aria-label="Shared comparison speaking pace"
                    min={0.75}
                    max={1.4}
                    step={0.05}
                    value={comparisonSpeed}
                    onChange={(e) => setComparisonSpeed(Number(e.target.value))}
                    className="w-24 h-1.5 accent-indigo-600"
                  />
                  <span className="font-mono tabular-nums w-10">{comparisonSpeed.toFixed(2)}x</span>
                </label>
                <span className="text-zinc-500 font-mono tabular-nums">{wordCount} words</span>
              </div>
            </div>

            <textarea
              aria-label="Comparison test paragraph"
              rows={3}
              value={comparisonText}
              onChange={(e) => setComparisonText(e.target.value)}
              placeholder="Paste or type a paragraph to compare three voices side by side…"
              className="w-full p-3.5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-sm leading-relaxed text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500/40"
            />
          </section>

          {/* Listening Mode & A/B/C Audition Switcher */}
          <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-4 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-zinc-700 dark:text-zinc-300">Listening Mode</span>
              <div className="flex items-center p-0.5 rounded-lg bg-zinc-100 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <button
                  type="button"
                  onClick={() => setComparisonAuditionMode('abc')}
                  className={cn(
                    'px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap',
                    comparisonAuditionMode === 'abc'
                      ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                      : 'text-zinc-600 dark:text-zinc-400'
                  )}
                >
                  A / B / C Audition
                </button>
                <button
                  type="button"
                  onClick={() => setComparisonAuditionMode('individual')}
                  className={cn(
                    'px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap',
                    comparisonAuditionMode === 'individual'
                      ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                      : 'text-zinc-600 dark:text-zinc-400'
                  )}
                >
                  Individual Cards
                </button>
              </div>
            </div>

            {comparisonAuditionMode === 'abc' && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-zinc-500 dark:text-zinc-400 mr-1">
                  Switch seamlessly at relative position:
                </span>
                {comparisonSlots.map((slot) => {
                  const active = comparisonPlayingSlotId === slot.slotId;
                  const ready = slot.status === 'ready';
                  return (
                    <button
                      key={slot.slotId}
                      type="button"
                      disabled={!ready}
                      onClick={() => playComparisonSlot(slot.slotId)}
                      className={cn(
                        'px-3.5 py-1.5 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap disabled:opacity-40',
                        active
                          ? 'bg-indigo-600 border-indigo-600 text-white'
                          : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-800 text-zinc-800 dark:text-zinc-200 hover:border-indigo-400'
                      )}
                    >
                      Voice {slot.slotId}
                    </button>
                  );
                })}
                {comparisonPlayingSlotId && (
                  <button
                    type="button"
                    onClick={stopComparisonPlayback}
                    aria-label="Stop A/B/C audition"
                    className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    <Square className="h-3.5 w-3.5" />
                  </button>
                )}
                <span className="text-xs font-mono tabular-nums text-zinc-500 ml-1">
                  {formatDuration(comparisonElapsedSec)} / {formatDuration(comparisonDurationSec)}
                </span>
              </div>
            )}
          </section>

          {/* Three Side-by-Side Voice Comparison Cards */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5 items-stretch">
            {comparisonSlots.map((slot) => {
              const voice = getVoiceById(slot.voiceId);
              const isPlaying = comparisonPlayingSlotId === slot.slotId;
              const isWinner = comparisonWinnerSlotId === slot.slotId;
              const isFav = favoriteVoiceIds.includes(slot.voiceId);
              const peaks = comparisonWaveforms[slot.slotId] ?? [];
              const playRatio =
                isPlaying && comparisonDurationSec > 0
                  ? comparisonElapsedSec / comparisonDurationSec
                  : 0;

              return (
                <article
                  key={slot.slotId}
                  className={cn(
                    'rounded-xl bg-white dark:bg-zinc-900 border p-5 flex flex-col gap-4 transition-colors',
                    isWinner ? 'border-indigo-500' : 'border-zinc-200 dark:border-zinc-800'
                  )}
                >
                  {/* Card Header */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-indigo-600 dark:text-indigo-400">
                        Voice {slot.slotId}
                        {isWinner ? ' · Selected for Document' : ''}
                      </div>
                      <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100 mt-0.5 truncate">
                        {voice?.name ?? slot.voiceId}
                      </h3>
                      <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 truncate">
                        {voice?.accent} · {voice?.gender}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => toggleFavoriteVoice(slot.voiceId)}
                      aria-label={
                        isFav
                          ? `Remove ${voice?.name} from favorites`
                          : `Save ${voice?.name} to favorites`
                      }
                      className={cn(
                        'p-1.5 rounded-md transition-colors shrink-0',
                        isFav
                          ? 'text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40'
                          : 'text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
                      )}
                    >
                      <Heart className={cn('h-4 w-4', isFav && 'fill-current')} />
                    </button>
                  </div>

                  {/* Voice Dropdown & Aligned Description */}
                  <div>
                    <label htmlFor={`slot-voice-${slot.slotId}`} className="sr-only">
                      Select Voice {slot.slotId}
                    </label>
                    <select
                      id={`slot-voice-${slot.slotId}`}
                      value={slot.voiceId}
                      onChange={(e) => setComparisonSlotVoice(slot.slotId, e.target.value)}
                      className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                    >
                      {voices.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name} — {v.accent} ({v.gender})
                        </option>
                      ))}
                    </select>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-2 leading-relaxed line-clamp-2 min-h-[2.5rem]">
                      {voice?.description ?? ''}
                    </p>
                  </div>

                  {/* Waveform & Playback Bar */}
                  <div className="rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 p-3.5 space-y-3">
                    <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-zinc-500 dark:text-zinc-400">
                      <span>
                        {slot.status === 'generating'
                          ? 'Generating…'
                          : slot.status === 'ready'
                            ? slot.fromCache
                              ? 'Ready · Cached'
                              : `Ready · ${formatMs(slot.generationMs)}`
                            : slot.status === 'error'
                              ? 'Retry needed'
                              : 'Ready to generate'}
                      </span>
                      <span>
                        {slot.durationSec ? formatDuration(slot.durationSec) : '0:00'}
                      </span>
                    </div>

                    {/* Interactive Waveform Bars */}
                    <div
                      role="group"
                      aria-label={`Waveform for Voice ${slot.slotId}`}
                      className="h-12 flex items-center gap-[2px]"
                    >
                      {(peaks.length > 0 ? peaks : Array(40).fill(0.14)).map((peak, i, arr) => {
                        const barRatio = i / arr.length;
                        const activeBar = isPlaying && barRatio <= playRatio;
                        return (
                          <button
                            key={i}
                            type="button"
                            disabled={slot.status !== 'ready'}
                            onClick={() => playComparisonSlot(slot.slotId, barRatio)}
                            aria-label={`Seek Voice ${slot.slotId} to ${Math.round(barRatio * 100)}%`}
                            className="flex-1 h-full flex items-center cursor-pointer disabled:cursor-default group"
                          >
                            <span
                              className={cn(
                                'w-full rounded-xs transition-colors',
                                activeBar
                                  ? 'bg-indigo-600'
                                  : slot.status === 'ready'
                                    ? 'bg-zinc-300 dark:bg-zinc-700 group-hover:bg-indigo-400'
                                    : 'bg-zinc-200 dark:bg-zinc-800'
                              )}
                              style={{ height: `${Math.max(14, Math.round(peak * 100))}%` }}
                            />
                          </button>
                        );
                      })}
                    </div>

                    {slot.error && (
                      <p className="text-xs text-red-600 dark:text-red-400 leading-snug">
                        {slot.error}
                      </p>
                    )}

                    {/* Card Transport Controls */}
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={slot.status !== 'ready'}
                          onClick={() => playComparisonSlot(slot.slotId)}
                          aria-label={isPlaying ? `Pause Voice ${slot.slotId}` : `Play Voice ${slot.slotId}`}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 disabled:opacity-40 whitespace-nowrap"
                        >
                          {isPlaying ? (
                            <>
                              <Pause className="h-3 w-3" /> Pause
                            </>
                          ) : (
                            <>
                              <Play className="h-3 w-3 fill-current" /> Play
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={isAnyGenerating || !comparisonText.trim()}
                          onClick={() => void generateComparison(slot.slotId)}
                          aria-label={`Regenerate Voice ${slot.slotId}`}
                          title="Generate this voice"
                          className="p-1.5 rounded-md border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100 disabled:opacity-40"
                        >
                          <RefreshCw
                            className={cn('h-3.5 w-3.5', slot.status === 'generating' && 'animate-spin')}
                          />
                        </button>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <Volume2 className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
                        <input
                          type="range"
                          aria-label={`Volume for Voice ${slot.slotId}`}
                          min={0}
                          max={100}
                          value={Math.round(slot.volume * 100)}
                          onChange={(e) =>
                            setComparisonSlotVolume(slot.slotId, Number(e.target.value) / 100)
                          }
                          className="w-16 h-1 accent-indigo-600"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Rating & Notes */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs text-zinc-500 dark:text-zinc-400">Your Rating</span>
                      <div
                        className="flex items-center gap-0.5"
                        role="group"
                        aria-label={`Rate Voice ${slot.slotId}`}
                      >
                        {[1, 2, 3, 4, 5].map((star) => (
                          <button
                            key={star}
                            type="button"
                            onClick={() => setComparisonSlotRating(slot.slotId, star)}
                            aria-label={`Rate Voice ${slot.slotId} ${star} out of 5`}
                            className="p-0.5 text-amber-500"
                          >
                            <Star
                              className={cn(
                                'h-3.5 w-3.5',
                                star <= slot.rating
                                  ? 'fill-current'
                                  : 'text-zinc-300 dark:text-zinc-700'
                              )}
                            />
                          </button>
                        ))}
                      </div>
                    </div>
                    <input
                      type="text"
                      aria-label={`Listening notes for Voice ${slot.slotId}`}
                      value={slot.notes}
                      onChange={(e) => setComparisonSlotNotes(slot.slotId, e.target.value)}
                      placeholder="Add listening notes (tone, pacing, clarity)…"
                      className="w-full px-2.5 py-1.5 text-xs rounded-md border border-zinc-200 dark:border-zinc-800 bg-transparent text-zinc-800 dark:text-zinc-200 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                    />
                  </div>

                  {/* Downloads & Winner Selection */}
                  <div className="pt-2 mt-auto border-t border-zinc-200 dark:border-zinc-800 space-y-2">
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={slot.status !== 'ready'}
                        onClick={() => handleDownloadSlot(slot.slotId, 'mp3')}
                        className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40"
                      >
                        <Download className="h-3 w-3" /> MP3
                      </button>
                      <button
                        type="button"
                        disabled={slot.status !== 'ready'}
                        onClick={() => handleDownloadSlot(slot.slotId, 'wav')}
                        className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-md border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40"
                      >
                        <Download className="h-3 w-3" /> WAV
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => chooseComparisonWinner(slot.slotId, true)}
                      className={cn(
                        'w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap',
                        isWinner
                          ? 'bg-emerald-600 text-white'
                          : 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 hover:opacity-90'
                      )}
                    >
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      {isWinner ? 'Active Document Voice' : 'Select This Voice'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
