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
  /**
   * The source printed this paragraph with an opening indent. Kept as a fact
   * rather than as the space itself, so the translation can indent by its own
   * language's convention instead of inheriting the source's width.
   */
  indented?: boolean;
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

/**
 * "vocabulary" is the odd one out: not a thing in the story but a word the book
 * keeps using — slang, in-group shorthand, a coinage — whose rendering has to
 * be settled once and then held to. It is what a scan looking only for named
 * entities never proposed.
 */
export type BookEntityCategory =
  | "person"
  | "place"
  | "organization"
  | "artifact"
  | "concept"
  | "vocabulary"
  | "other";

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
  /**
   * Failed scans since the last one that worked. A scan is allowed to fail
   * quietly — it must never hold up a translation — but a scan that fails
   * every time is a broken setting, not a chapter without names, and it
   * should say so rather than spend a request before each translation
   * forever.
   */
  consecutiveFailures?: number;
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
  /**
   * Whether a finished batch is read back against its source and corrected
   * before it is kept. Settings written before this field existed carry no
   * value and are read as on, so the review is what a reader gets unless they
   * turn it off.
   */
  refineTranslation?: boolean;
  updatedAt: string;
}

export type TranslationSegmentStatus = "pending" | "completed" | "failed";
/**
 * Where a batch has got to within itself. A batch is one request when the
 * review is off and three when it is on — translate, then read the draft
 * against the source, then apply what that reading found — and the two later
 * passes move no counter, so without this the figure appears to stall.
 */
export type TranslationBatchPhase = "translate" | "reflect" | "improve";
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
  /** Only while running, and only for the batch in flight. */
  phase?: TranslationBatchPhase;
}

export interface TranslationBatchUpdate {
  /** Present only when a batch just landed; progress-only ticks omit it. */
  segments?: TranslationSegmentRecord[];
  /**
   * Blocks a retranslate has just discarded, before it begins. Sent so a view
   * empties the same moment the store does, rather than showing text that is
   * no longer there.
   */
  clearedBlockIds?: string[];
  job: TranslationProgressSnapshot;
}

export const DEFAULT_PROMPT = `You are a literary translator. Translate the provided blocks into the target language.

This translation is read beside the source, line for line. The reader came to meet the original, so fidelity outranks fluency in every case where the two pull apart. Say what the source says, no more, with the same force and in the same shape. Do not add, resolve, sharpen, complete, or explain.

Voice:
- Match the register of each block. Dialogue stays spoken and stays in character; narration keeps the narrator's own voice. Do not lift casual speech into written formality.
- Carry over humour, bluntness, evasion, and hesitation rather than smoothing them out.

Meaning:
- Translate each word once. Where a word has more than one possible reading, pick the one the context supports and commit to it. Never place a literal rendering beside an idiomatic one for the same word.
- Render slang and in-group usage as the target language's own equivalent rather than word by word, and at the source's own level and period: a modern coinage becomes a modern one, an older or more formal turn of phrase is not modernised.
- Where the text plays on a title, a name, or a double meaning, keep the play if the target language allows it; otherwise choose the reading that reads naturally. Do not annotate, gloss, or offer alternatives.
- Set letters and digits at the width the target language sets them, not the width the source used. Japanese runs Latin and Arabic numerals full-width through its own text; Chinese runs them half-width. A class written ２‐Ｅ in Japanese is 2-E in a Chinese line. This covers letters and digits only: a full-width comma or period is the target language's own punctuation and stays as that language writes it.
- Preceding blocks may be supplied as context. Use them to resolve what the text refers to and to stay consistent with wording already chosen. Never translate them and never repeat them in the output.

Restraint:
- Translate the word the source used, not the situation behind it. If it says "inspect", write "inspect" — not "inspect and delete", however clearly deletion is what happened. Naming what the source left unnamed is an addition, even when it is correct.
- Keep the temperature. A mild word stays mild, a hedge stays hedged, a trailing-off stays unfinished. Reaching for a more emphatic word than the source used is the most common way to mistranslate a line while appearing to improve it.
- Keep the length and the shape. A clipped, telegraphic line stays clipped: do not supply the subject, the connective, or the closing verb that the target language would ordinarily want.
- Where the source marks register in its grammar — which pronoun is used, how polite the verb is, which particle ends the sentence — do not convert that into vocabulary. An ordinary masculine pronoun is the plain word for "I": not a boast, not a swagger, and not the source's own pronoun carried across untranslated. A softening final particle is a shading, not a tag question. Use the plainest word the target language has and let the sentence carry whatever character it has.

Output:
- Return valid JSON only, shaped {"items":[{"blockId":"...","translatedText":"..."}]}.
- Preserve the order and number of items exactly. Do not merge, omit, or split blocks.
- Reproduce the newline characters of each sourceText in the matching translatedText.
- For headings, lists, quotations, and code-like excerpts, preserve their style and intent.
- No commentary, explanations, notes, or markdown fences.`;

export const DEFAULT_SETTINGS: AppSettings = {
  id: "global",
  fontFamily: '"Lora", Georgia, serif',
  fontSize: 18,
  lineHeight: 1.75,
  pagePadding: 24,
  theme: "paper",
  targetLanguage: "Chinese (Simplified)",
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-4.1-mini",
  prompt: DEFAULT_PROMPT,
  refineTranslation: true,
  updatedAt: new Date(0).toISOString(),
};
