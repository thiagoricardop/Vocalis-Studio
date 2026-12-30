import { Coffee, Download, Share2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ComparisonLabView } from './components/ComparisonLabView';
import { ExportCenterView } from './components/ExportCenterView';
import { LibraryView } from './components/LibraryView';
import { PlayerBar } from './components/PlayerBar';
import { SettingsView } from './components/SettingsView';
import { Sidebar } from './components/Sidebar';
import { VoiceExplorerView } from './components/VoiceExplorerView';
import { WorkspaceView } from './components/WorkspaceView';
import { useVocalisStore } from './store/useVocalisStore';
import {
  canShareDownloadFile,
  shareDownloadFile,
  shouldHighlightManualSaveBar,
} from './utils/download';
import { cn, formatBytes } from './utils/format';
import { getSupportConfig } from './utils/support';

export default function App() {
  const bootstrap = useVocalisStore((s) => s.bootstrap);
  const activeNav = useVocalisStore((s) => s.activeNav);
  const notice = useVocalisStore((s) => s.notice);
  const clearNotice = useVocalisStore((s) => s.clearNotice);
  const readyDownload = useVocalisStore((s) => s.readyDownload);
  const clearReadyDownload = useVocalisStore((s) => s.clearReadyDownload);
  const togglePlayPause = useVocalisStore((s) => s.togglePlayPause);
  const skipSeconds = useVocalisStore((s) => s.skipSeconds);
  const skipSentence = useVocalisStore((s) => s.skipSentence);
  const stopPlayback = useVocalisStore((s) => s.stopPlayback);

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => clearNotice(), 6000);
    return () => clearTimeout(timer);
  }, [notice, clearNotice]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);
      if (isEditing) return;

      if (e.code === 'Space') {
        e.preventDefault();
        void togglePlayPause();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        skipSeconds(-10);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        skipSeconds(10);
      } else if (e.code === 'ArrowUp' && activeNav === 'workspace') {
        e.preventDefault();
        void skipSentence(-1);
      } else if (e.code === 'ArrowDown' && activeNav === 'workspace') {
        e.preventDefault();
        void skipSentence(1);
      } else if (e.code === 'Escape') {
        window.getSelection()?.removeAllRanges();
        stopPlayback();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeNav, togglePlayPause, skipSeconds, skipSentence, stopPlayback]);

  const canShareReadyFile = readyDownload ? canShareDownloadFile(readyDownload) : false;
  const preferNativeShare = canShareReadyFile && shouldHighlightManualSaveBar();

  return (
    <div className="h-[100dvh] w-full flex overflow-hidden bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100">
      <Sidebar mobileOpen={mobileMenuOpen} onCloseMobile={() => setMobileMenuOpen(false)} />

      <main className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden relative">
        {notice && (
          <div
            role="status"
            aria-live="polite"
            className={cn(
              'shrink-0 px-4 py-2 text-xs font-medium flex items-center justify-between gap-3 border-b',
              notice.type === 'error'
                ? 'bg-red-50 dark:bg-red-950/60 text-red-800 dark:text-red-200 border-red-200 dark:border-red-900'
                : notice.type === 'warning'
                  ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-200 dark:border-amber-900'
                  : notice.type === 'success'
                    ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-900 dark:text-emerald-200 border-emerald-200 dark:border-emerald-900'
                    : 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-900 dark:text-indigo-200 border-indigo-200 dark:border-indigo-900'
            )}
          >
            <span>{notice.message}</span>
            <button
              type="button"
              onClick={clearNotice}
              aria-label="Dismiss notification"
              className="p-0.5 rounded hover:bg-black/5 dark:hover:bg-white/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {readyDownload && (
          <div
            role="region"
            aria-label="Audio file ready to save"
            className="shrink-0 px-3 sm:px-4 py-2.5 text-xs bg-indigo-50 dark:bg-indigo-950/60 text-indigo-950 dark:text-indigo-100 border-b border-indigo-200 dark:border-indigo-900 flex flex-wrap items-center justify-between gap-2"
          >
            <div className="flex items-center gap-2 min-w-0">
              <Download className="h-3.5 w-3.5 shrink-0 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
              <span className="font-medium truncate">
                {readyDownload.filename}
              </span>
              <span className="text-indigo-700/80 dark:text-indigo-300/80 shrink-0">
                ({formatBytes(readyDownload.sizeBytes)})
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {preferNativeShare ? (
                <>
                  <button
                    type="button"
                    onClick={() => void shareDownloadFile(readyDownload)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white font-semibold transition-colors"
                  >
                    <Share2 className="h-3.5 w-3.5" aria-hidden="true" />
                    Save to Files
                  </button>
                  <a
                    href={readyDownload.url}
                    download={readyDownload.filename}
                    rel="noopener"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 font-semibold hover:bg-indigo-50 dark:hover:bg-indigo-950 transition-colors"
                  >
                    <Download className="h-3 w-3" aria-hidden="true" />
                    Direct Link
                  </a>
                </>
              ) : (
                <>
                  <a
                    href={readyDownload.url}
                    download={readyDownload.filename}
                    rel="noopener"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white font-semibold transition-colors"
                  >
                    <Download className="h-3 w-3" aria-hidden="true" />
                    Save File
                  </a>
                  {canShareReadyFile && (
                    <button
                      type="button"
                      onClick={() => void shareDownloadFile(readyDownload)}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-zinc-900 text-indigo-700 dark:text-indigo-300 font-semibold hover:bg-indigo-50 dark:hover:bg-indigo-950 transition-colors"
                    >
                      <Share2 className="h-3 w-3" aria-hidden="true" />
                      Share / Save to Files
                    </button>
                  )}
                </>
              )}
              {(() => {
                const support = getSupportConfig();
                if (!support) return null;
                return (
                  <a
                    href={support.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-amber-300/80 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 font-medium hover:bg-amber-100 dark:hover:bg-amber-950 transition-colors"
                  >
                    <Coffee className="h-3 w-3 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
                    {support.label}
                  </a>
                );
              })()}
              <button
                type="button"
                onClick={clearReadyDownload}
                aria-label="Dismiss download bar"
                className="p-1 rounded text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-900/50"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {activeNav === 'workspace' && (
          <WorkspaceView onOpenMobileMenu={() => setMobileMenuOpen(true)} />
        )}
        {activeNav === 'library' && (
          <LibraryView onOpenMobileMenu={() => setMobileMenuOpen(true)} />
        )}
        {activeNav === 'voices' && (
          <VoiceExplorerView onOpenMobileMenu={() => setMobileMenuOpen(true)} />
        )}
        {activeNav === 'comparison' && (
          <ComparisonLabView onOpenMobileMenu={() => setMobileMenuOpen(true)} />
        )}
        {activeNav === 'export' && (
          <ExportCenterView onOpenMobileMenu={() => setMobileMenuOpen(true)} />
        )}
        {activeNav === 'settings' && (
          <SettingsView onOpenMobileMenu={() => setMobileMenuOpen(true)} />
        )}

        <PlayerBar />
      </main>
    </div>
  );
}
