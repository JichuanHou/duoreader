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
const MAX_ENTITIES_PER_CHAPTER = 14;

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
      model: args.model,
    });
    const scanned = existing?.scannedChapterIds ?? [];
    if (!args.force && scanned.includes(args.chapter.chapterId)) {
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
      chunk: excerpt(text, MAX_CHAPTER_CHARS),
    });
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
      lastError: undefined,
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
    const authoritative = await lookupAuthoritativeTerms({
      terms: entities.map((entity) => entity.sourceTerm),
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
            "You are extracting a translation entity map for a novel.",
            `Target language: ${args.targetLanguage}.`,
            `Return valid JSON only using this shape: {"items":[{"sourceTerm":"...","targetTerm":"...","category":"person|place|organization|artifact|concept|other","summary":"...","aliases":["..."]}]}.`,
            `Include only recurring or translation-critical named entities and world terms.`,
            `Each summary must be short (8 to 20 words) and factual.`,
            `Prefer stable literary translations in the target language.`,
            `Return at most ${MAX_ENTITIES_PER_CHAPTER} items.`,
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
