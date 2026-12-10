import type {
  AppSettings, BookRecord, ChapterRecord, GlossaryEntry,
  ProgressRecord, TranslationJobRecord, TranslationSegmentRecord,
} from "../app/types";
import { translationKey } from "../services/utils";

type StoreMap = {
  books: BookRecord; chapters: ChapterRecord; progress: ProgressRecord; settings: AppSettings;
  glossaryEntries: GlossaryEntry; bookEntityAnalyses: { id: string; bookId: string };
  translationJobs: TranslationJobRecord; translationSegments: TranslationSegmentRecord;
};

const translationIndex = ["bookId", "chapterId", "targetLanguage"];
const analysisIndex = ["bookId", "targetLanguage"];
const stores: Record<keyof StoreMap, { keyPath: string; indexes?: Record<string, string | string[]> }> = {
  books: { keyPath: "id" },
  chapters: { keyPath: "id", indexes: { bookId: "bookId", bookId_order: ["bookId", "order"] } },
  progress: { keyPath: "bookId" },
  settings: { keyPath: "id" },
  glossaryEntries: { keyPath: "id", indexes: { scope: "scope", bookId: "bookId", scope_bookId: ["scope", "bookId"] } },
  bookEntityAnalyses: { keyPath: "id", indexes: { bookId: "bookId", analysisLookup: analysisIndex } },
  translationJobs: { keyPath: "id" },
  translationSegments: { keyPath: "id", indexes: { chapterLookup: ["bookId", "chapterId"], translationLookup: translationIndex } },
};

let dbPromise: Promise<IDBDatabase> | undefined;

export function openDatabase(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("duoreader-db", 4);
    req.onerror = () => { dbPromise = undefined; reject(req.error); };
    req.onblocked = () => {
      dbPromise = undefined;
      reject(new Error("Local database upgrade is blocked. Close other DuoReader tabs, then refresh this page."));
    };
    req.onupgradeneeded = (event) => {
      const db = req.result;
      for (const [name, { keyPath, indexes }] of Object.entries(stores)) {
        if (db.objectStoreNames.contains(name)) continue;
        const store = db.createObjectStore(name, { keyPath });
        for (const [index, keys] of Object.entries(indexes ?? {})) store.createIndex(index, keys);
      }
      if (event.oldVersion > 0 && event.oldVersion < 4 && req.transaction) narrowTranslationIdentity(req.transaction);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); dbPromise = undefined; };
      resolve(db);
    };
  }));
}

if (typeof indexedDB !== "undefined") {
  void openDatabase().catch(() => {});
}

function narrowTranslationIdentity(tx: IDBTransaction): void {
  const replaceIndex = (store: IDBObjectStore, name: string, keys: string[]) => {
    if (store.indexNames.contains(name)) store.deleteIndex(name);
    store.createIndex(name, keys);
  };
  const segments = tx.objectStore("translationSegments");
  replaceIndex(segments, "translationLookup", translationIndex);
  rekeyStore<TranslationSegmentRecord>(segments, (s) => ({
    id: `${translationKey(s)}::${s.blockId}`, rank: s.status === "completed" && s.translatedText ? 1 : 0,
  }));
  rekeyStore<TranslationJobRecord>(tx.objectStore("translationJobs"), (j) => ({ id: translationKey(j), rank: 0 }));
  replaceIndex(tx.objectStore("bookEntityAnalyses"), "analysisLookup", analysisIndex);
}

function rekeyStore<T extends { id: string; updatedAt: string }>(
  store: IDBObjectStore, describe: (record: T) => { id: string; rank: number },
): void {
  const req = store.getAll();
  req.onsuccess = () => {
    const records = req.result as T[];
    if (!records.length) return;
    const survivors = new Map<string, { record: T; id: string; rank: number }>();
    for (const record of records) {
      const { id, rank } = describe(record);
      const held = survivors.get(id);
      if (!held || rank > held.rank || (rank === held.rank && record.updatedAt > held.record.updatedAt)) {
        survivors.set(id, { record, id, rank });
      }
    }
    store.clear();
    for (const { record, id } of survivors.values()) store.put({ ...record, id });
  };
}

async function withTx<K extends keyof StoreMap, T = void>(
  name: K, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T> {
  const tx = (await openDatabase()).transaction(name, mode);
  return new Promise<T>((resolve, reject) => {
    let result: T;
    const req = run(tx.objectStore(name));
    if (req) { req.onsuccess = () => { result = req.result; }; req.onerror = () => reject(req.error); }
    tx.oncomplete = () => resolve(result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export const dbPut = <K extends keyof StoreMap>(name: K, value: StoreMap[K]): Promise<void> => withTx(name, "readwrite", (s) => { s.put(value); });
export const dbPutMany = <K extends keyof StoreMap>(name: K, values: StoreMap[K][]): Promise<void> =>
  values.length ? withTx(name, "readwrite", (s) => { for (const value of values) s.put(value); }) : Promise.resolve();
export const dbGet = <K extends keyof StoreMap>(name: K, key: IDBValidKey): Promise<StoreMap[K] | undefined> => withTx(name, "readonly", (s) => s.get(key));
export const dbDelete = <K extends keyof StoreMap>(name: K, key: IDBValidKey): Promise<void> => withTx(name, "readwrite", (s) => { s.delete(key); });
export const dbDeleteMany = <K extends keyof StoreMap>(name: K, keys: IDBValidKey[]): Promise<void> =>
  keys.length ? withTx(name, "readwrite", (s) => { for (const key of keys) s.delete(key); }) : Promise.resolve();
export const dbGetAll = <K extends keyof StoreMap>(name: K): Promise<StoreMap[K][]> => withTx(name, "readonly", (s) => s.getAll());
export const dbGetAllByIndex = <K extends keyof StoreMap>(name: K, index: string, query: IDBValidKey | IDBKeyRange): Promise<StoreMap[K][]> =>
  withTx(name, "readonly", (s) => s.index(index).getAll(query));
export const dbFirstChapter = (bookId: string): Promise<ChapterRecord | undefined> =>
  withTx("chapters", "readonly", (s) => s.index("bookId_order").get(IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER])));

export function dbReplaceChapters(bookId: string, chapters: ChapterRecord[]): Promise<void> {
  const live = new Set(chapters.map((c) => c.id));
  return withTx("chapters", "readwrite", (store) => {
    const req = store.index("bookId").getAllKeys(bookId);
    req.onsuccess = () => {
      for (const key of req.result) if (!live.has(String(key))) store.delete(key);
      for (const chapter of chapters) store.put(chapter);
    };
  });
}

export function dbDeleteWhere<K extends keyof StoreMap>(
  name: K, predicate: (value: StoreMap[K]) => boolean, filter?: { index: string; query: IDBValidKey | IDBKeyRange },
): Promise<void> {
  return withTx(name, "readwrite", (store) => {
    const req = filter ? store.index(filter.index).openCursor(filter.query) : store.openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (c) { if (predicate(c.value)) c.delete(); c.continue(); }
    };
  });
}
