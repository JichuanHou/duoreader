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
const DB_VERSION = 3;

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
      request.onupgradeneeded = () => {
        const db = request.result;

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
          store.createIndex("analysisLookup", ["bookId", "targetLanguage", "model"], { unique: false });
        }

        if (!db.objectStoreNames.contains("translationJobs")) {
          db.createObjectStore("translationJobs", { keyPath: "id" });
        }

        if (!db.objectStoreNames.contains("translationSegments")) {
          const store = db.createObjectStore("translationSegments", { keyPath: "id" });
          store.createIndex("chapterLookup", ["bookId", "chapterId"], { unique: false });
          store.createIndex(
            "translationLookup",
            ["bookId", "chapterId", "targetLanguage", "model", "promptHash"],
            { unique: false },
          );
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
