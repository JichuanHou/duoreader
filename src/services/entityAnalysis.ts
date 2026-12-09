import { responseText, extractStructuredPayload, postChat, type ModelConnection } from "./modelApi";
import type { BookEntityAnalysisRecord, BookEntityCategory, BookEntityRecord, ChapterRecord } from "../app/types";
import { BookEntityAnalysisRepository, GlossaryRepository } from "../storage/repositories";
import { createTermEntry } from "./glossary";
import { lookupAuthoritativeTerms } from "./wikidata";
import { nowIso } from "./utils";

interface AnalyzeChapterArgs extends ModelConnection {
  bookId: string; chapter: ChapterRecord; targetLanguage: string; signal?: AbortSignal; force?: boolean;
}
interface RawEntityCandidate {
  sourceTerm?: string; targetTerm?: string; category?: string; summary?: string; aliases?: string[];
}

const MAX_CHAPTER_CHARS = 7000;
const MAX_NAMES_PER_CHAPTER = 14;
const MAX_VOCABULARY_PER_CHAPTER = 6;
const MAX_SCAN_FAILURES = 3;

const CATEGORY_ALIASES = new Map<string, BookEntityCategory>([
  ["person", "person"], ["character", "person"], ["place", "place"], ["location", "place"],
  ["organization", "organization"], ["group", "organization"], ["faction", "organization"],
  ["artifact", "artifact"], ["item", "artifact"], ["concept", "concept"], ["term", "concept"],
  ["vocabulary", "vocabulary"], ["slang", "vocabulary"], ["idiom", "vocabulary"], ["expression", "vocabulary"],
]);

export class BookEntityAnalyzer {
  private readonly repository = new BookEntityAnalysisRepository();
  private readonly glossaryRepository = new GlossaryRepository();

  async analyzeChapter(args: AnalyzeChapterArgs): Promise<BookEntityAnalysisRecord | null> {
    const { bookId, targetLanguage, model, chapter, force } = args;
    const id = ["analysis", bookId, targetLanguage.trim().toLowerCase(), model.trim().toLowerCase()].join("::");
    const existing = await this.repository.getAnalysis(args);
    const base = existing ?? { id, bookId, targetLanguage, model, termCount: 0 };
    const scanned = existing?.scannedChapterIds ?? [];
    if (!force && (scanned.includes(chapter.chapterId) || (existing?.consecutiveFailures ?? 0) >= MAX_SCAN_FAILURES)) {
      return existing ?? null;
    }

    const text = chapter.blocks.filter((b) => b.translatable && b.sourceText.trim()).map((b) => b.sourceText.trim()).join("\n\n");
    if (!text.trim()) return existing ?? null;

    const boundary = text.length > MAX_CHAPTER_CHARS ? text.lastIndexOf("\n\n", MAX_CHAPTER_CHARS) : -1;
    const chunk = (text.length <= MAX_CHAPTER_CHARS ? text : text.slice(0, boundary > Math.floor(MAX_CHAPTER_CHARS * 0.55) ? boundary : MAX_CHAPTER_CHARS)).trim();

    let entities: BookEntityRecord[];
    try {
      entities = await requestEntityChunk(args, chunk);
    } catch (error) {
      const consecutiveFailures = (existing?.consecutiveFailures ?? 0) + 1;
      const detail = error instanceof Error ? error.message : "Unknown error.";
      const message = /[.!?。！？]$/.test(detail) ? detail : `${detail}.`;
      const record: BookEntityAnalysisRecord = {
        ...base, status: "failed", consecutiveFailures, updatedAt: nowIso(),
        lastError: consecutiveFailures >= MAX_SCAN_FAILURES
          ? `Term scan failed ${consecutiveFailures} times: ${message} Scanning is paused for this book — use Rescan this chapter to try again.`
          : `Term scan failed: ${message}`,
      };
      await this.repository.saveAnalysis(record);
      return record;
    }

    const authoritative = await lookupAuthoritativeTerms({
      terms: entities.filter((e) => e.category !== "vocabulary").map((e) => e.sourceTerm),
      targetLanguage,
    });
    const now = nowIso();
    const written = await this.glossaryRepository.mergeProposals(
      entities.map((entity) => {
        const match = authoritative.get(entity.sourceTerm.trim());
        return createTermEntry({
          sourceTerm: entity.sourceTerm,
          targetTerm: match?.targetTerm ?? entity.targetTerm,
          alternateTargetTerm: match && match.targetTerm !== entity.targetTerm ? entity.targetTerm : undefined,
          bookId, targetLanguage, chapterId: chapter.chapterId, status: "proposed",
          origin: match ? "wikidata" : "scan",
          note: match?.description || entity.summary || undefined,
          category: entity.category, aliases: entity.aliases, now,
        });
      }),
    );

    const record: BookEntityAnalysisRecord = {
      ...base, status: "completed", termCount: (existing?.termCount ?? 0) + written,
      scannedChapterIds: Array.from(new Set([...scanned, chapter.chapterId])),
      consecutiveFailures: 0, lastError: undefined, updatedAt: nowIso(),
    };
    await this.repository.saveAnalysis(record);
    return record;
  }
}

async function requestEntityChunk(args: AnalyzeChapterArgs, chunk: string): Promise<BookEntityRecord[]> {
  const response = await postChat(args.baseUrl.replace(/\/$/, ""), args.apiKey, {
    model: args.model, stream: false, temperature: 0.1,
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
          instruction: "Extract the terms this excerpt must translate consistently: the named entities, and separately the ordinary words whose rendering could otherwise drift.",
          excerpt: chunk,
        }),
      },
    ],
  }, args.signal);

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Entity analysis failed (${response.status}): ${body || response.statusText}`);
  }

  const parsed = extractStructuredPayload(
    responseText(await response.json()),
    "Entity analysis response could not be parsed as JSON.",
  ) as { names?: RawEntityCandidate[]; vocabulary?: RawEntityCandidate[]; items?: RawEntityCandidate[] };
  const normalize = (c: RawEntityCandidate, forcedCategory?: BookEntityCategory): BookEntityRecord | undefined => {
    const sourceTerm = c.sourceTerm?.trim();
    const targetTerm = c.targetTerm?.trim();
    if (!sourceTerm || !targetTerm) return undefined;
    return {
      sourceTerm, targetTerm,
      category: forcedCategory ?? CATEGORY_ALIASES.get(c.category?.trim().toLowerCase() ?? "") ?? "other",
      summary: c.summary?.trim() || "",
      aliases: c.aliases?.map((a) => a.trim()).filter(Boolean).slice(0, 6),
    };
  };
  const rawNames = parsed.names ?? parsed.items;
  return [
    ...(Array.isArray(rawNames) ? rawNames : []).slice(0, MAX_NAMES_PER_CHAPTER).map((c) => normalize(c)),
    ...(Array.isArray(parsed.vocabulary) ? parsed.vocabulary : []).slice(0, MAX_VOCABULARY_PER_CHAPTER).map((c) => normalize(c, "vocabulary")),
  ].filter((e): e is BookEntityRecord => Boolean(e));
}
