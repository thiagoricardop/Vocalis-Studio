import DOMPurify from 'dompurify';
import JSZip from 'jszip';
import mammoth from 'mammoth';
import { marked } from 'marked';
import type { StudioDocument } from '../types';

const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB safety cap

export interface ParsedImportResult {
  title: string;
  rawText: string;
  sourceType: StudioDocument['sourceType'];
  fileName?: string;
}

/**
 * Strips HTML safely via DOMPurify and converts semantic headings/paragraphs
 * into clean Markdown-like block text preserving chapter and paragraph boundaries.
 */
export function extractStructuredTextFromHtml(html: string): string {
  const clean = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'h1', 'h2', 'h3', 'h4', 'p', 'blockquote', 'li', 'ul', 'ol', 'div', 'section', 'article', 'br',
    ],
    ALLOWED_ATTR: [],
  });

  if (typeof DOMParser === 'undefined') {
    return clean.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }

  const parser = new DOMParser();
  const doc = parser.parseFromString(clean, 'text/html');
  const lines: string[] = [];

  const walk = (node: Node) => {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toLowerCase();

    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
      const level = Number(tag[1]);
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) lines.push(`${'#'.repeat(level)} ${text}`);
      return;
    }

    if (tag === 'p') {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) lines.push(text);
      return;
    }

    if (tag === 'blockquote') {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) lines.push(`> ${text}`);
      return;
    }

    if (tag === 'li') {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text) lines.push(`- ${text}`);
      return;
    }

    // Recurse into containers
    for (const child of Array.from(el.children)) {
      walk(child);
    }
  };

  walk(doc.body);

  if (lines.length === 0) {
    return (doc.body.textContent || '').replace(/\s+\n/g, '\n').trim();
  }

  return lines.join('\n\n');
}

async function parsePdfFile(file: File): Promise<string> {
  const pdfjs = await import('pdfjs-dist');
  // Configure worker lazily from pdfjs-dist bundle URL
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/build/pdf.worker.min.mjs',
      import.meta.url
    ).toString();
  }

  const arrayBuffer = await file.arrayBuffer();
  const loadingTask = pdfjs.getDocument({ data: new Uint8Array(arrayBuffer) });
  const pdf = await loadingTask.promise;

  const pageBlocks: string[] = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    let lastY: number | null = null;
    const lines: string[] = [];
    let currentLine = '';

    for (const item of content.items) {
      if (!('str' in item)) continue;
      const y = Array.isArray(item.transform) ? Math.round(item.transform[5]) : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 6) {
        if (currentLine.trim()) lines.push(currentLine.trim());
        currentLine = item.str;
      } else {
        currentLine += (currentLine && !currentLine.endsWith(' ') && !item.str.startsWith(' ') ? ' ' : '') + item.str;
      }
      lastY = y;
    }
    if (currentLine.trim()) lines.push(currentLine.trim());

    // Reconstruct paragraphs from PDF lines
    const merged = lines.join('\n').replace(/-\n([a-z])/g, '$1');
    if (merged.trim()) {
      pageBlocks.push(merged.trim());
    }
  }

  return pageBlocks.join('\n\n');
}

async function parseDocxFile(file: File): Promise<string> {
  const arrayBuffer = await file.arrayBuffer();
  const result = await mammoth.convertToHtml({ arrayBuffer });
  return extractStructuredTextFromHtml(result.value);
}

async function parseEpubFile(file: File): Promise<{ title: string; text: string }> {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());

  // Locate OPF via META-INF/container.xml
  const containerFile = zip.file('META-INF/container.xml');
  let opfPath = '';
  if (containerFile) {
    const xml = await containerFile.async('text');
    const match = xml.match(/full-path="([^"]+)"/i);
    if (match) opfPath = match[1];
  }

  let title = file.name.replace(/\.epub$/i, '');
  const orderedPaths: string[] = [];

  if (opfPath && zip.file(opfPath)) {
    const opfXml = await zip.file(opfPath)!.async('text');
    const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
    const parser = new DOMParser();
    const opfDoc = parser.parseFromString(opfXml, 'application/xml');

    const titleNode = opfDoc.querySelector('metadata title, dc\\:title, title');
    if (titleNode?.textContent?.trim()) {
      title = titleNode.textContent.trim();
    }

    const manifestMap = new Map<string, string>();
    opfDoc.querySelectorAll('manifest item').forEach((item) => {
      const id = item.getAttribute('id');
      const href = item.getAttribute('href');
      if (id && href) manifestMap.set(id, opfDir + href);
    });

    opfDoc.querySelectorAll('spine itemref').forEach((ref) => {
      const idref = ref.getAttribute('idref');
      if (idref && manifestMap.has(idref)) {
        orderedPaths.push(manifestMap.get(idref)!);
      }
    });
  }

  // Fallback: collect all xhtml/html files alphabetically
  if (orderedPaths.length === 0) {
    zip.forEach((relPath) => {
      if (/\.(xhtml|html|htm)$/i.test(relPath) && !/toc|nav/i.test(relPath)) {
        orderedPaths.push(relPath);
      }
    });
    orderedPaths.sort();
  }

  const chapterTexts: string[] = [];
  for (const path of orderedPaths) {
    const entry = zip.file(path) ?? zip.file(decodeURIComponent(path));
    if (!entry) continue;
    const html = await entry.async('text');
    const extracted = extractStructuredTextFromHtml(html);
    if (extracted.trim().length > 20) {
      chapterTexts.push(extracted.trim());
    }
  }

  return { title, text: chapterTexts.join('\n\n') };
}

export async function parseUploadedDocument(file: File): Promise<ParsedImportResult> {
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`File exceeds the 50 MB local safety limit (${(file.size / 1024 / 1024).toFixed(1)} MB).`);
  }

  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const baseTitle = file.name.replace(/\.[^.]+$/, '');

  if (ext === 'pdf' || file.type === 'application/pdf') {
    const rawText = await parsePdfFile(file);
    if (!rawText.trim()) {
      throw new Error('No extractable text layer found in this PDF. Scanned PDFs require OCR before speech synthesis.');
    }
    return { title: baseTitle, rawText, sourceType: 'pdf', fileName: file.name };
  }

  if (ext === 'epub' || file.type === 'application/epub+zip') {
    const { title, text } = await parseEpubFile(file);
    if (!text.trim()) throw new Error('Could not extract readable chapter text from this EPUB.');
    return { title, rawText: text, sourceType: 'epub', fileName: file.name };
  }

  if (ext === 'docx' || file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const rawText = await parseDocxFile(file);
    if (!rawText.trim()) throw new Error('No readable text found inside this DOCX file.');
    return { title: baseTitle, rawText, sourceType: 'docx', fileName: file.name };
  }

  if (ext === 'html' || ext === 'htm' || file.type === 'text/html') {
    const html = await file.text();
    const rawText = extractStructuredTextFromHtml(html);
    return { title: baseTitle, rawText, sourceType: 'html', fileName: file.name };
  }

  if (ext === 'md' || ext === 'markdown') {
    const md = await file.text();
    // Preserve markdown headings while cleaning inline link/code syntax via marked + DOMPurify
    const rendered = await marked.parse(md);
    const rawText = extractStructuredTextFromHtml(rendered);
    return { title: baseTitle, rawText: rawText || md, sourceType: 'markdown', fileName: file.name };
  }

  if (ext === 'txt' || file.type.startsWith('text/')) {
    const rawText = await file.text();
    return { title: baseTitle, rawText, sourceType: 'text', fileName: file.name };
  }

  throw new Error(`Unsupported file format ".${ext}". Supported formats: PDF, EPUB, DOCX, TXT, Markdown, HTML.`);
}
