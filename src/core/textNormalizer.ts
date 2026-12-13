import type { AcademicOptions } from '../types';

export const PREPROCESSING_VERSION = '1.2.0';

export const DEFAULT_ACADEMIC_OPTIONS: AcademicOptions = {
  skipReferences: false,
  expandAbbreviations: true,
  preserveMathContext: true,
  footnoteMode: 'inline',
  cleanPageArtifacts: true,
};

const COMMON_ABBREVIATIONS: Array<[RegExp, string]> = [
  [/\be\.g\.,?/gi, 'for example,'],
  [/\bi\.e\.,?/gi, 'that is,'],
  [/\bet al\./gi, 'and others'],
  [/\bvs\./gi, 'versus'],
  [/\bDr\./g, 'Doctor'],
  [/\bProf\./g, 'Professor'],
  [/\bFig\.\s*(\d+)/gi, 'Figure $1'],
  [/\bEq\.\s*(\d+)/gi, 'Equation $1'],
  [/\bSec\.\s*(\d+)/gi, 'Section $1'],
  [/\bRef\.\s*(\d+)/gi, 'Reference $1'],
  [/\bapprox\./gi, 'approximately'],
];

const MATH_SYMBOLS: Array<[RegExp, string]> = [
  [/≥/g, ' greater than or equal to '],
  [/≤/g, ' less than or equal to '],
  [/≠/g, ' not equal to '],
  [/≈/g, ' approximately equal to '],
  [/±/g, ' plus or minus '],
  [/×/g, ' times '],
  [/÷/g, ' divided by '],
  [/∞/g, ' infinity '],
  [/α/g, ' alpha '],
  [/β/g, ' beta '],
  [/γ/g, ' gamma '],
  [/δ/g, ' delta '],
  [/λ/g, ' lambda '],
  [/μ/g, ' mu '],
  [/σ/g, ' sigma '],
  [/π/g, ' pi '],
  [/∑/g, ' sum of '],
  [/→/g, ' maps to '],
];

/**
 * Strips Markdown syntax (#, ##, **, *, __, _, `, ~~, links, images, quotes,
 * horizontal rules, fenced code markers, escaped symbols) so formatting characters
 * are never shown raw or spoken aloud by TTS, while preserving snake_case identifiers
 * and arithmetic operators like `2 * 3`.
 */
export function stripMarkdownFormatting(input: string): string {
  let text = input
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/＃/g, '#');

  // Unescape Markdown backslash escapes like \#, \*, \_, \-, \[
  text = text.replace(/\\([#*_`~\[\]()>+\-!|])/g, '$1');

  // Remove fenced code block delimiter lines (```lang / ~~~) without dropping code body
  text = text.replace(/^[ \t]*(?:```+|~~~+)[^\n]*$/gm, '');

  // Remove standalone horizontal rules (---, ***, ___)
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '');

  // Strip leading Markdown heading markers (# through ######) and optional closing hashes
  text = text.replace(/^[ \t]*#{1,6}(?:[ \t]+|(?=[^#\s]))(.+?)[ \t]*#*[ \t]*$/gm, '$1');

  // Strip leading blockquote markers
  text = text.replace(/^[ \t]*>[ \t]?/gm, '');

  // Strip unordered list bullets at start of lines (-, *, +, •) — never match **bold**
  text = text.replace(/^[ \t]*(?:[-+•]|\*(?!\*))[ \t]+/gm, '');

  // Markdown images ![alt](url) -> alt
  text = text.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1');

  // Markdown links [label](url) -> label
  text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

  // Inline code `snippet` -> snippet
  text = text.replace(/`+([^`]+)`+/g, '$1');

  // Bold + italic ***text*** or ___text___
  text = text.replace(/\*\*\*([\s\S]+?)\*\*\*/g, '$1');
  text = text.replace(/(^|[^\w])___([\s\S]+?)___(?=$|[^\w])/g, '$1$2');

  // Bold **text** or __text__
  text = text.replace(/\*\*([\s\S]+?)\*\*/g, '$1');
  text = text.replace(/(^|[^\w])__([\s\S]+?)__(?=$|[^\w])/g, '$1$2');

  // Strikethrough ~~text~~
  text = text.replace(/~~([\s\S]+?)~~/g, '$1');

  // Italic *text* (only when non-space inside so arithmetic like 2 * 3 stays intact)
  text = text.replace(/(^|[\s([{"'—–-])\*([^*\s](?:[^*]*?[^*\s])?)\*(?=$|[\s.,!?;:)\]}"'—–-])/g, '$1$2');

  // Italic _text_ (at non-word boundaries so snake_case_identifiers stay intact)
  text = text.replace(/(^|[\s([{"'—–-])_([^_\s](?:[^_]*?[^_\s])?)_(?=$|[\s.,!?;:)\]}"'—–-])/g, '$1$2');

  // Clean any leftover stray double/triple asterisks from unclosed bold markers
  text = text.replace(/\*{2,}/g, '');

  return text;
}

/**
 * Normalizes prose for natural neural TTS pronunciation while preserving
 * technical meaning and never silently truncating content.
 */
export function normalizeTextForSpeech(
  input: string,
  options: AcademicOptions = DEFAULT_ACADEMIC_OPTIONS
): string {
  let text = stripMarkdownFormatting(input);

  // Normalize line endings and unicode quotation marks / dashes
  text = text
    .replace(/\r\n/g, '\n')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2014/g, ', ')
    .replace(/\u2013/g, ' to ')
    .replace(/\u00A0/g, ' ');

  // Remove standalone page number artifacts (e.g. "Page 12 of 40" or "- 14 -")
  if (options.cleanPageArtifacts) {
    text = text
      .replace(/^\s*Page\s+\d+(\s+of\s+\d+)?\s*$/gim, '')
      .replace(/^\s*[-–—]\s*\d+\s*[-–—]\s*$/gm, '');
  }

  // Handle inline numeric citation brackets like [1], [12, 14]
  if (options.skipReferences) {
    text = text.replace(/\[\d+(?:[\s,–-]+\d+)*\]/g, '');
  }

  // Footnote markers like [^1] or superscript digits
  if (options.footnoteMode === 'skip') {
    text = text.replace(/\[\^\d+\]/g, '');
  } else {
    text = text.replace(/\[\^(\d+)\]/g, ' (footnote $1) ');
  }

  // Convert bare URLs into clean spoken hostnames
  text = text.replace(/https?:\/\/(?:www\.)?([a-zA-Z0-9.-]+)(?:\/[^\s)]*)?/g, '$1');

  // Preserve math context with spoken operators instead of dropping equations
  if (options.preserveMathContext) {
    for (const [pattern, replacement] of MATH_SYMBOLS) {
      text = text.replace(pattern, replacement);
    }
    // Simple LaTeX inline markers $x$ -> x
    text = text.replace(/\$([^$]{1,80})\$/g, (_match, expr: string) => {
      return expr
        .replace(/\\frac\{([^}]+)\}\{([^}]+)\}/g, '$1 over $2')
        .replace(/\\sqrt\{([^}]+)\}/g, 'square root of $1')
        .replace(/\^2\b/g, ' squared')
        .replace(/\^3\b/g, ' cubed')
        .replace(/[_\\{}]/g, ' ');
    });
  }

  // Expand common academic/editorial abbreviations
  if (options.expandAbbreviations) {
    for (const [pattern, replacement] of COMMON_ABBREVIATIONS) {
      text = text.replace(pattern, replacement);
    }
  }

  // Clean excessive whitespace while preserving sentence punctuation
  text = text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();

  return text;
}

/**
 * Deterministic fast FNV-1a 32-bit hash for stable chunk IDs & cache keys.
 */
export function hashString(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Builds a deterministic audio cache key so identical text + voice + settings
 * never regenerate unnecessarily.
 */
export function buildAudioCacheKey(params: {
  normalizedText: string;
  engine: string;
  modelVersion: string;
  voiceId: string;
  speed: number;
  preprocessingVersion?: string;
}): string {
  const payload = [
    params.engine,
    params.modelVersion,
    params.voiceId,
    params.speed.toFixed(2),
    params.preprocessingVersion ?? PREPROCESSING_VERSION,
    params.normalizedText,
  ].join('|');
  return `aud_${hashString(payload)}_${params.normalizedText.length}`;
}

export function estimateSpeechDurationSec(text: string, wordsPerMinute = 158): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  if (words === 0) return 0;
  return Math.max(0.6, (words / wordsPerMinute) * 60);
}
