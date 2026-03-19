import type {
  BookEntityAnalysisRecord,
  BookEntityRecord,
  ChapterRecord,
  GlossaryEntry,
  GlossaryScope,
  TranslationSegmentRecord,
} from "../app/types";

export interface ParsedGlossaryLine {
  sourceTerm: string;
  targetTerm: string;
  note?: string;
}

export interface GlossaryCandidate {
  sourceTerm: string;
  count: number;
  sample: string;
}

export interface GlossaryCandidateSuggestion {
  sourceTerm: string;
  suggestedTargetTerm?: string;
  confidenceHits: number;
  alternatives: string[];
}

export interface GlossaryConflict {
  sourceTerm: string;
  expectedTargetTerm: string;
  matchedCount: number;
  mismatchedCount: number;
  alternativeTerms: string[];
  examples: string[];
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
  now: string;
}): GlossaryEntry[] {
  const deduped = new Map<string, ParsedGlossaryLine>();
  for (const line of input.lines) {
    deduped.set(line.sourceTerm.toLowerCase(), line);
  }

  return Array.from(deduped.values()).map((line) => ({
    id: glossaryEntryId(input.scope, line.sourceTerm, input.bookId),
    scope: input.scope,
    bookId: input.bookId,
    sourceTerm: line.sourceTerm,
    targetTerm: line.targetTerm,
    note: line.note,
    updatedAt: input.now,
  }));
}

export function glossaryEntryId(scope: GlossaryScope, sourceTerm: string, bookId?: string): string {
  const normalizedTerm = sourceTerm.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gi, "-");
  return [scope, bookId ?? "shared", normalizedTerm].join("::");
}

export function filterRelevantGlossary(entries: GlossaryEntry[], blockTexts: string[]): GlossaryEntry[] {
  if (!entries.length) {
    return [];
  }

  const haystack = blockTexts.join("\n").toLowerCase();
  const relevant = entries.filter((entry) => haystack.includes(entry.sourceTerm.toLowerCase()));
  return relevant.length ? relevant : entries.slice(0, 40);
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

export function buildGlossaryEntriesFromAnalysis(
  analysis: BookEntityAnalysisRecord | null | undefined,
  bookId: string,
): GlossaryEntry[] {
  if (!analysis?.entities.length) {
    return [];
  }

  return analysis.entities
    .filter((entity) => entity.targetTerm.trim())
    .map((entity) => analysisEntityToGlossaryEntry(entity, bookId, analysis.updatedAt));
}

export function mergeGlossaryWithAnalysis(
  glossaryEntries: GlossaryEntry[],
  analysis: BookEntityAnalysisRecord | null | undefined,
  bookId: string,
): GlossaryEntry[] {
  const merged = new Map<string, GlossaryEntry>();
  for (const entry of buildGlossaryEntriesFromAnalysis(analysis, bookId)) {
    merged.set(entry.sourceTerm.toLowerCase(), entry);
  }
  for (const entry of glossaryEntries) {
    merged.set(entry.sourceTerm.toLowerCase(), entry);
  }
  return Array.from(merged.values()).sort((left, right) => left.sourceTerm.localeCompare(right.sourceTerm));
}

export function appendAnalysisEntitiesToGlossaryText(
  currentText: string,
  entities: BookEntityRecord[],
): string {
  const existing = parseGlossaryText(currentText);
  const merged = new Map(existing.map((entry) => [entry.sourceTerm.toLowerCase(), entry]));

  for (const entity of entities) {
    if (!entity.targetTerm.trim()) {
      continue;
    }
    merged.set(entity.sourceTerm.toLowerCase(), {
      sourceTerm: entity.sourceTerm,
      targetTerm: entity.targetTerm,
      note: entity.summary ? `${entity.category}: ${entity.summary}` : entity.category,
    });
  }

  return Array.from(merged.values())
    .sort((left, right) => left.sourceTerm.localeCompare(right.sourceTerm))
    .map((entry) =>
      entry.note ? `${entry.sourceTerm} = ${entry.targetTerm} | ${entry.note}` : `${entry.sourceTerm} = ${entry.targetTerm}`,
    )
    .join("\n");
}

function analysisEntityToGlossaryEntry(
  entity: BookEntityRecord,
  bookId: string,
  updatedAt: string,
): GlossaryEntry {
  return {
    id: glossaryEntryId("book", entity.sourceTerm, bookId),
    scope: "book",
    bookId,
    sourceTerm: entity.sourceTerm,
    targetTerm: entity.targetTerm,
    note: entity.summary ? `${entity.category}: ${entity.summary}` : entity.category,
    updatedAt,
  };
}

const SOURCE_TERM_STOPWORDS = new Set([
  "A",
  "An",
  "And",
  "As",
  "At",
  "But",
  "By",
  "For",
  "From",
  "He",
  "Her",
  "His",
  "I",
  "If",
  "In",
  "It",
  "Its",
  "Of",
  "On",
  "Or",
  "She",
  "The",
  "Their",
  "They",
  "This",
  "Those",
  "To",
  "We",
  "You",
  "Chapter",
  "Part",
  "Book",
  "Prologue",
  "Epilogue",
  "Interlude",
]);

export function extractGlossaryCandidates(
  chapters: ChapterRecord[],
  existingEntries: GlossaryEntry[],
): GlossaryCandidate[] {
  const existingTerms = new Set(existingEntries.map((entry) => entry.sourceTerm.toLowerCase()));
  const matches = new Map<string, GlossaryCandidate>();

  for (const chapter of chapters) {
    for (const block of chapter.blocks) {
      const sourceText = block.sourceText.trim();
      if (!sourceText) {
        continue;
      }

      for (const sourceTerm of extractProperNouns(sourceText)) {
        const key = sourceTerm.toLowerCase();
        if (existingTerms.has(key)) {
          continue;
        }

        const current = matches.get(key);
        matches.set(key, {
          sourceTerm,
          count: (current?.count ?? 0) + 1,
          sample: current?.sample ?? sourceText.slice(0, 140),
        });
      }
    }
  }

  return Array.from(matches.values())
    .filter((entry) => entry.count >= 2)
    .sort((left, right) => {
      if (right.count !== left.count) {
        return right.count - left.count;
      }
      return left.sourceTerm.localeCompare(right.sourceTerm);
    })
    .slice(0, 16);
}

export function detectGlossaryConflicts(
  entries: GlossaryEntry[],
  chapter: ChapterRecord | null,
  segmentsByBlockId: Record<string, TranslationSegmentRecord>,
): GlossaryConflict[] {
  if (!chapter) {
    return [];
  }

  const findings: GlossaryConflict[] = [];
  for (const entry of entries) {
    let matchedCount = 0;
    let mismatchedCount = 0;
    const alternativeTerms = new Map<string, number>();
    const examples: string[] = [];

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

      mismatchedCount += 1;
      if (examples.length < 3) {
        examples.push(translation.translatedText.slice(0, 140));
      }

      for (const term of extractLikelyTargetTerms(translation.translatedText)) {
        if (term !== entry.targetTerm) {
          alternativeTerms.set(term, (alternativeTerms.get(term) ?? 0) + 1);
        }
      }
    }

    if (!mismatchedCount) {
      continue;
    }

    findings.push({
      sourceTerm: entry.sourceTerm,
      expectedTargetTerm: entry.targetTerm,
      matchedCount,
      mismatchedCount,
      alternativeTerms: Array.from(alternativeTerms.entries())
        .sort((left, right) => right[1] - left[1])
        .map(([term]) => term)
        .slice(0, 3),
      examples,
    });
  }

  return findings.sort((left, right) => right.mismatchedCount - left.mismatchedCount).slice(0, 10);
}

export function deriveCandidateSuggestions(
  candidates: GlossaryCandidate[],
  chapters: ChapterRecord[],
  segmentsByBlockId: Record<string, TranslationSegmentRecord>,
): Record<string, GlossaryCandidateSuggestion> {
  const suggestions: Record<string, GlossaryCandidateSuggestion> = {};

  for (const candidate of candidates) {
    const counts = new Map<string, number>();

    for (const chapter of chapters) {
      for (const block of chapter.blocks) {
        if (!block.sourceText || !containsSourceTerm(block.sourceText, candidate.sourceTerm)) {
          continue;
        }
        const translation = segmentsByBlockId[block.blockId];
        if (!translation?.translatedText) {
          continue;
        }

        for (const term of extractLikelyTargetTerms(translation.translatedText)) {
          counts.set(term, (counts.get(term) ?? 0) + 1);
        }
      }
    }

    const ranked = Array.from(counts.entries()).sort((left, right) => {
      if (right[1] !== left[1]) {
        return right[1] - left[1];
      }
      return left[0].localeCompare(right[0]);
    });

    suggestions[candidate.sourceTerm] = {
      sourceTerm: candidate.sourceTerm,
      suggestedTargetTerm: ranked[0]?.[0],
      confidenceHits: ranked[0]?.[1] ?? 0,
      alternatives: ranked.slice(1, 4).map(([term]) => term),
    };
  }

  return suggestions;
}

function extractProperNouns(text: string): string[] {
  const matches = text.match(
    /\b(?:[A-Z][a-z]+(?:['’-][A-Za-z]+)?|[A-Z]{2,})(?:\s+(?:[A-Z][a-z]+(?:['’-][A-Za-z]+)?|[A-Z]{2,}|of|the|and|de|da|van|von|IV|V|VI|VII|VIII|IX|X))*\b/g,
  );
  if (!matches) {
    return [];
  }

  return matches
    .map((term) => term.trim())
    .filter((term) => {
      const words = term.split(/\s+/);
      if (!words.length) {
        return false;
      }
      if (words.length === 1 && SOURCE_TERM_STOPWORDS.has(words[0])) {
        return false;
      }
      if (term.length < 3) {
        return false;
      }
      return true;
    });
}

export function containsSourceTerm(text: string, sourceTerm: string): boolean {
  const escaped = sourceTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\b${escaped}\\b`, "i");
  return pattern.test(text);
}

export function extractLikelyTargetTerms(text: string): string[] {
  const chineseTerms =
    text.match(/[\u4e00-\u9fff]{2,8}/g)?.filter((term) => !COMMON_CHINESE_TERMS.has(term)) ?? [];
  const latinTerms =
    text.match(/\b(?:[A-Z][a-z]+(?:['’-][A-Za-z]+)?)(?:\s+[A-Z][a-z]+(?:['’-][A-Za-z]+)?)*\b/g) ?? [];

  const merged = new Set<string>();
  for (const term of chineseTerms) {
    merged.add(term);
  }
  for (const term of latinTerms) {
    merged.add(term);
  }
  return Array.from(merged);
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
