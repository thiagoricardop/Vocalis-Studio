import {
  BookOpen,
  Coffee,
  Download,
  FilePlus2,
  FolderOpen,
  GitCompare,
  Mic,
  Settings,
  Volume2,
  X,
} from 'lucide-react';
import { useVocalisStore } from '../store/useVocalisStore';
import type { NavSection } from '../types';
import { cn } from '../utils/format';
import { getSupportConfig } from '../utils/support';

interface SidebarProps {
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

const NAV_ITEMS: Array<{ id: NavSection; label: string; icon: typeof BookOpen }> = [
  { id: 'workspace', label: 'Workspace', icon: BookOpen },
  { id: 'library', label: 'Document Library', icon: FolderOpen },
  { id: 'voices', label: 'Voice Explorer', icon: Mic },
  { id: 'comparison', label: 'Voice Comparison', icon: GitCompare },
  { id: 'export', label: 'Export Center', icon: Download },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export function Sidebar({ mobileOpen, onCloseMobile }: SidebarProps) {
  const activeNav = useVocalisStore((s) => s.activeNav);
  const setActiveNav = useVocalisStore((s) => s.setActiveNav);
  const documents = useVocalisStore((s) => s.documents);
  const activeDocumentId = useVocalisStore((s) => s.activeDocumentId);
  const selectDocument = useVocalisStore((s) => s.selectDocument);
  const createNewDocument = useVocalisStore((s) => s.createNewDocument);

  const handleNav = (id: NavSection) => {
    setActiveNav(id);
    onCloseMobile();
  };

  const handleNewDoc = () => {
    createNewDocument();
    onCloseMobile();
  };

  const content = (
    <div className="flex h-full flex-col bg-white dark:bg-zinc-950 border-r border-zinc-200 dark:border-zinc-800">
      {/* Brand Wordmark */}
      <div className="flex items-center justify-between px-5 h-14 border-b border-zinc-200 dark:border-zinc-800 shrink-0">
        <button
          type="button"
          onClick={() => handleNav('workspace')}
          className="flex items-center gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded-md"
        >
          <img
            src="/favicon.svg"
            alt=""
            aria-hidden="true"
            referrerPolicy="no-referrer"
            className="h-7 w-7 shrink-0"
          />
          <span className="text-base font-semibold tracking-tight text-zinc-900 dark:text-zinc-50 whitespace-nowrap">
            Vocalis Studio
          </span>
        </button>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="lg:hidden p-1.5 rounded-md text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Primary New Document Action */}
      <div className="p-4 shrink-0">
        <button
          type="button"
          onClick={handleNewDoc}
          className="w-full flex items-center justify-center gap-2 px-3.5 py-2 text-sm font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors whitespace-nowrap"
        >
          <FilePlus2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400 shrink-0" aria-hidden="true" />
          New Document
        </button>
      </div>

      {/* Main Navigation */}
      <nav aria-label="Primary navigation" className="px-3 space-y-0.5 shrink-0">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = activeNav === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleNav(item.id)}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'w-full flex items-center gap-3 px-3 py-2 text-sm font-medium rounded-lg transition-colors whitespace-nowrap',
                active
                  ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300'
                  : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-900 hover:text-zinc-900 dark:hover:text-zinc-100'
              )}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{item.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Recent Documents */}
      <div className="mt-6 px-4 flex-1 overflow-y-auto min-h-0">
        <div className="text-xs font-medium text-zinc-500 dark:text-zinc-400 mb-2">
          Recent Documents
        </div>
        {documents.length === 0 ? (
          <p className="text-xs text-zinc-500 dark:text-zinc-500 px-1 leading-relaxed">
            No documents yet. Paste text or import a file to start listening.
          </p>
        ) : (
          <div className="space-y-1">
            {documents.slice(0, 8).map((doc) => {
              const isCurrent = doc.id === activeDocumentId && activeNav === 'workspace';
              const readyCount = doc.chunks.filter((c) => c.status === 'ready').length;
              return (
                <button
                  key={doc.id}
                  type="button"
                  onClick={() => {
                    selectDocument(doc.id);
                    onCloseMobile();
                  }}
                  className={cn(
                    'w-full text-left px-2.5 py-2 rounded-md transition-colors',
                    isCurrent
                      ? 'bg-zinc-100 dark:bg-zinc-900 text-zinc-900 dark:text-zinc-50'
                      : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100/70 dark:hover:bg-zinc-900/60 hover:text-zinc-900 dark:hover:text-zinc-100'
                  )}
                >
                  <div className="text-xs font-medium truncate">{doc.title}</div>
                  <div className="text-[11px] text-zinc-500 dark:text-zinc-500 tabular-nums mt-0.5">
                    {doc.wordCount.toLocaleString()} words · {readyCount}/{doc.chunks.length} ready
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Studio Engine & Optional Support Footer */}
      <div className="p-4 border-t border-zinc-200 dark:border-zinc-800 shrink-0 space-y-3">
        {(() => {
          const support = getSupportConfig();
          if (!support) return null;
          return (
            <a
              href={support.url}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium rounded-lg border border-amber-200 dark:border-amber-900/70 bg-amber-50/80 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 hover:bg-amber-100/80 dark:hover:bg-amber-950/70 transition-colors"
            >
              <Coffee className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <span className="truncate">{support.label}</span>
            </a>
          );
        })()}
        <div className="flex items-start gap-2.5">
          <Volume2 className="h-4 w-4 text-indigo-600 dark:text-indigo-400 mt-0.5 shrink-0" aria-hidden="true" />
          <div className="min-w-0">
            <div className="text-xs font-medium text-zinc-900 dark:text-zinc-100 truncate">
              Microsoft Edge Read Aloud
            </div>
            <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
              24 kHz Neural · MP3 &amp; WAV export
            </div>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block w-64 shrink-0 h-full">{content}</aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-zinc-950/40 backdrop-blur-[1px]"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative w-72 max-w-[82vw] h-full z-10 shadow-xl">{content}</aside>
        </div>
      )}
    </>
  );
}
