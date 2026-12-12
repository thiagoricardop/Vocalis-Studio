import { Menu, ShieldCheck, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useVocalisStore } from '../store/useVocalisStore';
import { cn } from '../utils/format';

interface SettingsViewProps {
  onOpenMobileMenu: () => void;
}

export function SettingsView({ onOpenMobileMenu }: SettingsViewProps) {
  const settings = useVocalisStore((s) => s.settings);
  const updateSettings = useVocalisStore((s) => s.updateSettings);
  const clearAudioCache = useVocalisStore((s) => s.clearAudioCache);
  const [isClearingCache, setIsClearingCache] = useState(false);

  const handleClearCache = async () => {
    setIsClearingCache(true);
    try {
      await clearAudioCache();
    } finally {
      setIsClearingCache(false);
    }
  };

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
        <h1 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">Settings &amp; Privacy</h1>
      </header>

      <div className="flex-1 overflow-y-auto p-5 sm:p-8">
        <div className="max-w-3xl mx-auto space-y-6">
          {/* Appearance & Reader Typography */}
          <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-6 space-y-5">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Reading Appearance
            </h2>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">Theme</span>
                <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-zinc-100 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                  {(['light', 'dark'] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => updateSettings({ theme: t })}
                      className={cn(
                        'py-1.5 text-xs font-medium rounded-md capitalize transition-colors',
                        settings.theme === t
                          ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                          : 'text-zinc-600 dark:text-zinc-400'
                      )}
                    >
                      {t}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-zinc-700 dark:text-zinc-300">Reader Font</span>
                <div className="grid grid-cols-2 gap-1 p-1 rounded-lg bg-zinc-100 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                  {(['serif', 'sans'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => updateSettings({ fontFamily: f })}
                      className={cn(
                        'py-1.5 text-xs font-medium rounded-md capitalize transition-colors',
                        settings.fontFamily === f
                          ? 'bg-white dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 shadow-xs'
                          : 'text-zinc-600 dark:text-zinc-400'
                      )}
                    >
                      {f === 'serif' ? 'Editorial Serif' : 'Clean Sans'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex justify-between text-xs">
                  <label htmlFor="reader-font-size" className="text-zinc-700 dark:text-zinc-300">
                    Text Size
                  </label>
                  <span className="font-mono tabular-nums text-zinc-500">{settings.fontSizePx}px</span>
                </div>
                <input
                  id="reader-font-size"
                  type="range"
                  min={14}
                  max={24}
                  step={1}
                  value={settings.fontSizePx}
                  onChange={(e) => updateSettings({ fontSizePx: Number(e.target.value) })}
                  className="w-full h-1.5 accent-indigo-600"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex justify-between text-xs">
                  <label htmlFor="reader-line-height" className="text-zinc-700 dark:text-zinc-300">
                    Line Spacing
                  </label>
                  <span className="font-mono tabular-nums text-zinc-500">{settings.lineHeight.toFixed(2)}</span>
                </div>
                <input
                  id="reader-line-height"
                  type="range"
                  min={1.4}
                  max={2.1}
                  step={0.05}
                  value={settings.lineHeight}
                  onChange={(e) => updateSettings({ lineHeight: Number(e.target.value) })}
                  className="w-full h-1.5 accent-indigo-600"
                />
              </div>

              <div className="space-y-1.5 sm:col-span-2">
                <div className="flex justify-between text-xs">
                  <label htmlFor="reader-width" className="text-zinc-700 dark:text-zinc-300">
                    Reading Measure Width
                  </label>
                  <span className="font-mono tabular-nums text-zinc-500">{settings.maxWidthCh} ch</span>
                </div>
                <input
                  id="reader-width"
                  type="range"
                  min={52}
                  max={84}
                  step={2}
                  value={settings.maxWidthCh}
                  onChange={(e) => updateSettings({ maxWidthCh: Number(e.target.value) })}
                  className="w-full h-1.5 accent-indigo-600"
                />
              </div>
            </div>
          </section>

          {/* Playback & Audio Export */}
          <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-6 space-y-5">
            <div>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Playback &amp; Audio Export
              </h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                Configure how far ahead segments buffer during playback and your default MP3 download quality.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <div className="flex justify-between text-xs">
                  <label htmlFor="buffer-target" className="text-zinc-700 dark:text-zinc-300">
                    Lookahead Buffer
                  </label>
                  <span className="font-mono tabular-nums text-zinc-500">{settings.bufferTargetSec} s</span>
                </div>
                <input
                  id="buffer-target"
                  type="range"
                  min={10}
                  max={45}
                  step={5}
                  value={settings.bufferTargetSec}
                  onChange={(e) => updateSettings({ bufferTargetSec: Number(e.target.value) })}
                  className="w-full h-1.5 accent-indigo-600"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="default-bitrate" className="block text-xs text-zinc-700 dark:text-zinc-300">
                  Default MP3 Bitrate
                </label>
                <select
                  id="default-bitrate"
                  value={settings.defaultMp3Bitrate}
                  onChange={(e) =>
                    updateSettings({ defaultMp3Bitrate: Number(e.target.value) as 128 | 192 | 256 | 320 })
                  }
                  className="w-full px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                >
                  <option value={128}>128 kbps (Compact speech)</option>
                  <option value={192}>192 kbps (Recommended)</option>
                  <option value={256}>256 kbps (High quality)</option>
                  <option value={320}>320 kbps (Maximum MP3)</option>
                </select>
              </div>
            </div>

            <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-medium text-zinc-800 dark:text-zinc-200">
                  Cached Audio Storage
                </div>
                <p className="text-xs text-zinc-500 dark:text-zinc-400">
                  Synthesized segments are cached in your browser so replaying or downloading avoids re-generation.
                </p>
              </div>
              <button
                type="button"
                disabled={isClearingCache}
                onClick={() => void handleClearCache()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                {isClearingCache ? 'Clearing…' : 'Clear Audio Cache'}
              </button>
            </div>
          </section>

          {/* Academic Document Processing */}
          <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-6 space-y-3">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Academic &amp; Technical Text Normalization
            </h2>
            <div className="space-y-2.5 text-xs text-zinc-700 dark:text-zinc-300">
              {[
                {
                  key: 'expandAbbreviations' as const,
                  label: 'Expand academic abbreviations (e.g., i.e., Fig., Eq., et al.)',
                },
                {
                  key: 'preserveMathContext' as const,
                  label: 'Convert math symbols & inline LaTeX into spoken phrases instead of skipping',
                },
                {
                  key: 'skipReferences' as const,
                  label: 'Skip inline bracket citations [1, 2] and trailing References sections',
                },
                {
                  key: 'cleanPageArtifacts' as const,
                  label: 'Remove standalone PDF page numbers and repetitive headers',
                },
              ].map((opt) => (
                <label key={opt.key} className="flex items-center gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={settings.academicOptions[opt.key]}
                    onChange={(e) =>
                      updateSettings({
                        academicOptions: {
                          ...settings.academicOptions,
                          [opt.key]: e.target.checked,
                        },
                      })
                    }
                    className="accent-indigo-600 rounded"
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </section>

          {/* Privacy & Service Information */}
          <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-6 space-y-2.5">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
              Privacy &amp; Service Information
            </h2>
            <ul className="text-xs text-zinc-600 dark:text-zinc-400 space-y-1.5 list-disc pl-4 leading-relaxed">
              <li>Uploaded PDF, EPUB, DOCX, Markdown, and HTML files are parsed directly in your browser and saved locally.</li>
              <li>Text segments are synthesized on demand using Microsoft Edge Read Aloud neural voices and cached in your browser for instant replay and MP3/WAV export.</li>
              <li>No account sign-up, subscriptions, or third-party tracking scripts are used.</li>
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}
