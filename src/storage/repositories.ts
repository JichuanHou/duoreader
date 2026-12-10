import {
  DEFAULT_SETTINGS, type AppSettings, type BookRecord, type ChapterRecord,
  type GlossaryEntry, type ProgressRecord, type TranslationJobRecord,
  type TranslationKey, type TranslationSegmentRecord,
} from "../app/types";
import { selectForLanguage } from "../services/glossary";
import { nowIso, translationKey } from "../services/utils";
import { dbDelete, dbDeleteMany, dbDeleteWhere, dbGet, dbGetAll, dbGetAllByIndex, dbPut, dbPutMany, dbReplaceChapters } from "./db";

const BOOK_STORES = ["chapters", "progress", "glossaryEntries", "bookEntityAnalyses", "translationJobs", "translationSegments"] as const;
const sortGlossary = (entries: GlossaryEntry[], targetLanguage: string) =>
  selectForLanguage(entries, targetLanguage).sort((a, b) => a.sourceTerm.localeCompare(b.sourceTerm));

const SETTINGS_CACHE_KEY = "duoreader.settings.v1";

export class LibraryRepository {
  private booksCache: BookRecord[] | null = null;
  private chaptersCache = new Map<string, ChapterRecord[]>();

  getCachedBooks(): BookRecord[] | null { return this.booksCache; }
  getCachedBook(bookId: string): BookRecord | undefined { return this.booksCache?.find((b) => b.id === bookId); }
  getCachedChapters(bookId: string): ChapterRecord[] | undefined { return this.chaptersCache.get(bookId); }

  private cacheChapters(bookId: string, chapters: ChapterRecord[]): void {
    this.chaptersCache.delete(bookId);
    this.chaptersCache.set(bookId, chapters);
    if (this.chaptersCache.size > 2) {
      const oldest = this.chaptersCache.keys().next().value;
      if (oldest) this.chaptersCache.delete(oldest);
    }
  }

  async listBooks(): Promise<BookRecord[]> {
    const books = (await dbGetAll("books")).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    this.booksCache = books;
    return books;
  }
  async getBook(bookId: string): Promise<BookRecord | undefined> {
    const cached = this.getCachedBook(bookId);
    if (cached) return cached;
    return dbGet("books", bookId);
  }
  async saveBook(book: BookRecord): Promise<void> {
    const saved = { ...book, updatedAt: nowIso() };
    await dbPut("books", saved);
    if (this.booksCache) {
      this.booksCache = [saved, ...this.booksCache.filter((b) => b.id !== saved.id)]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }
  }
  async getChapters(bookId: string): Promise<ChapterRecord[]> {
    const cached = this.chaptersCache.get(bookId);
    if (cached) return cached;
    const range = IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]);
    const chapters = (await dbGetAllByIndex("chapters", "bookId_order", range)).sort((a, b) => a.order - b.order);
    this.cacheChapters(bookId, chapters);
    return chapters;
  }
  async replaceChapters(bookId: string, chapters: ChapterRecord[]): Promise<void> {
    const live = new Set(chapters.map((c) => c.chapterId));
    await dbReplaceChapters(bookId, chapters);
    this.cacheChapters(bookId, [...chapters].sort((a, b) => a.order - b.order));
    const orphaned = (r: { bookId: string; chapterId: string }) => r.bookId === bookId && !live.has(r.chapterId);
    await dbDeleteWhere("translationSegments", orphaned, { index: "translationLookup", query: IDBKeyRange.bound([bookId], [bookId, []]) });
    await dbDeleteWhere("translationJobs", orphaned);
    await dbDeleteWhere("glossaryEntries", (e) => e.bookId === bookId && !!e.chapterId && !live.has(e.chapterId), { index: "bookId", query: bookId });
    const progress = await dbGet("progress", bookId);
    if (progress && !live.has(progress.chapterId)) await dbDelete("progress", bookId);
  }
  async deleteBook(bookId: string): Promise<void> {
    await dbDelete("books", bookId);
    for (const store of BOOK_STORES) await dbDeleteWhere(store, (r) => r.bookId === bookId);
    this.chaptersCache.delete(bookId);
    if (this.booksCache) this.booksCache = this.booksCache.filter((b) => b.id !== bookId);
  }
}

export class ReaderProgressRepository {
  private progressCache: Record<string, ProgressRecord> | null = null;

  getCachedProgressMap(): Record<string, ProgressRecord> | null { return this.progressCache; }
  dropCachedProgress(bookId: string): void {
    if (!this.progressCache || !(bookId in this.progressCache)) return;
    const next = { ...this.progressCache };
    delete next[bookId];
    this.progressCache = next;
  }

  async listAllProgress(): Promise<Record<string, ProgressRecord>> {
    const all = await dbGetAll("progress");
    const map = Object.fromEntries(all.map((p) => [p.bookId, p]));
    this.progressCache = map;
    return map;
  }
  async getProgress(bookId: string): Promise<ProgressRecord | undefined> {
    if (this.progressCache && bookId in this.progressCache) return this.progressCache[bookId];
    const record = await dbGet("progress", bookId);
    if (record && this.progressCache) this.progressCache = { ...this.progressCache, [bookId]: record };
    return record;
  }
  async saveProgress(progress: ProgressRecord): Promise<void> {
    const saved = { ...progress, updatedAt: nowIso() };
    if (this.progressCache) this.progressCache = { ...this.progressCache, [saved.bookId]: saved };
    await dbPut("progress", saved);
  }
}

export class SettingsRepository {
  getCachedSettings(): AppSettings | null {
    if (typeof localStorage === "undefined") return null;
    try {
      const raw = localStorage.getItem(SETTINGS_CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      return { ...DEFAULT_SETTINGS, ...parsed, updatedAt: parsed.updatedAt ?? DEFAULT_SETTINGS.updatedAt };
    } catch { return null; }
  }
  private writeCache(settings: AppSettings): void {
    if (typeof localStorage === "undefined") return;
    try { localStorage.setItem(SETTINGS_CACHE_KEY, JSON.stringify(settings)); } catch {}
  }
  async getSettings(): Promise<AppSettings> {
    const stored = await dbGet("settings", "global");
    const resolved = { ...DEFAULT_SETTINGS, ...stored, updatedAt: stored?.updatedAt ?? DEFAULT_SETTINGS.updatedAt };
    this.writeCache(resolved);
    return resolved;
  }
  async saveSettings(settings: AppSettings): Promise<void> {
    const saved = { ...DEFAULT_SETTINGS, ...settings, updatedAt: nowIso() };
    this.writeCache(saved);
    await dbPut("settings", saved);
  }
}

export class TranslationRepository {
  private segmentsCache = new Map<string, TranslationSegmentRecord[]>();
  private jobsCache = new Map<string, TranslationJobRecord | undefined>();

  private setBounded<V>(map: Map<string, V>, key: string, value: V, max = 16): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }

  getCachedSegments(input: TranslationKey): TranslationSegmentRecord[] | undefined {
    return this.segmentsCache.get(translationKey(input));
  }
  getCachedJob(input: TranslationKey): TranslationJobRecord | undefined {
    return this.jobsCache.get(translationKey(input));
  }
  invalidateBook(bookId: string): void {
    const prefix = `${bookId}::`;
    for (const k of this.segmentsCache.keys()) if (k.startsWith(prefix)) this.segmentsCache.delete(k);
    for (const k of this.jobsCache.keys()) if (k.startsWith(prefix)) this.jobsCache.delete(k);
  }

  async getSegments(input: TranslationKey): Promise<TranslationSegmentRecord[]> {
    const cacheKey = translationKey(input);
    const cached = this.segmentsCache.get(cacheKey);
    if (cached) return cached;
    const key = IDBKeyRange.only([input.bookId, input.chapterId, input.targetLanguage]);
    const list = (await dbGetAllByIndex("translationSegments", "translationLookup", key)).sort((a, b) => a.blockId.localeCompare(b.blockId));
    this.setBounded(this.segmentsCache, cacheKey, list);
    return list;
  }
  async getBookSegments(bookId: string, targetLanguage: string): Promise<Map<string, TranslationSegmentRecord[]>> {
    const range = IDBKeyRange.bound([bookId], [bookId, []]);
    const all = await dbGetAllByIndex("translationSegments", "translationLookup", range);
    const byChapter = new Map<string, TranslationSegmentRecord[]>();
    for (const seg of all) {
      if (seg.targetLanguage !== targetLanguage) continue;
      const list = byChapter.get(seg.chapterId);
      if (list) list.push(seg);
      else byChapter.set(seg.chapterId, [seg]);
    }
    return byChapter;
  }
  async getJob(input: TranslationKey): Promise<TranslationJobRecord | undefined> {
    const cacheKey = translationKey(input);
    if (this.jobsCache.has(cacheKey)) return this.jobsCache.get(cacheKey);
    const job = await dbGet("translationJobs", cacheKey);
    this.setBounded(this.jobsCache, cacheKey, job);
    return job;
  }
  async saveJob(job: TranslationJobRecord): Promise<void> {
    const saved = { ...job, updatedAt: nowIso() };
    this.setBounded(this.jobsCache, translationKey(saved), saved);
    await dbPut("translationJobs", saved);
  }
  async saveSegments(segments: TranslationSegmentRecord[]): Promise<void> {
    if (!segments.length) return;
    const updatedAt = nowIso();
    const stamped = segments.map((s) => ({ ...s, updatedAt }));
    const byKey = new Map<string, TranslationSegmentRecord[]>();
    for (const s of stamped) {
      const k = translationKey(s);
      const list = byKey.get(k);
      if (list) list.push(s); else byKey.set(k, [s]);
    }
    for (const [k, incoming] of byKey) {
      const existing = this.segmentsCache.get(k);
      if (!existing) continue;
      const merged = new Map(existing.map((s) => [s.blockId, s]));
      for (const s of incoming) merged.set(s.blockId, s);
      this.setBounded(this.segmentsCache, k, Array.from(merged.values()).sort((a, b) => a.blockId.localeCompare(b.blockId)));
    }
    await dbPutMany("translationSegments", stamped);
  }
  async deleteSegments(input: TranslationKey & { blockIds?: string[] }): Promise<void> {
    const wanted = input.blockIds?.length ? new Set(input.blockIds) : undefined;
    const current = await this.getSegments(input);
    const ids = current.filter((r) => !wanted || wanted.has(r.blockId)).map((r) => r.id);
    await dbDeleteMany("translationSegments", ids);
    const cacheKey = translationKey(input);
    if (this.segmentsCache.has(cacheKey)) {
      const remaining = wanted ? current.filter((r) => !wanted.has(r.blockId)) : [];
      this.setBounded(this.segmentsCache, cacheKey, remaining);
    }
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
  async replaceEntries(scope: "global" | "book", entries: GlossaryEntry[], targetLanguage: string, bookId?: string): Promise<void> {
    await dbDeleteWhere("glossaryEntries", (e) =>
      e.scope === scope && (scope === "global" || e.bookId === bookId) && (!e.targetLanguage || e.targetLanguage === targetLanguage));
    await dbPutMany("glossaryEntries", entries);
  }
}
