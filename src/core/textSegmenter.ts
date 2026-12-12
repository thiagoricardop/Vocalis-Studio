import type {
  AcademicOptions,
  DocumentChapter,
  DocumentParagraph,
  DocumentSentence,
  ReaderSettings,
  SpeechChunk,
  StudioDocument,
} from '../types';
import {
  DEFAULT_ACADEMIC_OPTIONS,
  estimateSpeechDurationSec,
  hashString,
  normalizeTextForSpeech,
} from './textNormalizer';

export interface SegmentationConfig {
  /** Compact opening chunk target for fast Time-To-First-Audio (TTFA). */
  initialChunkMaxChars: number;
  /** Larger subsequent chunks for natural prosody and smooth background streaming. */
  steadyChunkMaxChars: number;
  /** Hard safety cap per synthesis request. */
  hardMaxChars: number;
  /** Whether to force a chunk boundary on headings/chapter changes. */
  flushOnHeadings?: boolean;
  /** Optional early flush sentence count cap for chunk 0. */
  earlyFirstChunkCapSentences?: number | null;
  academicOptions: AcademicOptions;
}

export const DEFAULT_SEGMENTATION_CONFIG: SegmentationConfig = {
  initialChunkMaxChars: 550,
  steadyChunkMaxChars: 2200,
  hardMaxChars: 3200,
  flushOnHeadings: false,
  earlyFirstChunkCapSentences: null,
  academicOptions: DEFAULT_ACADEMIC_OPTIONS,
};

/**
 * Returns optimal progressive segmentation limits for Microsoft Edge Read Aloud.
 * Keeps the opening segment compact (~550 chars) for sub-second first audio while packing
 * subsequent segments (~2,200 chars) for natural phrasing and minimal network requests.
 */
export function getSegmentationConfig(
  settings: Pick<ReaderSettings, 'academicOptions'>
): SegmentationConfig {
  return {
    initialChunkMaxChars: 550,
    steadyChunkMaxChars: 2200,
    hardMaxChars: 3200,
    flushOnHeadings: false,
    earlyFirstChunkCapSentences: null,
    academicOptions: settings.academicOptions,
  };
}

interface RawBlock {
  type: 'heading' | 'paragraph' | 'quote' | 'list-item';
  headingLevel?: number;
  text: string;
  startOffset: number;
  endOffset: number;
}

const REFERENCE_SECTION_HEADING = /^(references|bibliography|works cited|acknowledgments?)\s*$/i;

/**
 * Splits a paragraph into sentences while respecting abbreviations like Dr., e.g., U.S., decimal numbers.
 */
export function splitIntoSentences(
  text: string,
  baseOffset = 0
): Array<{ text: string; startOffset: number; endOffset: number }> {
  if (!text.trim()) return [];

  const results: Array<{ text: string; startOffset: number; endOffset: number }> = [];
  const abbrevPattern = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|Fig|Eq|Sec|Ref|Vol|No|Inc|Ltd|Co|U\.S|e\.g|i\.e|al)\.$/i;

  let start = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const isTerminal = ch === '.' || ch === '!' || ch === '?';

    if (isTerminal) {
      // Skip consecutive punctuation like "..." or "?!"
      let endPunct = i;
      while (endPunct + 1 < text.length && /[.!?"'”’)\]]/.test(text[endPunct + 1])) {
        endPunct++;
      }

      const nextChar = text[endPunct + 1];
      const isDecimal = ch === '.' && i > 0 && /\d/.test(text[i - 1]) && nextChar && /\d/.test(nextChar);
      const candidate = text.slice(start, endPunct + 1);
      const isAbbrev = ch === '.' && abbrevPattern.test(candidate.trim());

      if (!isDecimal && !isAbbrev && (!nextChar || /\s/.test(nextChar))) {
        const trimmed = candidate.trim();
        if (trimmed.length > 0) {
          const leadSpaces = candidate.length - candidate.trimStart().length;
          const absStart = baseOffset + start + leadSpaces;
          results.push({
            text: trimmed,
            startOffset: absStart,
            endOffset: absStart + trimmed.length,
          });
        }
        i = endPunct + 1;
        while (i < text.length && /\s/.test(text[i])) i++;
        start = i;
        continue;
      }
    }
    i++;
  }

  if (start < text.length) {
    const tail = text.slice(start);
    const trimmed = tail.trim();
    if (trimmed.length > 0) {
      const leadSpaces = tail.length - tail.trimStart().length;
      const absStart = baseOffset + start + leadSpaces;
      results.push({
        text: trimmed,
        startOffset: absStart,
        endOffset: absStart + trimmed.length,
      });
    }
  }

  return results;
}

/**
 * Splits a single oversized sentence cleanly at clause boundaries (semicolon, comma, dash)
 * only when it exceeds the model's hard character cap.
 */
export function splitOversizedSentence(sentence: string, hardMaxChars: number): string[] {
  if (sentence.length <= hardMaxChars) return [sentence];
  const parts: string[] = [];
  let remaining = sentence.trim();

  while (remaining.length > hardMaxChars) {
    const slice = remaining.slice(0, hardMaxChars);
    let splitIdx = Math.max(
      slice.lastIndexOf('; '),
      slice.lastIndexOf(': '),
      slice.lastIndexOf(' — '),
      slice.lastIndexOf(', ')
    );
    if (splitIdx < Math.floor(hardMaxChars * 0.45)) {
      splitIdx = slice.lastIndexOf(' ');
    }
    if (splitIdx <= 0) {
      splitIdx = hardMaxChars;
    } else {
      splitIdx += 1;
    }
    parts.push(remaining.slice(0, splitIdx).trim());
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining.length > 0) {
    parts.push(remaining);
  }
  return parts;
}

/**
 * Parses raw text (with optional markdown headings / chapter headers) into structured blocks.
 */
function parseRawBlocks(rawText: string): RawBlock[] {
  const normalized = rawText.replace(/\r\n/g, '\n');
  const blocks: RawBlock[] = [];
  const regex = /[^\n]+(?:\n(?!\s*\n)[^\n]+)*/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(normalized)) !== null) {
    const rawBlock = match[0];
    const trimmed = rawBlock.trim();
    if (!trimmed) continue;

    const startOffset = match.index + (rawBlock.length - rawBlock.trimStart().length);
    const endOffset = startOffset + trimmed.length;

    const mdHeading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (mdHeading) {
      blocks.push({
        type: 'heading',
        headingLevel: mdHeading[1].length,
        text: mdHeading[2].trim(),
        startOffset,
        endOffset,
      });
      continue;
    }

    const chapterMatch = trimmed.match(/^(Chapter\s+\d+|Part\s+[IVX\d]+|Section\s+\d+(?:\.\d+)?)\b[:.\-\s]*(.*)$/i);
    if (chapterMatch && trimmed.length < 110 && !trimmed.includes('\n')) {
      blocks.push({
        type: 'heading',
        headingLevel: 2,
        text: trimmed,
        startOffset,
        endOffset,
      });
      continue;
    }

    if (trimmed.startsWith('> ')) {
      blocks.push({
        type: 'quote',
        text: trimmed.replace(/^>\s?/gm, '').trim(),
        startOffset,
        endOffset,
      });
      continue;
    }

    if (/^[-*•]\s+/.test(trimmed)) {
      blocks.push({
        type: 'list-item',
        text: trimmed.replace(/^[-*•]\s+/gm, '').trim(),
        startOffset,
        endOffset,
      });
      continue;
    }

    blocks.push({
      type: 'paragraph',
      text: trimmed.replace(/\n+/g, ' '),
      startOffset,
      endOffset,
    });
  }

  return blocks;
}

/**
 * Builds a complete structured StudioDocument with chapters, paragraphs,
 * sentences, and adaptive speech chunks preserving full bidirectional mappings.
 */
export function buildDocumentStructure(params: {
  id: string;
  title: string;
  rawText: string;
  sourceType: StudioDocument['sourceType'];
  fileName?: string;
  config?: Partial<SegmentationConfig>;
  existingChunks?: SpeechChunk[];
  createdAt?: number;
  bookmarks?: StudioDocument['bookmarks'];
}): StudioDocument {
  const cfg: SegmentationConfig = {
    ...DEFAULT_SEGMENTATION_CONFIG,
    ...params.config,
    academicOptions: {
      ...DEFAULT_ACADEMIC_OPTIONS,
      ...params.config?.academicOptions,
    },
  };

  const blocks = parseRawBlocks(params.rawText);
  const chapters: DocumentChapter[] = [];
  const paragraphs: DocumentParagraph[] = [];
  const sentences: DocumentSentence[] = [];

  let currentChapter: DocumentChapter = {
    id: 'ch_0',
    index: 0,
    title: params.title || 'Introduction',
    paragraphIds: [],
    startOffset: 0,
    endOffset: params.rawText.length,
  };
  chapters.push(currentChapter);

  let skipRemainingAsReferences = false;

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const block = blocks[bIdx];

    if (
      block.type === 'heading' &&
      cfg.academicOptions.skipReferences &&
      REFERENCE_SECTION_HEADING.test(block.text)
    ) {
      skipRemainingAsReferences = true;
      continue;
    }
    if (skipRemainingAsReferences) continue;

    if (block.type === 'heading' && (block.headingLevel ?? 2) <= 2) {
      if (currentChapter.paragraphIds.length === 0 && chapters.length === 1) {
        currentChapter.title = block.text;
        currentChapter.startOffset = block.startOffset;
      } else {
        currentChapter.endOffset = block.startOffset;
        currentChapter = {
          id: `ch_${chapters.length}`,
          index: chapters.length,
          title: block.text,
          paragraphIds: [],
          startOffset: block.startOffset,
          endOffset: params.rawText.length,
        };
        chapters.push(currentChapter);
      }
    }

    const pId = `p_${paragraphs.length}_${hashString(`${paragraphs.length}:${block.text.slice(0, 48)}`)}`;
    const rawSentences = splitIntoSentences(block.text, block.startOffset);
    const pSentenceIds: string[] = [];

    for (const rawSent of rawSentences) {
      const sIndex = sentences.length;
      const sId = `s_${sIndex}_${hashString(`${pId}:${rawSent.text.slice(0, 32)}`)}`;
      const normalizedText = normalizeTextForSpeech(rawSent.text, cfg.academicOptions);
      if (!normalizedText) continue;

      sentences.push({
        id: sId,
        paragraphId: pId,
        chapterId: currentChapter.id,
        index: sIndex,
        text: rawSent.text,
        normalizedText,
        startOffset: rawSent.startOffset,
        endOffset: rawSent.endOffset,
      });
      pSentenceIds.push(sId);
    }

    if (pSentenceIds.length === 0) continue;

    paragraphs.push({
      id: pId,
      chapterId: currentChapter.id,
      index: paragraphs.length,
      type: block.type,
      headingLevel: block.headingLevel,
      text: block.text,
      startOffset: block.startOffset,
      endOffset: block.endOffset,
      sentenceIds: pSentenceIds,
    });
    currentChapter.paragraphIds.push(pId);
  }

  // Build adaptive chunks:
  // - First chunk is kept short (initialChunkMaxChars) for minimum TTFA
  // - Subsequent chunks pack sentences up to steadyChunkMaxChars without splitting sentences mid-way
  // - Paragraph & chapter boundaries flush chunks to preserve natural breath pauses
  const existingByHash = new Map<string, SpeechChunk>();
  if (params.existingChunks) {
    for (const chunk of params.existingChunks) {
      if (chunk.status === 'ready') {
        existingByHash.set(chunk.contentHash, chunk);
      }
    }
  }

  const chunks: SpeechChunk[] = [];
  let accSentences: DocumentSentence[] = [];
  let accParagraphIds: string[] = [];
  let accText = '';
  let accNormalized = '';

  const flushChunk = () => {
    if (accSentences.length === 0) return;
    const index = chunks.length;
    const normalized = accNormalized.trim();
    const contentHash = hashString(normalized);
    const preserved = existingByHash.get(contentHash);

    chunks.push({
      id: `chk_${index}_${contentHash}`,
      index,
      chapterId: accSentences[0].chapterId,
      paragraphIds: Array.from(new Set(accParagraphIds)),
      sentenceIds: accSentences.map((s) => s.id),
      text: accText.trim(),
      normalizedText: normalized,
      contentHash,
      startOffset: accSentences[0].startOffset,
      endOffset: accSentences[accSentences.length - 1].endOffset,
      estimatedDurationSec: estimateSpeechDurationSec(normalized),
      actualDurationSec: preserved?.actualDurationSec,
      status: preserved ? 'ready' : 'ungenerated',
      generationMs: preserved?.generationMs,
      rtf: preserved?.rtf,
      retries: 0,
    });

    accSentences = [];
    accParagraphIds = [];
    accText = '';
    accNormalized = '';
  };

  for (let i = 0; i < sentences.length; i++) {
    const sent = sentences[i];
    const targetMax = chunks.length === 0 ? cfg.initialChunkMaxChars : cfg.steadyChunkMaxChars;

    // Flush on chapter change or heading transitions (skipped when chunk is tiny on cloud engines to save requests)
    if (accSentences.length > 0 && cfg.flushOnHeadings !== false) {
      const prevSent = accSentences[accSentences.length - 1];
      const prevPara = paragraphs.find((p) => p.id === prevSent.paragraphId);
      const currPara = paragraphs.find((p) => p.id === sent.paragraphId);
      if (
        prevSent.chapterId !== sent.chapterId ||
        prevPara?.type === 'heading' ||
        currPara?.type === 'heading'
      ) {
        flushChunk();
      }
    }

    // Handle abnormally long single sentences exceeding hardMaxChars
    if (sent.normalizedText.length > cfg.hardMaxChars) {
      flushChunk();
      const subParts = splitOversizedSentence(sent.normalizedText, cfg.hardMaxChars);
      for (const part of subParts) {
        const index = chunks.length;
        const contentHash = hashString(part);
        const preserved = existingByHash.get(contentHash);
        chunks.push({
          id: `chk_${index}_${contentHash}`,
          index,
          chapterId: sent.chapterId,
          paragraphIds: [sent.paragraphId],
          sentenceIds: [sent.id],
          text: part,
          normalizedText: part,
          contentHash,
          startOffset: sent.startOffset,
          endOffset: sent.endOffset,
          estimatedDurationSec: estimateSpeechDurationSec(part),
          actualDurationSec: preserved?.actualDurationSec,
          status: preserved ? 'ready' : 'ungenerated',
          generationMs: preserved?.generationMs,
          rtf: preserved?.rtf,
          retries: 0,
        });
      }
      continue;
    }

    const projectedLen = accNormalized.length + (accNormalized ? 1 : 0) + sent.normalizedText.length;
    if (accSentences.length > 0 && projectedLen > targetMax) {
      flushChunk();
    }

    accSentences.push(sent);
    accParagraphIds.push(sent.paragraphId);
    accText = accText ? `${accText} ${sent.text}` : sent.text;
    accNormalized = accNormalized ? `${accNormalized} ${sent.normalizedText}` : sent.normalizedText;

    // For chunk 0 on local engines, keep it snappy (at most 2 sentences) so first audio plays fast
    if (
      chunks.length === 0 &&
      cfg.earlyFirstChunkCapSentences &&
      accSentences.length >= cfg.earlyFirstChunkCapSentences &&
      accNormalized.length >= 90
    ) {
      flushChunk();
    }
  }
  flushChunk();

  const words = params.rawText.trim().split(/\s+/).filter(Boolean).length;
  const estimatedDurationSec = chunks.reduce(
    (sum, c) => sum + (c.actualDurationSec ?? c.estimatedDurationSec),
    0
  );

  const now = Date.now();
  return {
    id: params.id,
    title: params.title,
    sourceType: params.sourceType,
    fileName: params.fileName,
    rawText: params.rawText,
    chapters,
    paragraphs,
    sentences,
    chunks,
    wordCount: words,
    charCount: params.rawText.length,
    estimatedDurationSec,
    createdAt: params.createdAt ?? now,
    updatedAt: now,
    bookmarks: params.bookmarks ?? [],
  };
}

/**
 * Resolves the chunk index containing a given paragraph, sentence, or chapter ID.
 */
export function resolveChunkIndexForTarget(
  doc: StudioDocument,
  target: { chapterId?: string; paragraphId?: string; sentenceId?: string }
): number {
  if (target.sentenceId) {
    const idx = doc.chunks.findIndex((c) => c.sentenceIds.includes(target.sentenceId!));
    if (idx >= 0) return idx;
  }
  if (target.paragraphId) {
    const idx = doc.chunks.findIndex((c) => c.paragraphIds.includes(target.paragraphId!));
    if (idx >= 0) return idx;
  }
  if (target.chapterId) {
    const idx = doc.chunks.findIndex((c) => c.chapterId === target.chapterId);
    if (idx >= 0) return idx;
  }
  return 0;
}

/**
 * Estimates the proportional starting offset ratio [0, 0.98] of a target sentence or
 * paragraph inside an already-synthesized multi-sentence chunk, enabling instant zero-API-call
 * seeking when the user clicks "Play from here" inside a cached chunk.
 */
export function estimateTargetOffsetRatioInChunk(
  doc: StudioDocument,
  chunk: SpeechChunk,
  target: { paragraphId?: string; sentenceId?: string }
): number {
  if (chunk.sentenceIds.length <= 1) return 0;

  const sentenceObjs = chunk.sentenceIds
    .map((id) => doc.sentences.find((s) => s.id === id))
    .filter((s): s is DocumentSentence => Boolean(s));

  if (sentenceObjs.length <= 1) return 0;

  let targetIdx = -1;
  if (target.sentenceId) {
    targetIdx = sentenceObjs.findIndex((s) => s.id === target.sentenceId);
  }
  if (targetIdx < 0 && target.paragraphId) {
    targetIdx = sentenceObjs.findIndex((s) => s.paragraphId === target.paragraphId);
  }
  if (targetIdx <= 0) return 0;

  const totalLen = sentenceObjs.reduce((acc, s) => acc + Math.max(1, s.normalizedText.length), 0);
  if (totalLen <= 0) return 0;

  let charsBefore = 0;
  for (let i = 0; i < targetIdx; i++) {
    charsBefore += Math.max(1, sentenceObjs[i].normalizedText.length);
  }
  return Math.max(0, Math.min(0.96, charsBefore / totalLen));
}

/**
 * Splits an ungenerated chunk cleanly at the target sentence or paragraph boundary
 * so "Play from here" starts on the exact first word of the chosen passage without
 * reading earlier paragraphs or wasting API synthesis on text before the user's cursor.
 */
export function splitChunkAtTarget(
  doc: StudioDocument,
  chunkIndex: number,
  target: { paragraphId?: string; sentenceId?: string }
): { doc: StudioDocument; targetChunkIndex: number; didSplit: boolean } {
  const chunk = doc.chunks[chunkIndex];
  if (!chunk || chunk.sentenceIds.length <= 1) {
    return { doc, targetChunkIndex: chunkIndex, didSplit: false };
  }

  const sentenceObjs = chunk.sentenceIds
    .map((id) => doc.sentences.find((s) => s.id === id))
    .filter((s): s is DocumentSentence => Boolean(s));

  let splitPos = -1;
  if (target.sentenceId) {
    splitPos = sentenceObjs.findIndex((s) => s.id === target.sentenceId);
  }
  if (splitPos < 0 && target.paragraphId) {
    splitPos = sentenceObjs.findIndex((s) => s.paragraphId === target.paragraphId);
  }

  // Already starts at the requested sentence/paragraph — no split needed
  if (splitPos <= 0) {
    return { doc, targetChunkIndex: chunkIndex, didSplit: false };
  }

  const beforeSents = sentenceObjs.slice(0, splitPos);
  const afterSents = sentenceObjs.slice(splitPos);

  const buildSubChunk = (sents: DocumentSentence[], idx: number): SpeechChunk => {
    const text = sents.map((s) => s.text).join(' ').trim();
    const normalized = sents.map((s) => s.normalizedText).join(' ').trim();
    const contentHash = hashString(normalized);
    return {
      id: `chk_${idx}_${contentHash}`,
      index: idx,
      chapterId: sents[0].chapterId,
      paragraphIds: Array.from(new Set(sents.map((s) => s.paragraphId))),
      sentenceIds: sents.map((s) => s.id),
      text,
      normalizedText: normalized,
      contentHash,
      startOffset: sents[0].startOffset,
      endOffset: sents[sents.length - 1].endOffset,
      estimatedDurationSec: estimateSpeechDurationSec(normalized),
      status: 'ungenerated',
      retries: 0,
    };
  };

  const beforeChunk = buildSubChunk(beforeSents, chunkIndex);
  const afterChunk = buildSubChunk(afterSents, chunkIndex + 1);

  const nextChunks: SpeechChunk[] = [
    ...doc.chunks.slice(0, chunkIndex),
    beforeChunk,
    afterChunk,
    ...doc.chunks.slice(chunkIndex + 1),
  ].map((c, idx) => ({
    ...c,
    index: idx,
    id: `chk_${idx}_${c.contentHash}`,
  }));

  return {
    doc: {
      ...doc,
      chunks: nextChunks,
      updatedAt: Date.now(),
    },
    targetChunkIndex: chunkIndex + 1,
    didSplit: true,
  };
}

/**
 * Estimates which sentence within a multi-sentence chunk is currently being spoken,
 * proportionally mapped by normalized character length (explicitly an estimate when
 * the TTS engine does not return word/phoneme timestamps).
 */
export function estimateActiveSentenceInChunk(
  doc: StudioDocument,
  chunk: SpeechChunk,
  chunkProgressRatio: number
): string | null {
  if (chunk.sentenceIds.length === 0) return null;
  if (chunk.sentenceIds.length === 1) return chunk.sentenceIds[0];

  const clamped = Math.max(0, Math.min(0.999, chunkProgressRatio));
  const sentenceObjs = chunk.sentenceIds
    .map((id) => doc.sentences.find((s) => s.id === id))
    .filter((s): s is DocumentSentence => Boolean(s));

  if (sentenceObjs.length === 0) return chunk.sentenceIds[0];

  const totalLen = sentenceObjs.reduce((acc, s) => acc + Math.max(1, s.normalizedText.length), 0);
  let cursor = 0;
  for (const s of sentenceObjs) {
    const share = Math.max(1, s.normalizedText.length) / totalLen;
    if (clamped <= cursor + share) {
      return s.id;
    }
    cursor += share;
  }
  return sentenceObjs[sentenceObjs.length - 1].id;
}
