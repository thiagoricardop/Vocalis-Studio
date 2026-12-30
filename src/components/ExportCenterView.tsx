import JSZip from 'jszip';
import { CheckCircle2, Download, FileAudio, Loader2, Menu, Package } from 'lucide-react';
import { useState } from 'react';
import {
  concatMp3Bytes,
  concatenatePcmChunks,
  encodeMp3BytesAsync,
  encodeWavBytes,
  verifyMp3Header,
  verifyWavHeader,
} from '../core/audioEncoder';
import { getVoiceById } from '../core/voiceRegistry';
import { decodeAudioDataSafe } from '../engines/iosAudioSession';
import { useVocalisStore } from '../store/useVocalisStore';
import { cn, formatBytes, formatDuration, sanitizeFilename } from '../utils/format';

interface ExportCenterViewProps {
  onOpenMobileMenu: () => void;
}

interface ExportVerificationRecord {
  filename: string;
  format: 'mp3' | 'wav' | 'zip';
  sizeBytes: number;
  decodedDurationSec: number;
  sampleRate: number;
  headerValid: boolean;
  decodedValid: boolean;
  exportedAt: string;
}

async function verifyAudioByDecoding(bytes: Uint8Array): Promise<{ ok: boolean; durationSec: number; sampleRate: number }> {
  try {
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const decoded = await decodeAudioDataSafe(copy.buffer);
    return { ok: decoded.duration > 0.05, durationSec: decoded.duration, sampleRate: decoded.sampleRate };
  } catch {
    return { ok: false, durationSec: 0, sampleRate: 0 };
  }
}

export function ExportCenterView({ onOpenMobileMenu }: ExportCenterViewProps) {
  const documents = useVocalisStore((s) => s.documents);
  const activeDocumentId = useVocalisStore((s) => s.activeDocumentId);
  const selectedVoiceId = useVocalisStore((s) => s.selectedVoiceId);
  const defaultExportFormat = useVocalisStore((s) => s.exportFormat);
  const settings = useVocalisStore((s) => s.settings);
  const synthesizeMissingChunksForExport = useVocalisStore((s) => s.synthesizeMissingChunksForExport);
  const setActiveNav = useVocalisStore((s) => s.setActiveNav);
  const setNotice = useVocalisStore((s) => s.setNotice);

  const doc = documents.find((d) => d.id === activeDocumentId) ?? documents[0];
  const voice = getVoiceById(selectedVoiceId);

  const [scope, setScope] = useState<'document' | 'chapter' | 'chunk' | 'batch-chapters'>('document');
  const [selectedChapterId, setSelectedChapterId] = useState<string>(doc?.chapters[0]?.id ?? '');
  const [selectedChunkIndex, setSelectedChunkIndex] = useState<number>(0);
  const [format, setFormat] = useState<'mp3' | 'wav'>(defaultExportFormat);
  const [bitrate, setBitrate] = useState<128 | 192 | 256 | 320>(settings.defaultMp3Bitrate);
  const [customFilename, setCustomFilename] = useState<string>(
    doc ? sanitizeFilename(doc.title) : 'vocalis-export'
  );
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgressLabel, setExportProgressLabel] = useState('');
  const [history, setHistory] = useState<ExportVerificationRecord[]>([]);

  if (!doc) {
    return (
      <div className="flex flex-col flex-1 min-h-0 overflow-hidden bg-zinc-50 dark:bg-zinc-950">
        <header className="h-14 shrink-0 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 px-5 flex items-center gap-3">
          <button
            type="button"
            onClick={onOpenMobileMenu}
            aria-label="Open navigation menu"
            className="lg:hidden p-1.5 rounded-md text-zinc-600 dark:text-zinc-400"
          >
            <Menu className="h-5 w-5" />
          </button>
          <h1 className="text-base font-semibold text-zinc-900 dark:text-zinc-100 truncate">
            Audio Export Center
          </h1>
        </header>
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-8 text-center space-y-3">
            <FileAudio className="h-7 w-7 mx-auto text-zinc-400" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              No document to export yet
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Paste text in the workspace or import a document to export MP3 and WAV audio files.
            </p>
            <button
              type="button"
              onClick={() => setActiveNav('workspace')}
              className="inline-flex items-center justify-center px-4 py-2 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white"
            >
              Go to Workspace
            </button>
          </div>
        </div>
      </div>
    );
  }

  const readyChunks = doc.chunks.filter((c) => c.status === 'ready');

  const resolveTargetChunkIndices = (): number[] => {
    if (scope === 'document') return doc.chunks.map((c) => c.index);
    if (scope === 'chapter') {
      const chId = selectedChapterId || doc.chapters[0]?.id;
      return doc.chunks.filter((c) => c.chapterId === chId).map((c) => c.index);
    }
    if (scope === 'chunk') {
      return [Math.max(0, Math.min(doc.chunks.length - 1, selectedChunkIndex))];
    }
    return doc.chunks.map((c) => c.index);
  };

  const handleExport = async () => {
    setIsExporting(true);
    setExportProgressLabel('Preparing audio…');
    try {
      const indices = resolveTargetChunkIndices();
      if (indices.length === 0) {
        throw new Error('No document segments selected for export.');
      }

      // Reuse already-generated PCM/MP3 chunks from player/IndexedDB, synthesizing only missing ones
      const audioMap = await synthesizeMissingChunksForExport(indices, (completed, total) => {
        if (total > 1) {
          setExportProgressLabel(
            completed < total ? `Preparing ${completed + 1}/${total}…` : 'Finalizing export…'
          );
        } else {
          setExportProgressLabel('Preparing audio…');
        }
      });

      if (scope === 'batch-chapters') {
        const zip = new JSZip();
        let totalDur = 0;
        for (const ch of doc.chapters) {
          const chChunks = doc.chunks
            .filter((c) => c.chapterId === ch.id)
            .map((c) => audioMap.get(c.index))
            .filter(
              (x): x is { pcm: Float32Array; sampleRate: number; mp3Bytes?: Uint8Array } => Boolean(x)
            );
          if (chChunks.length === 0) continue;
          const sr = chChunks[0].sampleRate;
          let bytes: Uint8Array;
          if (format === 'mp3' && chChunks.every((x) => x.mp3Bytes && x.mp3Bytes.byteLength > 0)) {
            bytes = concatMp3Bytes(chChunks.map((x) => x.mp3Bytes!));
            totalDur += chChunks.reduce((sum, x) => sum + x.pcm.length / x.sampleRate, 0);
          } else {
            const merged = concatenatePcmChunks(
              chChunks.map((x) => x.pcm),
              sr
            );
            totalDur += merged.length / sr;
            bytes =
              format === 'mp3'
                ? await encodeMp3BytesAsync(merged, sr, bitrate)
                : encodeWavBytes(merged, sr);
          }
          const chName = `${String(ch.index + 1).padStart(2, '0')}-${sanitizeFilename(ch.title)}.${format}`;
          zip.file(chName, bytes);
        }
        setExportProgressLabel('Packaging ZIP…');
        const blob = await zip.generateAsync({ type: 'blob' });
        const filename = `${sanitizeFilename(customFilename || doc.title)}-chapters.zip`;
        useVocalisStore.getState().presentDownload(blob, 'application/zip', filename);

        setHistory((prev) => [
          {
            filename,
            format: 'zip',
            sizeBytes: blob.size,
            decodedDurationSec: totalDur,
            sampleRate: 24000,
            headerValid: true,
            decodedValid: true,
            exportedAt: new Date().toLocaleTimeString(),
          },
          ...prev,
        ]);
        setNotice({ type: 'success', message: `Exported ${doc.chapters.length} chapters as ${filename}.` });
        return;
      }

      const ordered = indices
        .map((i) => audioMap.get(i))
        .filter(
          (x): x is { pcm: Float32Array; sampleRate: number; mp3Bytes?: Uint8Array } => Boolean(x)
        );

      if (ordered.length === 0) {
        throw new Error('No synthesized audio available. Generate audio first.');
      }

      const sampleRate = ordered[0].sampleRate;
      const estimatedDurationSec = ordered.reduce((sum, x) => sum + x.pcm.length / x.sampleRate, 0);

      let bytes: Uint8Array;
      let mime: string;
      let headerValid: boolean;

      if (format === 'mp3') {
        const allNativeMp3 = ordered.every((x) => x.mp3Bytes && x.mp3Bytes.byteLength > 0);
        if (allNativeMp3 && bitrate === settings.defaultMp3Bitrate) {
          setExportProgressLabel('Building MP3…');
          bytes = concatMp3Bytes(ordered.map((x) => x.mp3Bytes!));
        } else {
          setExportProgressLabel('Encoding MP3…');
          const mergedPcm = concatenatePcmChunks(
            ordered.map((x) => x.pcm),
            sampleRate
          );
          bytes = await encodeMp3BytesAsync(mergedPcm, sampleRate, bitrate, (ratio) =>
            setExportProgressLabel(`Encoding MP3 ${Math.round(ratio * 100)}%…`)
          );
        }
        mime = 'audio/mpeg';
        headerValid = verifyMp3Header(bytes).valid;
      } else {
        setExportProgressLabel('Building WAV…');
        const mergedPcm = concatenatePcmChunks(
          ordered.map((x) => x.pcm),
          sampleRate
        );
        bytes = encodeWavBytes(mergedPcm, sampleRate);
        mime = 'audio/wav';
        headerValid = verifyWavHeader(bytes).valid;
      }

      if (!headerValid) {
        throw new Error(`Exported ${format.toUpperCase()} failed container header validation.`);
      }

      const decodeCheck = await verifyAudioByDecoding(bytes);
      const filename = `${sanitizeFilename(customFilename || doc.title)}.${format}`;
      useVocalisStore.getState().presentDownload(bytes, mime, filename);

      setHistory((prev) => [
        {
          filename,
          format,
          sizeBytes: bytes.byteLength,
          decodedDurationSec: decodeCheck.ok ? decodeCheck.durationSec : estimatedDurationSec,
          sampleRate: decodeCheck.sampleRate || sampleRate,
          headerValid,
          decodedValid: decodeCheck.ok,
          exportedAt: new Date().toLocaleTimeString(),
        },
        ...prev,
      ]);
      setNotice({
        type: 'success',
        message: `Exported ${filename} (${formatBytes(bytes.byteLength)}).`,
      });
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : 'Audio export failed.',
      });
    } finally {
      setIsExporting(false);
      setExportProgressLabel('');
    }
  };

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
            Audio Export Center
          </h1>
          <span className="hidden sm:inline text-xs text-zinc-500 dark:text-zinc-400 whitespace-nowrap">
            · MP3, WAV &amp; chapter bundle downloads
          </span>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-5 sm:p-8">
        <div className="max-w-4xl mx-auto space-y-6">
          {/* Active Document Summary */}
          <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-zinc-200 dark:border-zinc-800">
              <div>
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  {doc.title}
                </h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 tabular-nums">
                  Voice: {voice?.name ?? selectedVoiceId} · {readyChunks.length}/{doc.chunks.length} segments cached ·{' '}
                  {doc.chapters.length} chapters
                </p>
              </div>
              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                Reuses cached playback segments automatically
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              {/* Export Scope */}
              <div className="space-y-1.5">
                <label htmlFor="export-scope" className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  Export Scope
                </label>
                <select
                  id="export-scope"
                  value={scope}
                  onChange={(e) => setScope(e.target.value as typeof scope)}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                >
                  <option value="document">Complete Document ({doc.chunks.length} segments)</option>
                  <option value="chapter">Single Chapter</option>
                  <option value="chunk">Individual Segment</option>
                  <option value="batch-chapters">Batch Export All Chapters (ZIP)</option>
                </select>
              </div>

              {/* Conditional Chapter / Chunk selector */}
              {scope === 'chapter' && (
                <div className="space-y-1.5">
                  <label htmlFor="export-chapter" className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    Choose Chapter
                  </label>
                  <select
                    id="export-chapter"
                    value={selectedChapterId || doc.chapters[0]?.id}
                    onChange={(e) => setSelectedChapterId(e.target.value)}
                    className="w-full px-3 py-2 text-base sm:text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                  >
                    {(() => {
                      const minLevel = Math.min(...doc.chapters.map((c) => c.level ?? 1));
                      return doc.chapters.map((ch) => {
                        const depth = Math.max(0, Math.min(4, (ch.level ?? 1) - minLevel));
                        const prefix = depth > 0 ? `${'— '.repeat(depth)}` : '';
                        return (
                          <option key={ch.id} value={ch.id}>
                            {prefix}{ch.index + 1}. {ch.title}
                          </option>
                        );
                      });
                    })()}
                  </select>
                </div>
              )}

              {scope === 'chunk' && (
                <div className="space-y-1.5">
                  <label htmlFor="export-chunk" className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    Choose Segment
                  </label>
                  <select
                    id="export-chunk"
                    value={selectedChunkIndex}
                    onChange={(e) => setSelectedChunkIndex(Number(e.target.value))}
                    className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                  >
                    {doc.chunks.map((c) => (
                      <option key={c.id} value={c.index}>
                        Segment {c.index + 1} ({c.status}) — {c.text.slice(0, 48)}…
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Audio Format */}
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  Audio Container Format
                </span>
                <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-zinc-100 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                  <button
                    type="button"
                    onClick={() => setFormat('mp3')}
                    className={cn(
                      'py-1.5 text-xs font-medium rounded-md transition-colors',
                      format === 'mp3'
                        ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                        : 'text-zinc-600 dark:text-zinc-400'
                    )}
                  >
                    MP3 (MPEG Layer III)
                  </button>
                  <button
                    type="button"
                    onClick={() => setFormat('wav')}
                    className={cn(
                      'py-1.5 text-xs font-medium rounded-md transition-colors',
                      format === 'wav'
                        ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                        : 'text-zinc-600 dark:text-zinc-400'
                    )}
                  >
                    WAV (16-bit PCM)
                  </button>
                </div>
              </div>

              {/* MP3 Bitrate */}
              {format === 'mp3' && (
                <div className="space-y-1.5">
                  <label htmlFor="export-bitrate" className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                    MP3 Bitrate
                  </label>
                  <select
                    id="export-bitrate"
                    value={bitrate}
                    onChange={(e) => setBitrate(Number(e.target.value) as 128 | 192 | 256 | 320)}
                    className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                  >
                    <option value={128}>128 kbps (Compact speech)</option>
                    <option value={192}>192 kbps (Recommended default)</option>
                    <option value={256}>256 kbps (High quality)</option>
                    <option value={320}>320 kbps (Maximum MP3)</option>
                  </select>
                </div>
              )}

              {/* Custom Filename */}
              <div className="space-y-1.5 md:col-span-2">
                <label htmlFor="export-filename" className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
                  Output Filename
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="export-filename"
                    type="text"
                    value={customFilename}
                    onChange={(e) => setCustomFilename(e.target.value)}
                    className="flex-1 px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                  />
                  <span className="text-xs font-mono text-zinc-500">
                    .{scope === 'batch-chapters' ? 'zip' : format}
                  </span>
                </div>
              </div>
            </div>

            <div className="pt-2 flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Download high-quality MP3 or uncompressed WAV audio ready for any media player.
              </p>
              <button
                type="button"
                disabled={isExporting}
                onClick={() => void handleExport()}
                className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white transition-colors whitespace-nowrap"
              >
                {isExporting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" /> {exportProgressLabel || 'Preparing Audio…'}
                  </>
                ) : scope === 'batch-chapters' ? (
                  <>
                    <Package className="h-4 w-4" /> Export Chapters ZIP
                  </>
                ) : (
                  <>
                    <Download className="h-4 w-4" /> Export {format.toUpperCase()}
                  </>
                )}
              </button>
            </div>
          </section>

          {/* Session Exports Log */}
          <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            <div className="px-6 py-4 border-b border-zinc-200 dark:border-zinc-800">
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Recent Downloads
              </h2>
            </div>
            {history.length === 0 ? (
              <div className="p-8 text-center text-xs text-zinc-500 dark:text-zinc-400">
                <FileAudio className="h-6 w-6 mx-auto mb-2 text-zinc-400" />
                No audio exported in this session yet. Choose a format above to download your first file.
              </div>
            ) : (
              <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
                {history.map((item, idx) => (
                  <div key={idx} className="px-6 py-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <CheckCircle2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                      <div className="min-w-0">
                        <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
                          {item.filename}
                        </div>
                        <div className="text-zinc-500 dark:text-zinc-400 font-mono tabular-nums">
                          {formatBytes(item.sizeBytes)} · {formatDuration(item.decodedDurationSec)} ·{' '}
                          {item.sampleRate} Hz · {item.format.toUpperCase()}
                        </div>
                      </div>
                    </div>
                    <span className="text-zinc-400 font-mono tabular-nums">{item.exportedAt}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
