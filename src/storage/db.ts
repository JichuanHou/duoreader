import type {
  AppSettings,
  BookEntityAnalysisRecord,
  BookRecord,
  ChapterRecord,
  GlossaryEntry,
  ProgressRecord,
  TranslationJobRecord,
  TranslationSegmentRecord,
} from "../app/types";
import { translationKey } from "../services/utils";

type StoreMap = {
  books: BookRecord;
  chapters: ChapterRecord;
  progress: ProgressRecord;
  settings: AppSettings;
  glossaryEntries: GlossaryEntry;
  bookEntityAnalyses: BookEntityAnalysisRecord;
  translationJobs: TranslationJobRecord;
  translationSegments: TranslationSegmentRecord;
};

const translationIndex = ["bookId", "chapterId", "targetLanguage"];
const analysisIndex = ["bookId", "targetLanguage"];
type StoreDefinition = { keyPath: string; indexes?: Record<string, string | string[]> };
const stores: Record<keyof StoreMap, StoreDefinition> = {
  books: { keyPath: "id" },
  chapters: { keyPath: "id", indexes: { bookId: "bookId", bookId_order: ["bookId", "order"] } },
  progress: { keyPath: "bookId" },
  settings: { keyPath: "id" },
  glossaryEntries: { keyPath: "id", indexes: { scope: "scope", bookId: "bookId", scope_bookId: ["scope", "bookId"] } },
  bookEntityAnalyses: { keyPath: "id", indexes: { bookId: "bookId", analysisLookup: analysisIndex } },
  translationJobs: { keyPath: "id" },
  translationSegments: { keyPath: "id", indexes: { chapterLookup: ["bookId", "chapterId"], translationLookup: translationIndex } },
};

const DB_NAME = "duoreader-db";
const DB_VERSION = 4;

let dbPromise: Promise<IDBDatabase> | undefined;
let activeDb: IDBDatabase | undefined;

export function openDatabase(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onerror = () => {
        dbPromise = undefined;
        reject(request.error);
      };
      request.onblocked = () => {
        dbPromise = undefined;
        reject(
          new Error("Local database upgrade is blocked. Close other DuoReader tabs, then refresh this page."),
        );
      };
      request.onupgradeneeded = (event) => {
        const db = request.result;
        const upgradeTx = request.transaction;

        for (const [name, { keyPath, indexes }] of Object.entries(stores)) {
          if (db.objectStoreNames.contains(name)) continue;
          const store = db.createObjectStore(name, { keyPath });
          for (const [index, keys] of Object.entries(indexes ?? {})) {
            store.createIndex(index, keys);
          }
        }

        if (event.oldVersion > 0 && event.oldVersion < 4 && upgradeTx) {
          narrowTranslationIdentity(upgradeTx);
        }
      };
      request.onsuccess = () => {
        activeDb = request.result;
        activeDb.onversionchange = () => {
          activeDb?.close();
          activeDb = undefined;
          dbPromise = undefined;
        };
        resolve(request.result);
      };
    });
  }

  return dbPromise;
}

/** How a record moves to the new key, and how good a candidate it is to keep. */
interface Rewrite {
  id: string;
  rank: number;
}

/**
 * v4 narrows the identity of a translation to book + chapter + language,
 * dropping the model and the prompt hash it also used to carry. Everything
 * written under the old key is rewritten to the new one. Where several records
 * now collide — one per model or prompt the reader ever used, none of them
 * reachable since the day the setting changed — the best survives: a finished
 * translation beats a failed one, and among equals the newest wins. The rest
 * are deleted, which is the only chance they will ever get to be.
 */
function narrowTranslationIdentity(tx: IDBTransaction): void {
  function replaceIndex(store: IDBObjectStore, name: string, keys: string[]) {
    if (store.indexNames.contains(name)) store.deleteIndex(name);
    store.createIndex(name, keys);
  }
  const segments = tx.objectStore("translationSegments");
  replaceIndex(segments, "translationLookup", translationIndex);
  rekeyStore<TranslationSegmentRecord>(segments, segment => ({
    id: `${translationKey(segment)}::${segment.blockId}`,
    rank: segment.status === "completed" && segment.translatedText ? 1 : 0,
  }));
  rekeyStore<TranslationJobRecord>(tx.objectStore("translationJobs"), job => ({
    id: translationKey(job), rank: 0,
  }));
  replaceIndex(tx.objectStore("bookEntityAnalyses"), "analysisLookup", analysisIndex);
}

function rekeyStore<T extends { id: string; updatedAt: string }>(
  store: IDBObjectStore,
  describe: (record: T) => Rewrite,
): void {
  const request = store.getAll();
  request.onsuccess = () => {
    const records = request.result as T[];
    if (!records.length) {
      return;
    }

    const survivors = new Map<string, { record: T; rewrite: Rewrite }>();
    for (const record of records) {
      const rewrite = describe(record);
      const held = survivors.get(rewrite.id);
      const better =
        !held ||
        rewrite.rank > held.rewrite.rank ||
        (rewrite.rank === held.rewrite.rank && record.updatedAt > held.record.updatedAt);
      if (better) {
        survivors.set(rewrite.id, { record, rewrite });
      }
    }

    // Cleared rather than deleted one by one: every old id is being replaced,
    // and a survivor whose new id equals an old one it did not come from would
    // otherwise be overwritten by the delete that follows it.
    store.clear();
    for (const { record, rewrite } of survivors.values()) {
      store.put({ ...record, id: rewrite.id });
    }
  };
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore<K extends keyof StoreMap, T>(
  name: K, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDatabase();
  const tx = db.transaction(name, mode);
  const request = run(tx.objectStore(name));
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
  const [result] = await Promise.all([requestToPromise(request), done]);
  return result;
}

/** Replace just this book's chapters, with one commit and no reads of chapter bodies. */
export async function dbReplaceChapters(bookId: string, chapters: ChapterRecord[]): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction("chapters", "readwrite");
  const store = tx.objectStore("chapters");
  const oldKeys = store.index("bookId").getAllKeys(bookId);
  const live = new Set(chapters.map(chapter => chapter.id));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    oldKeys.onsuccess = () => {
      for (const key of oldKeys.result) {
        if (!live.has(String(key))) store.delete(key);
      }
      for (const chapter of chapters) store.put(chapter);
    };
  });
}

export function dbFirstChapter(bookId: string): Promise<ChapterRecord | undefined> {
  const range = IDBKeyRange.bound([bookId, 0], [bookId, Number.MAX_SAFE_INTEGER]);
  return withStore("chapters", "readonly", store => store.index("bookId_order").get(range));
}

export async function dbPut<K extends keyof StoreMap>(name: K, value: StoreMap[K]): Promise<void> {
  await withStore(name, "readwrite", store => store.put(value));
}

export function dbGet<K extends keyof StoreMap>(name: K, key: IDBValidKey): Promise<StoreMap[K] | undefined> {
  return withStore(name, "readonly", store => store.get(key));
}

export async function dbDelete<K extends keyof StoreMap>(name: K, key: IDBValidKey): Promise<void> {
  await withStore(name, "readwrite", store => store.delete(key));
}

export function dbGetAll<K extends keyof StoreMap>(name: K): Promise<StoreMap[K][]> {
  return withStore(name, "readonly", store => store.getAll());
}

export function dbGetAllByIndex<K extends keyof StoreMap>(
  name: K, index: string, query: IDBValidKey | IDBKeyRange,
): Promise<StoreMap[K][]> {
  return withStore(name, "readonly", store => store.index(index).getAll(query));
}

export async function dbDeleteWhere<K extends keyof StoreMap>(
  name: K, predicate: (value: StoreMap[K]) => boolean,
  filter?: { index: string; query: IDBValidKey | IDBKeyRange },
): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(name, "readwrite");
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = tx.onabort = () => reject(tx.error);
    const store = tx.objectStore(name);
    const request = filter ? store.index(filter.index).openCursor(filter.query) : store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (predicate(cursor.value)) cursor.delete();
      cursor.continue();
    };
  });
}
