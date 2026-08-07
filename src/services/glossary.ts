import type {
  ChapterRecord,
  GlossaryEntry,
  GlossaryScope,
  TermOrigin,
  TermStatus,
  TranslationSegmentRecord,
} from "../app/types";

export interface ParsedGlossaryLine {
  sourceTerm: string;
  targetTerm: string;
  note?: string;
}

export interface GlossaryConflict {
  sourceTerm: string;
  expectedTargetTerm: string;
  matchedCount: number;
  mismatchedCount: number;
  observedTerms: string[];
  blockIds: string[];
  example: string;
}

/** Entries stored before status existed were all hand-entered. */
export function termStatus(entry: GlossaryEntry): TermStatus {
  return entry.status ?? "confirmed";
}

export function parseGlossaryText(input: string): ParsedGlossaryLine[] {
  return input
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .reduce<ParsedGlossaryLine[]>((entries, line) => {
      const [pair, note] = line.split("|", 2).map((part) => part.trim());
      const separator = pair.includes("=") ? "=" : pair.includes("=>") ? "=>" : null;
      if (!separator) {
        return entries;
      }
      const [sourceTerm, targetTerm] = pair.split(separator, 2).map((part) => part.trim());
      if (!sourceTerm || !targetTerm) {
        return entries;
      }
      entries.push({
        sourceTerm,
        targetTerm,
        note: note || undefined,
      });
      return entries;
    }, []);
}

export function serializeGlossaryText(entries: GlossaryEntry[]): string {
  return entries
    .sort((left, right) => left.sourceTerm.localeCompare(right.sourceTerm))
    .map((entry) =>
      entry.note ? `${entry.sourceTerm} = ${entry.targetTerm} | ${entry.note}` : `${entry.sourceTerm} = ${entry.targetTerm}`,
    )
    .join("\n");
}

export function createGlossaryEntries(input: {
  lines: ParsedGlossaryLine[];
  scope: GlossaryScope;
  bookId?: string;
  targetLanguage: string;
  now: string;
}): GlossaryEntry[] {
  const deduped = new Map<string, ParsedGlossaryLine>();
  for (const line of input.lines) {
    deduped.set(line.sourceTerm.toLowerCase(), line);
  }

  return Array.from(deduped.values()).map((line) => ({
    id: glossaryEntryId(input.scope, line.sourceTerm, input.bookId, input.targetLanguage),
    scope: input.scope,
    bookId: input.bookId,
    sourceTerm: line.sourceTerm,
    targetTerm: line.targetTerm,
    targetLanguage: input.targetLanguage,
    note: line.note,
    status: "confirmed" as const,
    origin: "manual" as const,
    updatedAt: input.now,
  }));
}

export function createTermEntry(input: {
  sourceTerm: string;
  targetTerm: string;
  bookId: string;
  targetLanguage: string;
  status: TermStatus;
  origin: TermOrigin;
  note?: string;
  category?: GlossaryEntry["category"];
  aliases?: string[];
  hits?: number;
  now: string;
}): GlossaryEntry {
  return {
    id: glossaryEntryId("book", input.sourceTerm, input.bookId, input.targetLanguage),
    scope: "book",
    bookId: input.bookId,
    sourceTerm: input.sourceTerm.trim(),
    targetTerm: input.targetTerm.trim(),
    targetLanguage: input.targetLanguage,
    note: input.note,
    status: input.status,
    origin: input.origin,
    category: input.category,
    aliases: input.aliases,
    hits: input.hits,
    updatedAt: input.now,
  };
}

/** The language is part of the key: the same name needs a different word per language. */
export function glossaryEntryId(
  scope: GlossaryScope,
  sourceTerm: string,
  bookId: string | undefined,
  targetLanguage: string,
): string {
  const normalize = (value: string) =>
    value.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gi, "-");
  return [scope, bookId ?? "shared", normalize(targetLanguage) || "any", normalize(sourceTerm)].join("::");
}

/**
 * Narrows a stored set to one target language, preferring a language-tagged
 * entry over an untagged legacy one for the same term so the two never show
 * up as duplicate rows.
 */
export function selectForLanguage(entries: GlossaryEntry[], targetLanguage: string): GlossaryEntry[] {
  const byTerm = new Map<string, GlossaryEntry>();
  for (const entry of entries) {
    if (entry.targetLanguage && entry.targetLanguage !== targetLanguage) {
      continue;
    }
    const key = entry.sourceTerm.toLowerCase();
    const existing = byTerm.get(key);
    if (!existing || (!existing.targetLanguage && entry.targetLanguage)) {
      byTerm.set(key, entry);
    }
  }
  return Array.from(byTerm.values());
}

/** Only terms the reader has not rejected steer a translation. */
export function activeGlossaryEntries(entries: GlossaryEntry[]): GlossaryEntry[] {
  return entries.filter((entry) => termStatus(entry) !== "dismissed" && entry.targetTerm.trim());
}

/**
 * Picks the terms a batch actually mentions. Uses the same matcher as the
 * conflict check, so a term is either both enforced and verified or neither;
 * and sends nothing when a batch mentions nothing, rather than filling the
 * prompt with unrelated entries.
 */
export function filterRelevantGlossary(entries: GlossaryEntry[], blockTexts: string[]): GlossaryEntry[] {
  const active = activeGlossaryEntries(entries);
  if (!active.length) {
    return [];
  }

  const haystack = blockTexts.join("\n");
  return active.filter((entry) => containsSourceTerm(haystack, entry.sourceTerm));
}

export function buildGlossaryPrompt(entries: GlossaryEntry[]): string {
  if (!entries.length) {
    return "";
  }

  const lines = entries.map((entry) =>
    entry.note
      ? `- ${entry.sourceTerm} => ${entry.targetTerm} (${entry.note})`
      : `- ${entry.sourceTerm} => ${entry.targetTerm}`,
  );

  return [
    "Fixed glossary entries. You must use these translations exactly and consistently whenever the source term appears:",
    ...lines,
  ].join("\n");
}

/**
 * Finds terms whose translation in the current chapter ignored the agreed
 * wording, and records which blocks to redo so the reader can fix them in place.
 */
export function detectGlossaryConflicts(
  entries: GlossaryEntry[],
  chapter: ChapterRecord | null,
  segmentsByBlockId: Record<string, TranslationSegmentRecord>,
): GlossaryConflict[] {
  if (!chapter) {
    return [];
  }

  const findings: GlossaryConflict[] = [];
  for (const entry of activeGlossaryEntries(entries)) {
    let matchedCount = 0;
    const blockIds: string[] = [];
    const observed = new Map<string, number>();
    let example = "";

    for (const block of chapter.blocks) {
      if (!block.sourceText || !containsSourceTerm(block.sourceText, entry.sourceTerm)) {
        continue;
      }
      const translation = segmentsByBlockId[block.blockId];
      if (!translation?.translatedText) {
        continue;
      }

      if (translation.translatedText.includes(entry.targetTerm)) {
        matchedCount += 1;
        continue;
      }

      blockIds.push(block.blockId);
      if (!example) {
        example = translation.translatedText.slice(0, 140);
      }

      for (const term of extractLikelyTargetTerms(translation.translatedText)) {
        if (term !== entry.targetTerm) {
          observed.set(term, (observed.get(term) ?? 0) + 1);
        }
      }
    }

    if (!blockIds.length) {
      continue;
    }

    findings.push({
      sourceTerm: entry.sourceTerm,
      expectedTargetTerm: entry.targetTerm,
      matchedCount,
      mismatchedCount: blockIds.length,
      observedTerms: Array.from(observed.entries())
        .sort((left, right) => right[1] - left[1])
        .map(([term]) => term)
        .slice(0, 3),
      blockIds,
      example,
    });
  }

  return findings.sort((left, right) => right.mismatchedCount - left.mismatchedCount);
}

/**
 * Best guess at how a selected source term was rendered, used to prefill the
 * add-term popover from the translation the reader is looking at.
 */
export function guessTargetTermInContext(
  sourceTerm: string,
  chapter: ChapterRecord | null,
  segmentsByBlockId: Record<string, TranslationSegmentRecord>,
): string | undefined {
  if (!chapter || !sourceTerm.trim()) {
    return undefined;
  }

  const counts = new Map<string, number>();
  for (const block of chapter.blocks) {
    if (!block.sourceText || !containsSourceTerm(block.sourceText, sourceTerm)) {
      continue;
    }
    const translated = segmentsByBlockId[block.blockId]?.translatedText;
    if (!translated) {
      continue;
    }
    for (const term of extractLikelyTargetTerms(translated)) {
      counts.set(term, (counts.get(term) ?? 0) + 1);
    }
  }

  return Array.from(counts.entries()).sort((left, right) => right[1] - left[1])[0]?.[0];
}

export function containsSourceTerm(text: string, sourceTerm: string): boolean {
  const escaped = sourceTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // CJK runs together with no separators, so a boundary would never match.
  if (/^[\u4e00-\u9fff]/.test(sourceTerm)) {
    return new RegExp(escaped).test(text);
  }

  // \b only knows [A-Za-z0-9_], so a name ending in an accent (Salomé) was
  // never found. Letter/number lookarounds treat it as the letter it is.
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu").test(text);
}

export function extractLikelyTargetTerms(text: string): string[] {
  const chineseTerms =
    text.match(/[\u4e00-\u9fff]{2,8}/g)?.filter((term) => !COMMON_CHINESE_TERMS.has(term)) ?? [];
  const latinTerms =
    text.match(/\b(?:[A-Z][a-z]+(?:['’-][A-Za-z]+)?)(?:\s+[A-Z][a-z]+(?:['’-][A-Za-z]+)?)*\b/g) ?? [];

  return Array.from(new Set([...chineseTerms, ...latinTerms]));
}

const COMMON_CHINESE_TERMS = new Set([
  "他们",
  "她们",
  "我们",
  "你们",
  "这个",
  "那个",
  "自己",
  "一个",
  "没有",
  "因为",
  "所以",
  "不是",
  "时候",
  "已经",
]);
