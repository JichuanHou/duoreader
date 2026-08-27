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

interface AnalyzeChapterArgs {
  bookId: string;
  chapter: ChapterRecord;
  baseUrl: string;
  apiKey: string;
  model: string;
  targetLanguage: string;
  signal?: AbortSignal;
  /** Scans again even if this chapter was already done. */
  force?: boolean;
}

interface RawEntityCandidate {
  sourceTerm?: string;
  targetTerm?: string;
  category?: string;
  summary?: string;
  aliases?: string[];
}

const MAX_CHAPTER_CHARS = 7000;
/**
 * Two budgets rather than one, asked for in a single request. Sharing a pool
 * made names and vocabulary compete for the same slots, and the loser was
 * whichever the model happened to notice second — while a second request would
 * have sent the whole excerpt twice to avoid it.
 *
 * Vocabulary needs far fewer: new characters keep arriving all book, but the
 * slang a book runs on is nearly all present by the third chapter, and a later
 * chapter re-proposing a word costs one skipped write — mergeProposals leaves
 * anything already ruled on alone.
 */
const MAX_NAMES_PER_CHAPTER = 14;
const MAX_VOCABULARY_PER_CHAPTER = 6;
/** Failed scans in a row before this book stops asking on its own. */
const MAX_SCAN_FAILURES = 3;

export class BookEntityAnalyzer {
  private readonly repository = new BookEntityAnalysisRepository();
  private readonly glossaryRepository = new GlossaryRepository();

  /**
   * Mines a single chapter. Every term it finds is kept: the prompt is trimmed
   * per batch to the terms that batch actually mentions, so a long list costs
   * nothing and there is no ranking or cap to explain away a missing name.
   */
  async analyzeChapter(args: AnalyzeChapterArgs): Promise<BookEntityAnalysisRecord | null> {
    const id = analysisId(args.bookId, args.targetLanguage, args.model);
    const existing = await this.repository.getAnalysis({
      bookId: args.bookId,
      targetLanguage: args.targetLanguage,
    });
    const scanned = existing?.scannedChapterIds ?? [];
    if (!args.force && scanned.includes(args.chapter.chapterId)) {
      return existing ?? null;
    }

    // Three failures in a row is a broken setting, not a run of chapters
    // without names. Stop spending a request before every translation and
    // leave the reason on the record; Rescan asks again.
    if (!args.force && (existing?.consecutiveFailures ?? 0) >= MAX_SCAN_FAILURES) {
      return existing ?? null;
    }

    const text = args.chapter.blocks
      .filter((block) => block.translatable && block.sourceText.trim())
      .map((block) => block.sourceText.trim())
      .join("\n\n");
    if (!text.trim()) {
      return existing ?? null;
    }

    let entities: BookEntityRecord[];
    try {
      entities = await requestEntityChunk({
        baseUrl: args.baseUrl,
        apiKey: args.apiKey,
        model: args.model,
        targetLanguage: args.targetLanguage,
        signal: args.signal,
        chunk: excerpt(text, MAX_CHAPTER_CHARS),
      });
    } catch (error) {
      // Recorded rather than thrown. A scan must not hold up the translation
      // it runs before, and the caller swallowing the throw was what made a
      // permanently broken scan look like a book with no names in it.
      return this.recordFailure({
        id,
        existing,
        bookId: args.bookId,
        targetLanguage: args.targetLanguage,
        model: args.model,
        message: error instanceof Error ? error.message : "Unknown error.",
      });
    }
    const written = await this.saveProposals(
      args.bookId,
      args.targetLanguage,
      args.chapter.chapterId,
      entities,
    );

    const record: BookEntityAnalysisRecord = {
      ...(existing ?? {
        id,
        bookId: args.bookId,
        targetLanguage: args.targetLanguage,
        model: args.model,
      }),
      status: "completed",
      termCount: (existing?.termCount ?? 0) + written,
      scannedChapterIds: Array.from(new Set([...scanned, args.chapter.chapterId])),
      consecutiveFailures: 0,
      lastError: undefined,
      updatedAt: nowIso(),
    };
    await this.repository.saveAnalysis(record);
    return record;
  }

  private async recordFailure(input: {
    id: string;
    existing: BookEntityAnalysisRecord | undefined;
    bookId: string;
    targetLanguage: string;
    model: string;
    message: string;
  }): Promise<BookEntityAnalysisRecord> {
    const consecutiveFailures = (input.existing?.consecutiveFailures ?? 0) + 1;
    const paused = consecutiveFailures >= MAX_SCAN_FAILURES;
    // Messages arrive both with and without one; two sentences must not run on.
    const message = /[.!?。！？]$/.test(input.message) ? input.message : `${input.message}.`;
    const record: BookEntityAnalysisRecord = {
      ...(input.existing ?? {
        id: input.id,
        bookId: input.bookId,
        targetLanguage: input.targetLanguage,
        model: input.model,
        termCount: 0,
      }),
      status: "failed",
      consecutiveFailures,
      lastError: paused
        ? `Term scan failed ${consecutiveFailures} times: ${message} Scanning is paused for this book — use Rescan this chapter to try again.`
        : `Term scan failed: ${message}`,
      updatedAt: nowIso(),
    };
    await this.repository.saveAnalysis(record);
    return record;
  }

  private async saveProposals(
    bookId: string,
    targetLanguage: string,
    chapterId: string,
    entities: BookEntityRecord[],
  ): Promise<number> {
    // Real people and places have an established rendering; prefer it over the
    // model's guess. Fictional names miss here and keep the model's version.
    //
    // Vocabulary is not asked at all. An encyclopedia has no entry for 推し,
    // and the lookup answers a near-miss rather than nothing — which here
    // would overwrite a reading taken from the actual page with the name of
    // something else entirely.
    const authoritative = await lookupAuthoritativeTerms({
      terms: entities
        .filter((entity) => entity.category !== "vocabulary")
        .map((entity) => entity.sourceTerm),
      targetLanguage,
    });

    const now = nowIso();
    return this.glossaryRepository.mergeProposals(
      entities.map((entity) => {
        const match = authoritative.get(entity.sourceTerm.trim());
        // Keep the model's reading when the lookup overrules it: it read the
        // actual page, and only the reader can say which name was meant.
        const overruled =
          match && match.targetTerm !== entity.targetTerm ? entity.targetTerm : undefined;
        return createTermEntry({
          sourceTerm: entity.sourceTerm,
          targetTerm: match?.targetTerm ?? entity.targetTerm,
          alternateTargetTerm: overruled,
          bookId,
          targetLanguage,
          // Scoped to this chapter until the reader rules on it.
          chapterId,
          status: "proposed",
          origin: match ? "wikidata" : "scan",
          note: match?.description || entity.summary || undefined,
          category: entity.category,
          aliases: entity.aliases,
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
            "You are building a translation term map for a novel: the words this book must render the same way every time.",
            `Target language: ${args.targetLanguage}.`,
            `Return valid JSON only using this shape: {"names":[{"sourceTerm":"...","targetTerm":"...","category":"person|place|organization|artifact|concept","summary":"...","aliases":["..."]}],"vocabulary":[{"sourceTerm":"...","targetTerm":"...","summary":"..."}]}.`,
            `"names" holds recurring or translation-critical named entities and world terms. At most ${MAX_NAMES_PER_CHAPTER}.`,
            `Where the book habitually refers to someone by name plus a title or honorific — 月之木先輩, 八奈見さん — give that whole form its own entry, rendered whole, rather than listing it as an alias of the bare name. An alias is a shorter way of writing the same rendering; a title is translated too, and folding it into the name leaves nothing deciding how it reads.`,
            `"vocabulary" holds ordinary words the book leans on that a translator could plausibly render several ways and must not vary: slang, internet usage, in-group shorthand, coinages, and forms of address. At most ${MAX_VOCABULARY_PER_CHAPTER}.`,
            `Leave a word out of "vocabulary" if its translation is obvious and stable — the list is for words that would otherwise drift.`,
            `Each summary must be short (8 to 20 words) and factual: who or what for a name, what it means for a vocabulary word.`,
            `Prefer stable literary translations in the target language.`,
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify({
            instruction:
              "Extract the terms this excerpt must translate consistently: the named entities, and separately the ordinary words whose rendering could otherwise drift.",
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
  const parsed = extractStructuredPayload(rawText) as {
    names?: RawEntityCandidate[];
    vocabulary?: RawEntityCandidate[];
    /** What the single-list shape used to be called, still accepted. */
    items?: RawEntityCandidate[];
  };
  const names = asCandidates(parsed.names ?? parsed.items).slice(0, MAX_NAMES_PER_CHAPTER);
  const vocabulary = asCandidates(parsed.vocabulary).slice(0, MAX_VOCABULARY_PER_CHAPTER);

  return [
    // A vocabulary word carries its category whatever the model called it:
    // which list it arrived in is the answer.
    ...names.map((candidate) => normalizeEntityCandidate(candidate)),
    ...vocabulary.map((candidate) => normalizeEntityCandidate(candidate, "vocabulary")),
  ].filter((entity): entity is BookEntityRecord => Boolean(entity));
}

function asCandidates(value: RawEntityCandidate[] | undefined): RawEntityCandidate[] {
  return Array.isArray(value) ? value : [];
}

function normalizeEntityCandidate(
  candidate: RawEntityCandidate,
  forcedCategory?: BookEntityCategory,
): BookEntityRecord | undefined {
  const sourceTerm = candidate.sourceTerm?.trim();
  const targetTerm = candidate.targetTerm?.trim();
  if (!sourceTerm || !targetTerm) {
    return undefined;
  }

  return {
    sourceTerm,
    targetTerm,
    category: forcedCategory ?? normalizeCategory(candidate.category),
    summary: candidate.summary?.trim() || "",
    aliases: candidate.aliases?.map((alias) => alias.trim()).filter(Boolean).slice(0, 6),
  };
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
    case "vocabulary":
    case "slang":
    case "idiom":
    case "expression":
      return "vocabulary";
    default:
      return "other";
  }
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
