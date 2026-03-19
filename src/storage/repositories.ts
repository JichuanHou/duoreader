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

  async saveChapters(chapters: ChapterRecord[]): Promise<void> {
    for (const chapter of chapters) {
      await dbPut("chapters", chapter);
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
    model: string;
    promptHash: string;
  }): Promise<TranslationSegmentRecord[]> {
    const key = [input.bookId, input.chapterId, input.targetLanguage, input.model, input.promptHash];
    const records = await dbGetAllByIndex("translationSegments", "translationLookup", IDBKeyRange.only(key));
    return records.sort((left, right) => left.blockId.localeCompare(right.blockId));
  }

  async getJob(input: {
    bookId: string;
    chapterId: string;
    targetLanguage: string;
    model: string;
    promptHash: string;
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

  async deleteSegments(input: {
    bookId: string;
    chapterId: string;
    targetLanguage: string;
    model: string;
    promptHash: string;
  }): Promise<void> {
    const records = await this.getSegments(input);
    for (const record of records) {
      await dbDelete("translationSegments", record.id);
    }
  }

  async listSegmentsForBookContext(input: {
    bookId: string;
    targetLanguage: string;
    model: string;
    promptHash: string;
  }): Promise<TranslationSegmentRecord[]> {
    const all = await dbGetAll("translationSegments");
    return all
      .filter(
        (segment) =>
          segment.bookId === input.bookId &&
          segment.targetLanguage === input.targetLanguage &&
          segment.model === input.model &&
          segment.promptHash === input.promptHash,
      )
      .sort((left, right) => left.blockId.localeCompare(right.blockId));
  }
}

export class GlossaryRepository {
  async listGlobalEntries(): Promise<GlossaryEntry[]> {
    const entries = await dbGetAllByIndex("glossaryEntries", "scope", "global");
    return entries.sort((left, right) => left.sourceTerm.localeCompare(right.sourceTerm));
  }

  async listBookEntries(bookId: string): Promise<GlossaryEntry[]> {
    const entries = await dbGetAllByIndex("glossaryEntries", "scope_bookId", IDBKeyRange.only(["book", bookId]));
    return entries.sort((left, right) => left.sourceTerm.localeCompare(right.sourceTerm));
  }

  async listResolvedEntries(bookId: string): Promise<GlossaryEntry[]> {
    const [globalEntries, bookEntries] = await Promise.all([
      this.listGlobalEntries(),
      this.listBookEntries(bookId),
    ]);
    const merged = new Map(globalEntries.map((entry) => [entry.sourceTerm.toLowerCase(), entry]));
    for (const entry of bookEntries) {
      merged.set(entry.sourceTerm.toLowerCase(), entry);
    }
    return Array.from(merged.values()).sort((left, right) => left.sourceTerm.localeCompare(right.sourceTerm));
  }

  async replaceEntries(scope: "global" | "book", entries: GlossaryEntry[], bookId?: string): Promise<void> {
    await dbDeleteWhere(
      "glossaryEntries",
      (entry) => entry.scope === scope && (scope === "global" ? true : entry.bookId === bookId),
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
    model: string;
  }): Promise<BookEntityAnalysisRecord | undefined> {
    const records = await dbGetAllByIndex(
      "bookEntityAnalyses",
      "analysisLookup",
      IDBKeyRange.only([input.bookId, input.targetLanguage, input.model]),
    );
    return records.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
  }

  async saveAnalysis(record: BookEntityAnalysisRecord): Promise<void> {
    await dbPut("bookEntityAnalyses", { ...record, updatedAt: nowIso() });
  }
}
