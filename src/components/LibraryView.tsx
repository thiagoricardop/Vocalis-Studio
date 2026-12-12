import { BookOpen, FileText, Globe, Menu, Trash2, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import {
  extractStructuredTextFromHtml,
  parseUploadedDocument,
} from '../core/documentParser';
import { useVocalisStore } from '../store/useVocalisStore';
import { formatDuration } from '../utils/format';

interface LibraryViewProps {
  onOpenMobileMenu: () => void;
}

export function LibraryView({ onOpenMobileMenu }: LibraryViewProps) {
  const documents = useVocalisStore((s) => s.documents);
  const selectDocument = useVocalisStore((s) => s.selectDocument);
  const deleteDocument = useVocalisStore((s) => s.deleteDocument);
  const createNewDocument = useVocalisStore((s) => s.createNewDocument);
  const setNotice = useVocalisStore((s) => s.setNotice);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [urlInput, setUrlInput] = useState('');
  const [isImporting, setIsImporting] = useState(false);

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setIsImporting(true);
    try {
      const file = files[0];
      const parsed = await parseUploadedDocument(file);
      createNewDocument(parsed.title, parsed.rawText, parsed.sourceType, parsed.fileName);
      setNotice({
        type: 'success',
        message: `Imported "${parsed.title}" (${parsed.sourceType.toUpperCase()}).`,
      });
    } catch (err) {
      setNotice({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to parse uploaded file.',
      });
    } finally {
      setIsImporting(false);
    }
  };

  const handleUrlImport = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = urlInput.trim();
    if (!target) return;
    setIsImporting(true);
    try {
      const parsedUrl = new URL(target);
      if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
        throw new Error('Only http:// and https:// URLs are supported.');
      }
      const res = await fetch(parsedUrl.toString());
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      const extracted = extractStructuredTextFromHtml(html);
      if (extracted.length < 40) {
        throw new Error('Could not extract readable article body from that page.');
      }
      createNewDocument(parsedUrl.hostname + parsedUrl.pathname, extracted, 'url');
      setUrlInput('');
      setNotice({ type: 'success', message: `Extracted article from ${parsedUrl.hostname}.` });
    } catch {
      setNotice({
        type: 'warning',
        message:
          'Direct browser fetch was blocked by the remote site’s access policy. Save the page as HTML or paste its text into the editor instead.',
      });
    } finally {
      setIsImporting(false);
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
            Document Library
          </h1>
          <span className="hidden sm:inline text-xs text-zinc-500 dark:text-zinc-400 tabular-nums">
            · {documents.length} saved {documents.length === 1 ? 'document' : 'documents'}
          </span>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-5 sm:p-8">
        <div className="max-w-5xl mx-auto space-y-8">
          {/* Import Zone */}
          <section className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                void handleFiles(e.dataTransfer.files);
              }}
              className="rounded-xl border border-dashed border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 p-6 flex flex-col items-start justify-between gap-4"
            >
              <div>
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  Import Document
                </h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 leading-relaxed">
                  Parsed directly in your browser with automatic chapter and paragraph detection. Supports PDF, EPUB, DOCX, Markdown, HTML, and TXT up to 50 MB.
                </p>
              </div>
              <input
                ref={fileInputRef}
                type="file"
                accept=".pdf,.epub,.docx,.txt,.md,.markdown,.html,.htm"
                className="hidden"
                onChange={(e) => {
                  void handleFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={isImporting}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-50"
              >
                <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                {isImporting ? 'Importing…' : 'Choose File or Drop Here'}
              </button>
            </div>

            <form
              onSubmit={(e) => void handleUrlImport(e)}
              className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 flex flex-col justify-between gap-4"
            >
              <div>
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
                  <Globe className="h-4 w-4 text-zinc-500" aria-hidden="true" />
                  Extract Web Article URL
                </h2>
                <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 leading-relaxed">
                  Extracts clean article text from publicly accessible web pages. For restricted sites, save the page as HTML and import it on the left.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <input
                  type="url"
                  aria-label="Web article URL"
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="https://example.org/article.html"
                  className="flex-1 px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100"
                />
                <button
                  type="submit"
                  disabled={isImporting || !urlInput.trim()}
                  className="px-3.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 disabled:opacity-40 whitespace-nowrap"
                >
                  Extract
                </button>
              </div>
            </form>
          </section>

          {/* Saved Local Projects */}
          <section className="space-y-3">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Saved Documents
            </h2>
            <div className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800">
              {documents.length === 0 ? (
                <div className="p-8 text-center space-y-3">
                  <FileText className="h-6 w-6 mx-auto text-zinc-400" aria-hidden="true" />
                  <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                    Your library is empty
                  </div>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-sm mx-auto">
                    Import a PDF, EPUB, DOCX, Markdown, HTML, or TXT file above, or start a blank document in the workspace.
                  </p>
                  <button
                    type="button"
                    onClick={() => createNewDocument()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white"
                  >
                    Create Blank Document
                  </button>
                </div>
              ) : (
                documents.map((doc) => {
                  const readyCount = doc.chunks.filter((c) => c.status === 'ready').length;
                  return (
                    <div
                      key={doc.id}
                      className="p-4 flex flex-wrap items-center justify-between gap-4 hover:bg-zinc-50 dark:hover:bg-zinc-800/40 transition-colors"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <FileText className="h-4 w-4 text-zinc-400 shrink-0" aria-hidden="true" />
                          <h3 className="text-sm font-medium text-zinc-900 dark:text-zinc-100 truncate">
                            {doc.title}
                          </h3>
                        </div>
                        <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-1 tabular-nums">
                          {doc.sourceType.toUpperCase()} · {doc.chapters.length} chapters ·{' '}
                          {doc.wordCount.toLocaleString()} words · ~{formatDuration(doc.estimatedDurationSec)} ·{' '}
                          {readyCount}/{doc.chunks.length} segments cached
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => selectDocument(doc.id)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 hover:opacity-90 whitespace-nowrap"
                        >
                          <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
                          Open &amp; Resume
                        </button>
                        <button
                          type="button"
                          onClick={() => deleteDocument(doc.id)}
                          aria-label={`Delete ${doc.title}`}
                          className="p-1.5 rounded-lg text-zinc-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/40"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
