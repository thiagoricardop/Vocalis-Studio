export type EngineId = 'edge-read-aloud';

export type ChunkStatus =
  | 'ungenerated'
  | 'waiting'
  | 'generating'
  | 'ready'
  | 'failed'
  | 'cancelled';

export type PlayerStatus =
  | 'idle'
  | 'initializing'
  | 'buffering'
  | 'playing'
  | 'paused'
  | 'completed'
  | 'error';

export type ServiceStage = 'connecting' | 'ready' | 'error';

export type NavSection =
  | 'workspace'
  | 'library'
  | 'voices'
  | 'comparison'
  | 'export'
  | 'settings';

export interface VoiceMetadata {
  id: string;
  name: string;
  engine: EngineId;
  modelVersion: string;
  language: string;
  languageCode: string;
  locale: string;
  accent: string;
  gender: 'Female' | 'Male';
  description: string;
  traits?: string;
  sampleRate: number;
  edgeVoiceName: string;
}

export interface AcademicOptions {
  skipReferences: boolean;
  expandAbbreviations: boolean;
  preserveMathContext: boolean;
  footnoteMode: 'inline' | 'skip' | 'end';
  cleanPageArtifacts: boolean;
}

export interface DocumentSentence {
  id: string;
  paragraphId: string;
  chapterId: string;
  index: number;
  text: string;
  normalizedText: string;
  startOffset: number;
  endOffset: number;
}

export interface DocumentParagraph {
  id: string;
  chapterId: string;
  index: number;
  type: 'heading' | 'paragraph' | 'quote' | 'list-item';
  headingLevel?: number;
  text: string;
  startOffset: number;
  endOffset: number;
  sentenceIds: string[];
}

export interface DocumentChapter {
  id: string;
  index: number;
  title: string;
  paragraphIds: string[];
  startOffset: number;
  endOffset: number;
}

export interface SpeechChunk {
  id: string;
  index: number;
  chapterId: string;
  paragraphIds: string[];
  sentenceIds: string[];
  text: string;
  normalizedText: string;
  contentHash: string;
  startOffset: number;
  endOffset: number;
  estimatedDurationSec: number;
  actualDurationSec?: number;
  status: ChunkStatus;
  error?: string;
  retries: number;
  generationMs?: number;
  rtf?: number;
}

export interface DocumentBookmark {
  id: string;
  label: string;
  paragraphId: string;
  sentenceId: string;
  chunkIndex: number;
  createdAt: number;
  /** True when automatically extracted from Markdown heading/section symbols (#, ##, **). */
  auto?: boolean;
  /** Heading depth (1-4) for visual hierarchy in the Bookmarks panel. */
  level?: number;
}

export interface StudioDocument {
  id: string;
  title: string;
  sourceType: 'text' | 'pdf' | 'epub' | 'docx' | 'markdown' | 'html' | 'url';
  fileName?: string;
  rawText: string;
  chapters: DocumentChapter[];
  paragraphs: DocumentParagraph[];
  sentences: DocumentSentence[];
  chunks: SpeechChunk[];
  wordCount: number;
  charCount: number;
  estimatedDurationSec: number;
  createdAt: number;
  updatedAt: number;
  lastParagraphId?: string;
  lastSentenceId?: string;
  lastChunkIndex?: number;
  bookmarks: DocumentBookmark[];
}

export interface SynthesizedAudio {
  pcm: Float32Array;
  sampleRate: number;
  durationSec: number;
  generationMs: number;
  cacheKey: string;
  mp3Bytes?: Uint8Array;
}

export interface ComparisonSlot {
  slotId: 'A' | 'B' | 'C';
  voiceId: string;
  engine: EngineId;
  status: 'idle' | 'generating' | 'ready' | 'error';
  progress: number;
  error?: string;
  durationSec?: number;
  generationMs?: number;
  cacheKey?: string;
  fromCache?: boolean;
  rating: number;
  notes: string;
  volume: number;
}

export interface ReaderSettings {
  theme: 'light' | 'dark';
  fontFamily: 'serif' | 'sans';
  fontSizePx: number;
  lineHeight: number;
  maxWidthCh: number;
  autoScrollFollow: boolean;
  bufferTargetSec: number;
  defaultMp3Bitrate: 128 | 192 | 256 | 320;
  academicOptions: AcademicOptions;
}

export interface TTSGenerateParams {
  text: string;
  voiceId: string;
  speed?: number;
  signal?: AbortSignal;
}
