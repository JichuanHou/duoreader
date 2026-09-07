import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type BookEntityAnalysisRecord,
  type BookRecord,
  type ChapterRecord,
  type GlossaryEntry,
  type ProgressRecord,
  type TranslationJobRecord,
  type TranslationSegmentRecord,
} from "../app/types";
import {
  dbDelete,
  dbDeleteWhere,
  dbGet,
  dbGetAll,
  dbGetAllByIndex,
  dbPut,
} from "./db";
import { selectForLanguage } from "../services/glossary";
import { nowIso, translationKey } from "../services/utils";

export class LibraryRepository {
  async listBooks(): Promise<BookRecord[]> {
    const books = await dbGetAll("books");
    return books.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  async getBook(bookId: string): Promise<BookRecord | undefined> {
    return dbGet("books", bookId);
  }

  async saveBook(book: BookRecord): Promise<void> {
    await dbPut("books", { ...book, updatedAt: nowIso() });
  }

  /**
   * The book's chapters, as the parser now reads them, and nothing else.
   *
   * Writing chapters used to be a put per chapter, which is only a replacement
   * while the ids stay the same: re-ingesting under a parser that groups the
   * spine differently leaves every superseded chapter on disk, along with the
   * translations, jobs and proposals filed under it — reachable by nothing,
   * removable by nothing short of deleting the book, and counted against the
   * origin's storage quota for as long as it exists.
   *
   * Sweeping by what survives rather than emptying the book outright keeps a
   * later bump that changes no chapter cheap: it deletes what is genuinely
   * orphaned and leaves a still-valid translation where it is.
   */
  async replaceChapters(bookId: string, chapters: ChapterRecord[]): Promise<void> {
    const live = new Set(chapters.map((chapter) => chapter.chapterId));
    for (const chapter of chapters) {
      await dbPut("chapters", chapter);
    }

    const orphaned = (record: { bookId: string; chapterId: string }): boolean =>
      record.bookId === bookId && !live.has(record.chapterId);

    await dbDeleteWhere("chapters", orphaned);
    await dbDeleteWhere("translationSegments", orphaned);
    await dbDeleteWhere("translationJobs", orphaned);
    // Only a proposal carries a chapter; a term ruled on belongs to the book.
    await dbDeleteWhere(
      "glossaryEntries",
      (entry) => entry.bookId === bookId && !!entry.chapterId && !live.has(entry.chapterId),
    );

    // A scan is remembered so a chapter is mined once. Chapters that no longer
    // exist would keep that record growing for the life of the book.
    for (const analysis of await dbGetAll("bookEntityAnalyses")) {
      if (analysis.bookId !== bookId || !analysis.scannedChapterIds?.length) {
        continue;
      }
      const scanned = analysis.scannedChapterIds.filter((chapterId) => live.has(chapterId));
      if (scanned.length !== analysis.scannedChapterIds.length) {
        await dbPut("bookEntityAnalyses", { ...analysis, scannedChapterIds: scanned });
      }
    }

    // Reading position outlives a re-ingest only if it still points somewhere.
    const progress = await dbGet("progress", bookId);
    if (progress && !live.has(progress.chapterId)) {
      await dbDelete("progress", bookId);
    }
  }

  async getChapters(bookId: string): Promise<ChapterRecord[]> {
    const chapters = await dbGetAllByIndex("chapters", "bookId_order", IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]));
    return chapters.sort((left, right) => left.order - right.order);
  }

  async getChapter(bookId: string, chapterId: string): Promise<ChapterRecord | undefined> {
    return dbGet("chapters", `${bookId}::${chapterId}`);
  }

  async deleteBook(bookId: string): Promise<void> {
    await dbDelete("books", bookId);
    await dbDeleteWhere("chapters", (chapter) => chapter.bookId === bookId);
    await dbDeleteWhere("progress", (progress) => progress.bookId === bookId);
    await dbDeleteWhere("glossaryEntries", (entry) => entry.bookId === bookId);
    await dbDeleteWhere("bookEntityAnalyses", (analysis) => analysis.bookId === bookId);
    await dbDeleteWhere("translationJobs", (job) => job.bookId === bookId);
    await dbDeleteWhere("translationSegments", (segment) => segment.bookId === bookId);
  }
}

export class ReaderProgressRepository {
  async getProgress(bookId: string): Promise<ProgressRecord | undefined> {
    return dbGet("progress", bookId);
  }

  async saveProgress(progress: ProgressRecord): Promise<void> {
    await dbPut("progress", { ...progress, updatedAt: nowIso() });
  }
}

export class SettingsRepository {
  async getSettings(): Promise<AppSettings> {
    const stored = await dbGet("settings", "global");
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      updatedAt: stored?.updatedAt ?? DEFAULT_SETTINGS.updatedAt,
    };
  }

  async saveSettings(settings: AppSettings): Promise<void> {
    await dbPut("settings", {
      ...DEFAULT_SETTINGS,
      ...settings,
      updatedAt: nowIso(),
    });
  }
}

export class TranslationRepository {
  async getSegments(input: {
    bookId: string;
    chapterId: string;
    targetLanguage: string;
  }): Promise<TranslationSegmentRecord[]> {
    const key = [input.bookId, input.chapterId, input.targetLanguage];
    const records = await dbGetAllByIndex("translationSegments", "translationLookup", IDBKeyRange.only(key));
    return records.sort((left, right) => left.blockId.localeCompare(right.blockId));
  }

  async getJob(input: {
    bookId: string;
    chapterId: string;
    targetLanguage: string;
  }): Promise<TranslationJobRecord | undefined> {
    return dbGet("translationJobs", translationKey(input));
  }

  async saveJob(job: TranslationJobRecord): Promise<void> {
    await dbPut("translationJobs", { ...job, updatedAt: nowIso() });
  }

  async saveSegments(segments: TranslationSegmentRecord[]): Promise<void> {
    for (const segment of segments) {
      await dbPut("translationSegments", { ...segment, updatedAt: nowIso() });
    }
  }

  /** Without blockIds, the chapter's translation in that language, entire. */
  async deleteSegments(input: {
    bookId: string;
    chapterId: string;
    targetLanguage: string;
    blockIds?: string[];
  }): Promise<void> {
    const wanted = input.blockIds?.length ? new Set(input.blockIds) : undefined;
    const records = await this.getSegments(input);
    for (const record of records) {
      if (wanted && !wanted.has(record.blockId)) {
        continue;
      }
      await dbDelete("translationSegments", record.id);
    }
  }

}

export class GlossaryRepository {
  async listGlobalEntries(targetLanguage: string): Promise<GlossaryEntry[]> {
    const entries = await dbGetAllByIndex("glossaryEntries", "scope", "global");
    return selectForLanguage(entries, targetLanguage).sort((left, right) =>
      left.sourceTerm.localeCompare(right.sourceTerm),
    );
  }

  async listBookEntries(bookId: string, targetLanguage: string): Promise<GlossaryEntry[]> {
    const entries = await dbGetAllByIndex("glossaryEntries", "scope_bookId", IDBKeyRange.only(["book", bookId]));
    return selectForLanguage(entries, targetLanguage).sort((left, right) =>
      left.sourceTerm.localeCompare(right.sourceTerm),
    );
  }

  async listResolvedEntries(bookId: string, targetLanguage: string): Promise<GlossaryEntry[]> {
    const [globalEntries, bookEntries] = await Promise.all([
      this.listGlobalEntries(targetLanguage),
      this.listBookEntries(bookId, targetLanguage),
    ]);
    const merged = new Map(globalEntries.map((entry) => [entry.sourceTerm.toLowerCase(), entry]));
    for (const entry of bookEntries) {
      merged.set(entry.sourceTerm.toLowerCase(), entry);
    }
    return Array.from(merged.values()).sort((left, right) => left.sourceTerm.localeCompare(right.sourceTerm));
  }

  async saveEntry(entry: GlossaryEntry): Promise<void> {
    await dbPut("glossaryEntries", { ...entry, updatedAt: nowIso() });
  }

  async deleteEntry(entryId: string): Promise<void> {
    await dbDelete("glossaryEntries", entryId);
  }

  /**
   * Writes scan results without touching terms the reader has already ruled on:
   * a confirmed or dismissed entry keeps its wording and status.
   */
  async mergeProposals(entries: GlossaryEntry[]): Promise<number> {
    let written = 0;
    for (const entry of entries) {
      const existing = await dbGet("glossaryEntries", entry.id);
      if (existing && (existing.status ?? "confirmed") !== "proposed") {
        continue;
      }
      await dbPut("glossaryEntries", { ...existing, ...entry, updatedAt: nowIso() });
      written += 1;
    }
    return written;
  }

  /** Replaces only what the caller could see: the given scope and language. */
  async replaceEntries(
    scope: "global" | "book",
    entries: GlossaryEntry[],
    targetLanguage: string,
    bookId?: string,
  ): Promise<void> {
    await dbDeleteWhere(
      "glossaryEntries",
      (entry) =>
        entry.scope === scope &&
        (scope === "global" ? true : entry.bookId === bookId) &&
        (!entry.targetLanguage || entry.targetLanguage === targetLanguage),
    );
    for (const entry of entries) {
      await dbPut("glossaryEntries", entry);
    }
  }
}

export class BookEntityAnalysisRepository {
  async getAnalysis(input: {
    bookId: string;
    targetLanguage: string;
  }): Promise<BookEntityAnalysisRecord | undefined> {
    const records = await dbGetAllByIndex(
      "bookEntityAnalyses",
      "analysisLookup",
      IDBKeyRange.only([input.bookId, input.targetLanguage]),
    );
    return records.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
  }

  async saveAnalysis(record: BookEntityAnalysisRecord): Promise<void> {
    await dbPut("bookEntityAnalyses", { ...record, updatedAt: nowIso() });
  }
}
