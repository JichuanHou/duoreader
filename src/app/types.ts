export type ThemeId = "paper" | "night" | "forest";
export type ReadingMode = "bilingual" | "source-focus" | "target-focus";
export type BlockKind = "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "p" | "li" | "blockquote" | "pre" | "img" | "hr" | "table" | "figure" | "generic";
export type GlossaryScope = "global" | "book";
export type TermStatus = "confirmed" | "proposed" | "dismissed";
export type TermOrigin = "manual" | "selection" | "scan" | "wikidata";
export type BookEntityCategory = "person" | "place" | "organization" | "artifact" | "concept" | "vocabulary" | "other";
export type TranslationBatchPhase = "translate" | "reflect" | "improve";
export type TranslationRunMode = "resume" | "retryFailed" | "retranslate";

export interface TocItem { id: string; label: string; chapterId: string; order: number; }
export interface TranslationKey { bookId: string; chapterId: string; targetLanguage: string; }
export interface TranslationBlockInput { blockId: string; kind: BlockKind; sourceText: string; }
export interface TranslationBatchResult { blockId: string; translatedText: string; }
export interface ProgressRecord { bookId: string; chapterId: string; blockId: string; intraBlockOffset: number; updatedAt: string; }

export interface NormalizedBlock {
  blockId: string; kind: BlockKind; tagName: string;
  sourceHtml: string; sourceText: string;
  translatable: boolean; indented?: boolean; order: number;
  sentenceIds?: string[]; meta?: { src: string; alt?: string };
}

export interface BookDossier {
  voice: string;
  terms: { source: string; target: string }[];
  rules: string[];
  targetLanguage: string;
  updatedAt: string;
}

export interface BookRecord {
  id: string; fileName: string; fileSize: number; fileBlob: Blob;
  title: string; author: string; language?: string; coverDataUrl?: string;
  toc: TocItem[]; dossier?: BookDossier; createdAt: string; updatedAt: string;
}

export interface ChapterRecord {
  id: string; bookId: string; chapterId: string; href: string; title: string; order: number;
  styleText: string; bodyClassName?: string; bodyStyle?: string; bodyDir?: string; bodyLang?: string;
  blocks: NormalizedBlock[]; parserVersion?: number;
}

export interface GlossaryEntry {
  id: string; scope: GlossaryScope; bookId?: string;
  sourceTerm: string; targetTerm: string; targetLanguage?: string;
  note?: string; status?: TermStatus; origin?: TermOrigin; category?: BookEntityCategory;
  aliases?: string[]; alternateTargetTerm?: string; chapterId?: string; updatedAt: string;
}

export interface BookEntityRecord {
  sourceTerm: string; targetTerm: string; category: BookEntityCategory; summary: string; aliases?: string[];
}

export interface BookEntityAnalysisRecord {
  id: string; bookId: string; targetLanguage: string; model: string;
  status: "idle" | "running" | "completed" | "failed";
  termCount: number; scannedChapterIds?: string[]; consecutiveFailures?: number; lastError?: string; updatedAt: string;
}

export interface AppSettings {
  id: "global";
  fontFamily: string; fontSize: number; lineHeight: number; pagePadding: number; theme: ThemeId;
  readingMode?: ReadingMode;
  targetLanguage: string; baseUrl: string; apiKey: string; model: string; dossierModel?: string; prompt: string;
  refineTranslation?: boolean; updatedAt: string;
}

interface StoredTranslation extends TranslationKey { id: string; model: string; promptHash: string; updatedAt: string; }

interface TranslationProgress {
  totalBatches: number; completedBatches: number;
  totalBlocks: number; completedBlocks: number; failedBlocks: number;
  status: "idle" | "running" | "completed" | "partial" | "cancelled" | "failed";
  activeBatchIndex: number; lastError?: string;
}

export type TranslationJobRecord = StoredTranslation & TranslationProgress;

export interface TranslationSegmentRecord extends StoredTranslation {
  blockId: string; translatedText: string; status: "pending" | "completed" | "failed"; error?: string;
}

export interface TranslationProgressSnapshot extends TranslationProgress {
  phase?: TranslationBatchPhase;
}

export interface TranslationBatchUpdate {
  segments?: TranslationSegmentRecord[]; clearedBlockIds?: string[]; job: TranslationProgressSnapshot;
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
  fontFamily: '"Lora", Georgia, serif', fontSize: 18, lineHeight: 1.75, pagePadding: 24, theme: "paper",
  readingMode: "bilingual",
  targetLanguage: "Chinese (Simplified)", baseUrl: "https://api.openai.com/v1", apiKey: "",
  model: "gpt-4.1-mini", dossierModel: "", prompt: DEFAULT_PROMPT, refineTranslation: true, updatedAt: new Date(0).toISOString(),
};
