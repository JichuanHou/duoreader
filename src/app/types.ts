export type ThemeId = "paper" | "night" | "forest";

export type BlockKind =
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "h5"
  | "h6"
  | "p"
  | "li"
  | "blockquote"
  | "pre"
  | "img"
  | "hr"
  | "table"
  | "figure"
  | "generic";

export interface TocItem {
  id: string;
  label: string;
  chapterId: string;
  order: number;
}

export interface TableMeta {
  rows: string[][];
}

export interface ImageMeta {
  src: string;
  alt?: string;
}

export interface NormalizedBlock {
  blockId: string;
  kind: BlockKind;
  tagName: string;
  sourceHtml: string;
  sourceText: string;
  translatable: boolean;
  order: number;
  sentenceIds?: string[];
  meta?: TableMeta | ImageMeta;
}

export interface BookRecord {
  id: string;
  fileName: string;
  fileSize: number;
  fileBlob: Blob;
  title: string;
  author: string;
  language?: string;
  coverDataUrl?: string;
  toc: TocItem[];
  createdAt: string;
  updatedAt: string;
}

export interface ChapterRecord {
  id: string;
  bookId: string;
  chapterId: string;
  href: string;
  title: string;
  order: number;
  styleText: string;
  bodyClassName?: string;
  bodyStyle?: string;
  bodyDir?: string;
  bodyLang?: string;
  blocks: NormalizedBlock[];
  parserVersion?: number;
}

export interface SentenceToken {
  id: string;
  text: string;
  order: number;
}

export type GlossaryScope = "global" | "book";

/**
 * "proposed" terms come from a scan and already steer translation; the reader
 * only has to correct the wrong ones. "dismissed" keeps a rejected term out of
 * the prompt without letting a later scan resurrect it. Entries written before
 * this field existed are read as "confirmed".
 */
export type TermStatus = "confirmed" | "proposed" | "dismissed";
export type TermOrigin = "manual" | "selection" | "scan" | "wikidata";

export interface GlossaryEntry {
  id: string;
  scope: GlossaryScope;
  bookId?: string;
  sourceTerm: string;
  targetTerm: string;
  /**
   * The language this wording is for. Entries written before this field
   * existed carry no language and are treated as matching whatever is
   * selected, so old glossaries keep working until they are next edited.
   */
  targetLanguage?: string;
  note?: string;
  status?: TermStatus;
  origin?: TermOrigin;
  category?: BookEntityCategory;
  aliases?: string[];
  /**
   * The rendering that lost. A lookup and the model reading the page can name
   * different entities — Rollo is a Viking count to Wikidata and a psychologist
   * in this book — and no rule tells them apart, so the loser is kept and shown
   * rather than silently discarded.
   */
  alternateTargetTerm?: string;
  /**
   * The chapter whose scan proposed this term. A proposal is only shown and
   * only steers translation inside that chapter: the reader has not seen the
   * name anywhere else yet and cannot judge a guess about it. Ruling on the
   * term clears this and makes it book-wide.
   */
  chapterId?: string;
  updatedAt: string;
}

export type BookEntityCategory = "person" | "place" | "organization" | "artifact" | "concept" | "other";

export interface BookEntityRecord {
  sourceTerm: string;
  targetTerm: string;
  category: BookEntityCategory;
  summary: string;
  aliases?: string[];
}

export type BookEntityAnalysisStatus = "idle" | "running" | "completed" | "failed";

/**
 * Bookkeeping for term scanning. The terms themselves live in glossaryEntries
 * as proposals, so this record is only the job, never a second term store.
 */
export interface BookEntityAnalysisRecord {
  id: string;
  bookId: string;
  targetLanguage: string;
  model: string;
  status: BookEntityAnalysisStatus;
  termCount: number;
  /** Chapters already mined for terms, so each is scanned at most once. */
  scannedChapterIds?: string[];
  lastError?: string;
  updatedAt: string;
}

export interface ProgressRecord {
  bookId: string;
  chapterId: string;
  blockId: string;
  intraBlockOffset: number;
  updatedAt: string;
}

export interface AppSettings {
  id: "global";
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  pagePadding: number;
  theme: ThemeId;
  targetLanguage: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  updatedAt: string;
}

export type TranslationSegmentStatus = "pending" | "completed" | "failed";
/**
 * "resume" translates whatever is missing, "retryFailed" only the failures, and
 * "retranslate" redoes every block even when a cached translation exists.
 */
export type TranslationRunMode = "resume" | "retryFailed" | "retranslate";
export type TranslationJobStatus =
  | "idle"
  | "running"
  | "completed"
  | "partial"
  | "cancelled"
  | "failed";

export interface TranslationJobRecord {
  id: string;
  bookId: string;
  chapterId: string;
  targetLanguage: string;
  model: string;
  promptHash: string;
  totalBatches: number;
  completedBatches: number;
  totalBlocks: number;
  completedBlocks: number;
  failedBlocks: number;
  status: TranslationJobStatus;
  activeBatchIndex: number;
  lastError?: string;
  updatedAt: string;
}

export interface TranslationSegmentRecord {
  id: string;
  bookId: string;
  chapterId: string;
  targetLanguage: string;
  model: string;
  promptHash: string;
  blockId: string;
  translatedText: string;
  status: TranslationSegmentStatus;
  error?: string;
  updatedAt: string;
}

export interface TranslationBlockInput {
  blockId: string;
  kind: BlockKind;
  sourceText: string;
}

export interface TranslationBatchResult {
  blockId: string;
  translatedText: string;
}

export interface TranslationProgressSnapshot {
  totalBatches: number;
  completedBatches: number;
  totalBlocks: number;
  completedBlocks: number;
  failedBlocks: number;
  activeBatchIndex: number;
  status: TranslationJobStatus;
  lastError?: string;
  streamText?: string;
}

export interface TranslationBatchUpdate {
  /** Present only when a batch just landed; progress-only ticks omit it. */
  segments?: TranslationSegmentRecord[];
  job: TranslationProgressSnapshot;
}

export const DEFAULT_PROMPT = `You are a precise literary translator.
Translate the provided blocks into the target language while preserving the tone and paragraph boundaries.
Return valid JSON only using this shape: [{"blockId":"...", "translatedText":"..."}].
Rules:
- Preserve the order and number of items exactly.
- Do not merge, omit, or split blocks.
- Do not add commentary, explanations, notes, or markdown fences.
- For headings, lists, quotations, and code-like excerpts, preserve their style and intent.`;

export const DEFAULT_SETTINGS: AppSettings = {
  id: "global",
  fontFamily: '"Iowan Old Style", "Palatino Linotype", "Book Antiqua", serif',
  fontSize: 18,
  lineHeight: 1.75,
  pagePadding: 24,
  theme: "paper",
  targetLanguage: "Chinese (Simplified)",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-4.1-mini",
  prompt: DEFAULT_PROMPT,
  updatedAt: new Date(0).toISOString(),
};
