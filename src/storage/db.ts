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

        if (!db.objectStoreNames.contains("books")) {
          db.createObjectStore("books", { keyPath: "id" });
        }

        if (!db.objectStoreNames.contains("chapters")) {
          const store = db.createObjectStore("chapters", { keyPath: "id" });
          store.createIndex("bookId", "bookId", { unique: false });
          store.createIndex("bookId_order", ["bookId", "order"], { unique: false });
        }

        if (!db.objectStoreNames.contains("progress")) {
          db.createObjectStore("progress", { keyPath: "bookId" });
        }

        if (!db.objectStoreNames.contains("settings")) {
          db.createObjectStore("settings", { keyPath: "id" });
        }

        if (!db.objectStoreNames.contains("glossaryEntries")) {
          const store = db.createObjectStore("glossaryEntries", { keyPath: "id" });
          store.createIndex("scope", "scope", { unique: false });
          store.createIndex("bookId", "bookId", { unique: false });
          store.createIndex("scope_bookId", ["scope", "bookId"], { unique: false });
        }

        if (!db.objectStoreNames.contains("bookEntityAnalyses")) {
          const store = db.createObjectStore("bookEntityAnalyses", { keyPath: "id" });
          store.createIndex("bookId", "bookId", { unique: false });
          store.createIndex("analysisLookup", ["bookId", "targetLanguage"], { unique: false });
        }

        if (!db.objectStoreNames.contains("translationJobs")) {
          db.createObjectStore("translationJobs", { keyPath: "id" });
        }

        if (!db.objectStoreNames.contains("translationSegments")) {
          const store = db.createObjectStore("translationSegments", { keyPath: "id" });
          store.createIndex("chapterLookup", ["bookId", "chapterId"], { unique: false });
          store.createIndex("translationLookup", ["bookId", "chapterId", "targetLanguage"], {
            unique: false,
          });
        }

        if (event.oldVersion > 0 && event.oldVersion < 4 && upgradeTx) {
          narrowTranslationIdentity(db, upgradeTx);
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
  /** Records sharing this are the same thing under the old key; one survives. */
  group: string;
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
function narrowTranslationIdentity(db: IDBDatabase, tx: IDBTransaction): void {
  if (db.objectStoreNames.contains("translationSegments")) {
    const store = tx.objectStore("translationSegments");
    if (store.indexNames.contains("translationLookup")) {
      store.deleteIndex("translationLookup");
    }
    store.createIndex("translationLookup", ["bookId", "chapterId", "targetLanguage"], {
      unique: false,
    });
    rekeyStore<TranslationSegmentRecord>(store, (segment) => ({
      group: `${translationKey(segment)}::${segment.blockId}`,
      id: `${translationKey(segment)}::${segment.blockId}`,
      rank: segment.status === "completed" && segment.translatedText ? 1 : 0,
    }));
  }

  if (db.objectStoreNames.contains("translationJobs")) {
    // Jobs were never deleted by anything, so this is also the first sweep of
    // every run that ever finished under a setting since changed.
    rekeyStore<TranslationJobRecord>(tx.objectStore("translationJobs"), (job) => ({
      group: translationKey(job),
      id: translationKey(job),
      rank: 0,
    }));
  }

  if (db.objectStoreNames.contains("bookEntityAnalyses")) {
    const store = tx.objectStore("bookEntityAnalyses");
    if (store.indexNames.contains("analysisLookup")) {
      store.deleteIndex("analysisLookup");
    }
    // Terms a book was scanned for do not depend on which model found them.
    // getAnalysis already takes the newest of whatever it matches, so the
    // records themselves need no rewriting.
    store.createIndex("analysisLookup", ["bookId", "targetLanguage"], { unique: false });
  }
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
      const held = survivors.get(rewrite.group);
      const better =
        !held ||
        rewrite.rank > held.rewrite.rank ||
        (rewrite.rank === held.rewrite.rank && record.updatedAt > held.record.updatedAt);
      if (better) {
        survivors.set(rewrite.group, { record, rewrite });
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
  storeName: K,
  mode: IDBTransactionMode,
  handler: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    handler(store)
      .then((value) => {
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      })
      .catch(reject);
  });
}

export async function dbPut<K extends keyof StoreMap>(storeName: K, value: StoreMap[K]): Promise<void> {
  await withStore(storeName, "readwrite", async (store) => {
    await requestToPromise(store.put(value));
  });
}

export async function dbGet<K extends keyof StoreMap>(
  storeName: K,
  key: IDBValidKey,
): Promise<StoreMap[K] | undefined> {
  return withStore(storeName, "readonly", async (store) => requestToPromise(store.get(key)));
}

export async function dbDelete<K extends keyof StoreMap>(storeName: K, key: IDBValidKey): Promise<void> {
  await withStore(storeName, "readwrite", async (store) => {
    await requestToPromise(store.delete(key));
  });
}

export async function dbGetAll<K extends keyof StoreMap>(storeName: K): Promise<StoreMap[K][]> {
  return withStore(storeName, "readonly", async (store) => requestToPromise(store.getAll()));
}

export async function dbGetAllByIndex<K extends keyof StoreMap>(
  storeName: K,
  indexName: string,
  query: IDBValidKey | IDBKeyRange,
): Promise<StoreMap[K][]> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const store = tx.objectStore(storeName);
    const index = store.index(indexName);
    const request = index.getAll(query);
    request.onsuccess = () => resolve(request.result as StoreMap[K][]);
    request.onerror = () => reject(request.error);
  });
}

export async function dbDeleteWhere<K extends keyof StoreMap>(
  storeName: K,
  predicate: (value: StoreMap[K]) => boolean,
): Promise<void> {
  const all = await dbGetAll(storeName);
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    const store = tx.objectStore(storeName);
    for (const item of all) {
      if (predicate(item)) {
        const key = (item as { id?: string; bookId?: string }).id ?? (item as { bookId: string }).bookId;
        if (key) {
          store.delete(key);
        }
      }
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}
