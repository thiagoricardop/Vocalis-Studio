import type { AcademicOptions } from '../types';

export const PREPROCESSING_VERSION = '1.0.0';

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
 * Normalizes prose for natural neural TTS pronunciation while preserving
 * technical meaning and never silently truncating content.
 */
export function normalizeTextForSpeech(
  input: string,
  options: AcademicOptions = DEFAULT_ACADEMIC_OPTIONS
): string {
  let text = input;

  // Normalize line endings and unicode quotation marks / dashes
  text = text
    .replace(/\r\n/g, '\n')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2014/g, ' — ')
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
