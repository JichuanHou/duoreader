import {
  DEFAULT_SETTINGS, type AppSettings, type BookEntityAnalysisRecord, type BookRecord,
  type ChapterRecord, type GlossaryEntry, type ProgressRecord, type TranslationJobRecord,
  type TranslationKey, type TranslationSegmentRecord,
} from "../app/types";
import { selectForLanguage } from "../services/glossary";
import { nowIso, translationKey } from "../services/utils";
import { dbDelete, dbDeleteMany, dbDeleteWhere, dbFirstChapter, dbGet, dbGetAll, dbGetAllByIndex, dbPut, dbPutMany, dbReplaceChapters } from "./db";

const BOOK_STORES = ["chapters", "progress", "glossaryEntries", "bookEntityAnalyses", "translationJobs", "translationSegments"] as const;
const sortGlossary = (entries: GlossaryEntry[], targetLanguage: string) =>
  selectForLanguage(entries, targetLanguage).sort((a, b) => a.sourceTerm.localeCompare(b.sourceTerm));

export class LibraryRepository {
  async listBooks(): Promise<BookRecord[]> { return (await dbGetAll("books")).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }
  getBook(bookId: string): Promise<BookRecord | undefined> { return dbGet("books", bookId); }
  saveBook(book: BookRecord): Promise<void> { return dbPut("books", { ...book, updatedAt: nowIso() }); }
  getFirstChapter(bookId: string): Promise<ChapterRecord | undefined> { return dbFirstChapter(bookId); }
  async getChapters(bookId: string): Promise<ChapterRecord[]> {
    const range = IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]);
    return (await dbGetAllByIndex("chapters", "bookId_order", range)).sort((a, b) => a.order - b.order);
  }
  async replaceChapters(bookId: string, chapters: ChapterRecord[]): Promise<void> {
    const live = new Set(chapters.map((c) => c.chapterId));
    await dbReplaceChapters(bookId, chapters);
    const orphaned = (r: { bookId: string; chapterId: string }) => r.bookId === bookId && !live.has(r.chapterId);
    await dbDeleteWhere("translationSegments", orphaned, { index: "translationLookup", query: IDBKeyRange.bound([bookId], [bookId, []]) });
    await dbDeleteWhere("translationJobs", orphaned);
    await dbDeleteWhere("glossaryEntries", (e) => e.bookId === bookId && !!e.chapterId && !live.has(e.chapterId), { index: "bookId", query: bookId });
    for (const analysis of await dbGetAllByIndex("bookEntityAnalyses", "bookId", bookId)) {
      if (analysis.bookId !== bookId || !analysis.scannedChapterIds?.length) continue;
      const scanned = analysis.scannedChapterIds.filter((id) => live.has(id));
      if (scanned.length !== analysis.scannedChapterIds.length) await dbPut("bookEntityAnalyses", { ...analysis, scannedChapterIds: scanned });
    }
    const progress = await dbGet("progress", bookId);
    if (progress && !live.has(progress.chapterId)) await dbDelete("progress", bookId);
  }
  async deleteBook(bookId: string): Promise<void> {
    await dbDelete("books", bookId);
    for (const store of BOOK_STORES) await dbDeleteWhere(store, (r) => r.bookId === bookId);
  }
}

export class ReaderProgressRepository {
  getProgress(bookId: string): Promise<ProgressRecord | undefined> { return dbGet("progress", bookId); }
  saveProgress(progress: ProgressRecord): Promise<void> { return dbPut("progress", { ...progress, updatedAt: nowIso() }); }
}

export class SettingsRepository {
  async getSettings(): Promise<AppSettings> {
    const stored = await dbGet("settings", "global");
    return { ...DEFAULT_SETTINGS, ...stored, updatedAt: stored?.updatedAt ?? DEFAULT_SETTINGS.updatedAt };
  }
  saveSettings(settings: AppSettings): Promise<void> { return dbPut("settings", { ...DEFAULT_SETTINGS, ...settings, updatedAt: nowIso() }); }
}

export class TranslationRepository {
  async getSegments(input: TranslationKey): Promise<TranslationSegmentRecord[]> {
    const key = IDBKeyRange.only([input.bookId, input.chapterId, input.targetLanguage]);
    return (await dbGetAllByIndex("translationSegments", "translationLookup", key)).sort((a, b) => a.blockId.localeCompare(b.blockId));
  }
  getJob(input: TranslationKey): Promise<TranslationJobRecord | undefined> { return dbGet("translationJobs", translationKey(input)); }
  saveJob(job: TranslationJobRecord): Promise<void> { return dbPut("translationJobs", { ...job, updatedAt: nowIso() }); }
  saveSegments(segments: TranslationSegmentRecord[]): Promise<void> {
    const updatedAt = nowIso();
    return dbPutMany("translationSegments", segments.map((s) => ({ ...s, updatedAt })));
  }
  async deleteSegments(input: TranslationKey & { blockIds?: string[] }): Promise<void> {
    const wanted = input.blockIds?.length ? new Set(input.blockIds) : undefined;
    const ids = (await this.getSegments(input)).filter((r) => !wanted || wanted.has(r.blockId)).map((r) => r.id);
    await dbDeleteMany("translationSegments", ids);
  }
}

export class GlossaryRepository {
  async listGlobalEntries(targetLanguage: string): Promise<GlossaryEntry[]> {
    return sortGlossary(await dbGetAllByIndex("glossaryEntries", "scope", "global"), targetLanguage);
  }
  async listBookEntries(bookId: string, targetLanguage: string): Promise<GlossaryEntry[]> {
    return sortGlossary(await dbGetAllByIndex("glossaryEntries", "scope_bookId", IDBKeyRange.only(["book", bookId])), targetLanguage);
  }
  async listResolvedEntries(bookId: string, targetLanguage: string): Promise<GlossaryEntry[]> {
    const [globalEntries, bookEntries] = await Promise.all([this.listGlobalEntries(targetLanguage), this.listBookEntries(bookId, targetLanguage)]);
    const merged = new Map([...globalEntries, ...bookEntries].map((e) => [e.sourceTerm.toLowerCase(), e]));
    return Array.from(merged.values()).sort((a, b) => a.sourceTerm.localeCompare(b.sourceTerm));
  }
  saveEntry(entry: GlossaryEntry): Promise<void> { return dbPut("glossaryEntries", { ...entry, updatedAt: nowIso() }); }
  deleteEntry(entryId: string): Promise<void> { return dbDelete("glossaryEntries", entryId); }
  async mergeProposals(entries: GlossaryEntry[]): Promise<number> {
    let written = 0;
    for (const entry of entries) {
      const existing = await dbGet("glossaryEntries", entry.id);
      if (existing && (existing.status ?? "confirmed") !== "proposed") continue;
      await dbPut("glossaryEntries", { ...existing, ...entry, updatedAt: nowIso() });
      written++;
    }
    return written;
  }
  async replaceEntries(scope: "global" | "book", entries: GlossaryEntry[], targetLanguage: string, bookId?: string): Promise<void> {
    await dbDeleteWhere("glossaryEntries", (e) =>
      e.scope === scope && (scope === "global" || e.bookId === bookId) && (!e.targetLanguage || e.targetLanguage === targetLanguage));
    await dbPutMany("glossaryEntries", entries);
  }
}

export class BookEntityAnalysisRepository {
  async getAnalysis(input: { bookId: string; targetLanguage: string }): Promise<BookEntityAnalysisRecord | undefined> {
    const records = await dbGetAllByIndex("bookEntityAnalyses", "analysisLookup", IDBKeyRange.only([input.bookId, input.targetLanguage]));
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  }
  saveAnalysis(record: BookEntityAnalysisRecord): Promise<void> { return dbPut("bookEntityAnalyses", { ...record, updatedAt: nowIso() }); }
}
