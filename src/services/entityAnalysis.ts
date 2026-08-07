import type {
  BookEntityAnalysisRecord,
  BookEntityCategory,
  BookEntityRecord,
  ChapterRecord,
} from "../app/types";
import { BookEntityAnalysisRepository, GlossaryRepository } from "../storage/repositories";
import { createTermEntry } from "./glossary";
import { lookupAuthoritativeTerms } from "./wikidata";
import { nowIso } from "./utils";

interface AnalyzeBookEntitiesArgs {
  bookId: string;
  chapters: ChapterRecord[];
  baseUrl: string;
  apiKey: string;
  model: string;
  targetLanguage: string;
  signal?: AbortSignal;
  onProgress?: (analysis: BookEntityAnalysisRecord) => void;
}

interface AnalyzeChapterArgs {
  bookId: string;
  chapter: ChapterRecord;
  baseUrl: string;
  apiKey: string;
  model: string;
  targetLanguage: string;
  signal?: AbortSignal;
}

interface RawEntityCandidate {
  sourceTerm?: string;
  targetTerm?: string;
  category?: string;
  summary?: string;
  aliases?: string[];
}

const MAX_ANALYSIS_CHARS = 7000;
const MAX_CHUNKS = 8;
const MAX_ENTITIES_PER_CHUNK = 14;
const MAX_FINAL_ENTITIES = 24;

export class BookEntityAnalyzer {
  private readonly repository = new BookEntityAnalysisRepository();
  private readonly glossaryRepository = new GlossaryRepository();

  async analyzeBook(args: AnalyzeBookEntitiesArgs): Promise<BookEntityAnalysisRecord> {
    const id = analysisId(args.bookId, args.targetLanguage, args.model);
    const chunks = buildAnalysisChunks(args.chapters);
    const initialRecord: BookEntityAnalysisRecord = {
      id,
      bookId: args.bookId,
      targetLanguage: args.targetLanguage,
      model: args.model,
      status: chunks.length ? "running" : "completed",
      summary: chunks.length ? "" : "No translatable text found to scan.",
      termCount: 0,
      processedChunks: 0,
      totalChunks: chunks.length,
      updatedAt: nowIso(),
    };
    await this.repository.saveAnalysis(initialRecord);
    args.onProgress?.(initialRecord);

    if (!chunks.length) {
      return initialRecord;
    }

    try {
      const aggregate = new Map<string, AggregatedEntity>();

      for (const [index, chunk] of chunks.entries()) {
        const extracted = await requestEntityChunk({
          baseUrl: args.baseUrl,
          apiKey: args.apiKey,
          model: args.model,
          targetLanguage: args.targetLanguage,
          signal: args.signal,
          chunk,
        });
        mergeChunkEntities(aggregate, extracted);

        // Persist after every chunk so a slow scan is already useful, and an
        // interrupted one still leaves behind whatever it found.
        const entities = finalizeEntities(aggregate);
        await this.saveProposals(args.bookId, args.targetLanguage, entities);

        const progressRecord: BookEntityAnalysisRecord = {
          ...initialRecord,
          termCount: entities.length,
          processedChunks: index + 1,
          totalChunks: chunks.length,
          status: "running",
          summary: "",
          updatedAt: nowIso(),
        };
        await this.repository.saveAnalysis(progressRecord);
        args.onProgress?.(progressRecord);
      }

      const entities = finalizeEntities(aggregate);
      await this.saveProposals(args.bookId, args.targetLanguage, entities);
      const completedRecord: BookEntityAnalysisRecord = {
        ...initialRecord,
        status: "completed",
        termCount: entities.length,
        processedChunks: chunks.length,
        totalChunks: chunks.length,
        summary: buildAnalysisSummary(entities, args.chapters.length),
        updatedAt: nowIso(),
      };
      await this.repository.saveAnalysis(completedRecord);
      args.onProgress?.(completedRecord);
      return completedRecord;
    } catch (error) {
      const failedRecord: BookEntityAnalysisRecord = {
        ...initialRecord,
        status: "failed",
        lastError: error instanceof Error ? error.message : "Book scan failed.",
        updatedAt: nowIso(),
      };
      await this.repository.saveAnalysis(failedRecord);
      args.onProgress?.(failedRecord);
      throw error;
    }
  }

  /**
   * Mines a single chapter, so the term list grows as the reader advances
   * instead of being frozen at whatever the opening sample happened to cover.
   */
  async analyzeChapter(args: AnalyzeChapterArgs): Promise<BookEntityAnalysisRecord | null> {
    const id = analysisId(args.bookId, args.targetLanguage, args.model);
    const existing = await this.repository.getAnalysis({
      bookId: args.bookId,
      targetLanguage: args.targetLanguage,
      model: args.model,
    });
    const scanned = existing?.scannedChapterIds ?? [];
    if (scanned.includes(args.chapter.chapterId)) {
      return existing ?? null;
    }

    const text = args.chapter.blocks
      .filter((block) => block.translatable && block.sourceText.trim())
      .map((block) => block.sourceText.trim())
      .join("\n\n");
    if (!text.trim()) {
      return existing ?? null;
    }

    const entities = await requestEntityChunk({
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      model: args.model,
      targetLanguage: args.targetLanguage,
      signal: args.signal,
      chunk: excerpt(text, MAX_ANALYSIS_CHARS),
    });
    const written = await this.saveProposals(args.bookId, args.targetLanguage, entities);

    const record: BookEntityAnalysisRecord = {
      ...(existing ?? {
        id,
        bookId: args.bookId,
        targetLanguage: args.targetLanguage,
        model: args.model,
        summary: "",
        processedChunks: 0,
        totalChunks: 0,
      }),
      status: "completed",
      termCount: (existing?.termCount ?? 0) + written,
      scannedChapterIds: [...scanned, args.chapter.chapterId],
      lastError: undefined,
      updatedAt: nowIso(),
    };
    await this.repository.saveAnalysis(record);
    return record;
  }

  private async saveProposals(
    bookId: string,
    targetLanguage: string,
    entities: BookEntityRecord[],
  ): Promise<number> {
    // Real people and places have an established rendering; prefer it over the
    // model's guess. Fictional names miss here and keep the model's version.
    const authoritative = await lookupAuthoritativeTerms({
      terms: entities.map((entity) => entity.sourceTerm),
      targetLanguage,
    });

    const now = nowIso();
    return this.glossaryRepository.mergeProposals(
      entities.map((entity) => {
        const match = authoritative.get(entity.sourceTerm.trim());
        return createTermEntry({
          sourceTerm: entity.sourceTerm,
          targetTerm: match?.targetTerm ?? entity.targetTerm,
          bookId,
          targetLanguage,
          status: "proposed",
          origin: match ? "wikidata" : "scan",
          note: match?.description || entity.summary || undefined,
          category: entity.category,
          aliases: entity.aliases,
          hits: entity.confidenceHits,
          now,
        });
      }),
    );
  }
}

interface RequestEntityChunkArgs {
  baseUrl: string;
  apiKey: string;
  model: string;
  targetLanguage: string;
  signal?: AbortSignal;
  chunk: string;
}

async function requestEntityChunk(args: RequestEntityChunkArgs): Promise<BookEntityRecord[]> {
  const response = await fetch(`${args.baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    signal: args.signal,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${args.apiKey}`,
    },
    body: JSON.stringify({
      model: args.model,
      stream: false,
      temperature: 0.1,
      messages: [
        {
          role: "system",
          content: [
            "You are extracting a translation entity map for a novel.",
            `Target language: ${args.targetLanguage}.`,
            `Return valid JSON only using this shape: {"items":[{"sourceTerm":"...","targetTerm":"...","category":"person|place|organization|artifact|concept|other","summary":"...","aliases":["..."]}]}.`,
            `Include only recurring or translation-critical named entities and world terms.`,
            `Each summary must be short (8 to 20 words) and factual.`,
            `Prefer stable literary translations in the target language.`,
            `Return at most ${MAX_ENTITIES_PER_CHUNK} items.`,
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            instruction: "Extract the important entities from this book excerpt for translation consistency.",
            excerpt: args.chunk,
          }),
        },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Entity analysis failed (${response.status}): ${body || response.statusText}`);
  }

  const payload = (await response.json()) as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>;
      };
    }>;
  };
  const rawText = contentToText(payload.choices?.[0]?.message?.content);
  const parsed = extractStructuredPayload(rawText) as { items?: RawEntityCandidate[] };
  const items = Array.isArray(parsed.items) ? parsed.items : [];

  return items
    .map(normalizeEntityCandidate)
    .filter((entity): entity is BookEntityRecord => Boolean(entity));
}

function normalizeEntityCandidate(candidate: RawEntityCandidate): BookEntityRecord | undefined {
  const sourceTerm = candidate.sourceTerm?.trim();
  const targetTerm = candidate.targetTerm?.trim();
  if (!sourceTerm || !targetTerm) {
    return undefined;
  }

  return {
    sourceTerm,
    targetTerm,
    category: normalizeCategory(candidate.category),
    summary: candidate.summary?.trim() || "",
    aliases: candidate.aliases?.map((alias) => alias.trim()).filter(Boolean).slice(0, 6),
    confidenceHits: 1,
  };
}

interface AggregatedEntity {
  sourceTerm: string;
  targetCounts: Map<string, number>;
  categoryCounts: Map<BookEntityCategory, number>;
  summaryCounts: Map<string, number>;
  aliasCounts: Map<string, number>;
  confidenceHits: number;
}

function mergeChunkEntities(store: Map<string, AggregatedEntity>, items: BookEntityRecord[]): void {
  for (const item of items) {
    const key = item.sourceTerm.toLowerCase();
    const existing = store.get(key) ?? {
      sourceTerm: item.sourceTerm,
      targetCounts: new Map<string, number>(),
      categoryCounts: new Map<BookEntityCategory, number>(),
      summaryCounts: new Map<string, number>(),
      aliasCounts: new Map<string, number>(),
      confidenceHits: 0,
    };

    existing.sourceTerm = preferredSourceTerm(existing.sourceTerm, item.sourceTerm);
    existing.targetCounts.set(item.targetTerm, (existing.targetCounts.get(item.targetTerm) ?? 0) + 1);
    existing.categoryCounts.set(item.category, (existing.categoryCounts.get(item.category) ?? 0) + 1);
    if (item.summary) {
      existing.summaryCounts.set(item.summary, (existing.summaryCounts.get(item.summary) ?? 0) + 1);
    }
    for (const alias of item.aliases ?? []) {
      existing.aliasCounts.set(alias, (existing.aliasCounts.get(alias) ?? 0) + 1);
    }
    existing.confidenceHits += 1;
    store.set(key, existing);
  }
}

function finalizeEntities(store: Map<string, AggregatedEntity>): BookEntityRecord[] {
  return Array.from(store.values())
    .map<BookEntityRecord>((entity) => ({
      sourceTerm: entity.sourceTerm,
      targetTerm: pickMostFrequent(entity.targetCounts) ?? "",
      category: pickMostFrequent(entity.categoryCounts) ?? "other",
      summary: pickMostFrequent(entity.summaryCounts) ?? "",
      aliases: Array.from(entity.aliasCounts.entries())
        .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
        .map(([alias]) => alias)
        .slice(0, 5),
      confidenceHits: entity.confidenceHits,
    }))
    .filter((entity) => entity.targetTerm)
    .sort((left, right) => {
      if (right.confidenceHits !== left.confidenceHits) {
        return right.confidenceHits - left.confidenceHits;
      }
      return left.sourceTerm.localeCompare(right.sourceTerm);
    })
    .slice(0, MAX_FINAL_ENTITIES);
}

function buildAnalysisSummary(entities: BookEntityRecord[], chapterCount: number): string {
  if (!entities.length) {
    return "No recurring entities were detected yet.";
  }

  const byCategory = new Map<BookEntityCategory, BookEntityRecord[]>();
  for (const entity of entities) {
    const list = byCategory.get(entity.category) ?? [];
    list.push(entity);
    byCategory.set(entity.category, list);
  }

  const people = (byCategory.get("person") ?? []).slice(0, 4).map((entity) => entity.sourceTerm);
  const places = (byCategory.get("place") ?? []).slice(0, 3).map((entity) => entity.sourceTerm);
  const orgs = (byCategory.get("organization") ?? []).slice(0, 3).map((entity) => entity.sourceTerm);

  const parts = [`Detected ${entities.length} recurring translation entities across ${chapterCount} chapters.`];
  if (people.length) {
    parts.push(`Key people: ${people.join(", ")}.`);
  }
  if (places.length) {
    parts.push(`Key places: ${places.join(", ")}.`);
  }
  if (orgs.length) {
    parts.push(`Key groups: ${orgs.join(", ")}.`);
  }
  return parts.join(" ");
}

/**
 * Samples evenly across the whole book. Walking chapters in order until the
 * chunk budget ran out only ever covered the opening, so every character
 * introduced after the first few chapters was invisible to the scan.
 */
function buildAnalysisChunks(chapters: ChapterRecord[]): string[] {
  const texts = chapters
    .map((chapter) =>
      chapter.blocks
        .filter((block) => block.translatable && block.sourceText.trim())
        .map((block) => block.sourceText.trim())
        .join("\n\n"),
    )
    .filter((text) => text.trim());

  if (!texts.length) {
    return [];
  }

  const selected = texts.length <= MAX_CHUNKS ? texts : pickEvenlySpaced(texts, MAX_CHUNKS);
  return selected.map((text) => excerpt(text, MAX_ANALYSIS_CHARS)).filter(Boolean);
}

function pickEvenlySpaced<T>(items: T[], count: number): T[] {
  const step = items.length / count;
  const picked: T[] = [];
  for (let index = 0; index < count; index += 1) {
    picked.push(items[Math.min(items.length - 1, Math.floor(index * step))]);
  }
  return picked;
}

/** Trims to the budget, preferring a nearby paragraph boundary. */
function excerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text.trim();
  }

  const boundary = text.lastIndexOf("\n\n", maxChars);
  const end = boundary > Math.floor(maxChars * 0.55) ? boundary : maxChars;
  return text.slice(0, end).trim();
}

function normalizeCategory(value: string | undefined): BookEntityCategory {
  switch ((value ?? "").trim().toLowerCase()) {
    case "person":
    case "character":
      return "person";
    case "place":
    case "location":
      return "place";
    case "organization":
    case "group":
    case "faction":
      return "organization";
    case "artifact":
    case "item":
      return "artifact";
    case "concept":
    case "term":
      return "concept";
    default:
      return "other";
  }
}

function pickMostFrequent<T>(counts: Map<T, number>): T | undefined {
  return Array.from(counts.entries()).sort((left, right) => right[1] - left[1])[0]?.[0];
}

function preferredSourceTerm(current: string, incoming: string): string {
  if (incoming.length > current.length) {
    return incoming;
  }
  return current;
}

function contentToText(
  content: string | Array<{ type?: string; text?: string }> | undefined,
): string {
  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("");
  }

  return "";
}

function extractStructuredPayload(rawText: string): unknown {
  const normalized = rawText
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(normalized);
  } catch {
    const candidates = collectJsonCandidates(normalized);
    for (const candidate of candidates) {
      try {
        return JSON.parse(candidate);
      } catch {
        continue;
      }
    }
  }

  throw new Error("Entity analysis response could not be parsed as JSON.");
}

function collectJsonCandidates(value: string): string[] {
  const candidates: string[] = [];
  const stack: string[] = [];
  let startIndex = -1;
  let inString = false;
  let escaping = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (inString) {
      if (escaping) {
        escaping = false;
        continue;
      }
      if (char === "\\") {
        escaping = true;
        continue;
      }
      if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === "{" || char === "[") {
      if (!stack.length) {
        startIndex = index;
      }
      stack.push(char);
      continue;
    }

    if (char === "}" || char === "]") {
      const expected = char === "}" ? "{" : "[";
      if (stack[stack.length - 1] === expected) {
        stack.pop();
        if (!stack.length && startIndex >= 0) {
          candidates.push(value.slice(startIndex, index + 1));
          startIndex = -1;
        }
      }
    }
  }

  return candidates.sort((left, right) => right.length - left.length);
}

function analysisId(bookId: string, targetLanguage: string, model: string): string {
  return ["analysis", bookId, targetLanguage.trim().toLowerCase(), model.trim().toLowerCase()].join("::");
}
