import { Check, Heart, Loader2, Menu, Search, Volume2 } from 'lucide-react';
import { useState } from 'react';
import { VOICE_CATALOG } from '../core/voiceRegistry';
import { useVocalisStore } from '../store/useVocalisStore';
import { cn } from '../utils/format';

interface VoiceExplorerViewProps {
  onOpenMobileMenu: () => void;
}

export function VoiceExplorerView({ onOpenMobileMenu }: VoiceExplorerViewProps) {
  const selectedVoiceId = useVocalisStore((s) => s.selectedVoiceId);
  const setSelectedVoiceId = useVocalisStore((s) => s.setSelectedVoiceId);
  const setActiveNav = useVocalisStore((s) => s.setActiveNav);
  const favoriteVoiceIds = useVocalisStore((s) => s.favoriteVoiceIds);
  const toggleFavoriteVoice = useVocalisStore((s) => s.toggleFavoriteVoice);
  const previewVoice = useVocalisStore((s) => s.previewVoice);
  const previewingVoiceId = useVocalisStore((s) => s.previewingVoiceId);

  const [query, setQuery] = useState('');
  const [languageFilter, setLanguageFilter] = useState<string>('all');
  const [genderFilter, setGenderFilter] = useState<string>('all');
  const [favoritesOnly, setFavoritesOnly] = useState(false);

  const languages = Array.from(new Set(VOICE_CATALOG.map((v) => v.language)));

  const filtered = VOICE_CATALOG.filter((v) => {
    if (languageFilter !== 'all' && v.language !== languageFilter) return false;
    if (genderFilter !== 'all' && v.gender !== genderFilter) return false;
    if (favoritesOnly && !favoriteVoiceIds.includes(v.id)) return false;
    if (query.trim()) {
      const q = query.toLowerCase();
      return (
        v.name.toLowerCase().includes(q) ||
        v.accent.toLowerCase().includes(q) ||
        v.language.toLowerCase().includes(q) ||
        v.description.toLowerCase().includes(q)
      );
    }
    return true;
  });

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
            Voice Explorer
          </h1>
          <span className="hidden sm:inline text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
            · {filtered.length} Microsoft Edge neural voices
          </span>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-5 sm:p-8">
        <div className="max-w-6xl mx-auto space-y-6">
          {/* Filters Toolbar */}
          <section className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-4 flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[200px]">
              <Search
                className="h-4 w-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2"
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label="Search voices"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by voice name, accent, or language…"
                className="w-full pl-9 pr-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
              />
            </div>

            <select
              aria-label="Filter by language"
              value={languageFilter}
              onChange={(e) => setLanguageFilter(e.target.value)}
              className="px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
            >
              <option value="all">All Languages</option>
              {languages.map((lang) => (
                <option key={lang} value={lang}>
                  {lang}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by gender"
              value={genderFilter}
              onChange={(e) => setGenderFilter(e.target.value)}
              className="px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
            >
              <option value="all">All Genders</option>
              <option value="Female">Female</option>
              <option value="Male">Male</option>
            </select>

            <label className="inline-flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-400 cursor-pointer">
              <input
                type="checkbox"
                checked={favoritesOnly}
                onChange={(e) => setFavoritesOnly(e.target.checked)}
                className="accent-indigo-600 rounded"
              />
              Favorites only
            </label>
          </section>

          {/* Voice Cards Grid */}
          {filtered.length === 0 ? (
            <div className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-10 text-center space-y-2">
              <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                No matching voices
              </div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                Try clearing your search or selecting a different language filter.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {filtered.map((voice) => {
                const isSelected = voice.id === selectedVoiceId;
                const isFav = favoriteVoiceIds.includes(voice.id);
                const isPreviewing = previewingVoiceId === voice.id;

                return (
                  <article
                    key={voice.id}
                    className={cn(
                      'rounded-xl bg-white dark:bg-zinc-900 border p-5 flex flex-col justify-between gap-4 transition-colors',
                      isSelected ? 'border-indigo-500' : 'border-zinc-200 dark:border-zinc-800'
                    )}
                  >
                    <div className="space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                            {voice.name}
                          </h2>
                          <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
                            {voice.language} ({voice.accent}) · {voice.gender}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => toggleFavoriteVoice(voice.id)}
                          aria-label={isFav ? `Unfavorite ${voice.name}` : `Favorite ${voice.name}`}
                          className={cn(
                            'p-1.5 rounded-md shrink-0',
                            isFav
                              ? 'text-rose-500'
                              : 'text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
                          )}
                        >
                          <Heart className={cn('h-4 w-4', isFav && 'fill-current')} />
                        </button>
                      </div>

                      <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                        {voice.description}
                      </p>

                      {voice.traits && (
                        <div className="text-[11px] text-zinc-500 dark:text-zinc-400 pt-0.5">
                          {voice.traits}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
                      <button
                        type="button"
                        disabled={isPreviewing}
                        onClick={() => void previewVoice(voice.id)}
                        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap"
                      >
                        {isPreviewing ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Volume2 className="h-3.5 w-3.5" />
                        )}
                        Preview
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          setSelectedVoiceId(voice.id);
                          setActiveNav('workspace');
                        }}
                        className={cn(
                          'ml-auto inline-flex items-center justify-center gap-1 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap',
                          isSelected
                            ? 'bg-emerald-600 text-white'
                            : 'bg-indigo-600 hover:bg-indigo-700 text-white'
                        )}
                      >
                        {isSelected && <Check className="h-3 w-3" />}
                        {isSelected ? 'Active' : 'Use Voice'}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
