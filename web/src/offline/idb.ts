// A tiny promise wrapper over IndexedDB: just what offline use needs, no dependency.
// "batch" holds the questions kept for offline practice (one record); "reading" the sections kept
// for offline reading (one record per book, offline/reading.ts); "views" the pages as last seen
// online (offline/views.ts); "events" what was done without a connection until it is synced.
// Each store is keyed by a property of its record. Version 1 (a batch per book, runs of answers)
// is dropped on upgrade; version 3 added "reading" and "views".

const NAME = "margin-offline";
const VERSION = 3;
export type StoreName = "batch" | "events" | "reading" | "views";
const KEYS: Record<StoreName, string> = { batch: "key", events: "id", reading: "book_id", views: "key" };

let opening: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (opening) return opening;
  opening = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("This browser has no IndexedDB, so nothing can be kept on the device."));
      return;
    }
    const req = indexedDB.open(NAME, VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const old of ["bundles", "sessions"]) if (d.objectStoreNames.contains(old)) d.deleteObjectStore(old);
      for (const [store, keyPath] of Object.entries(KEYS)) {
        if (!d.objectStoreNames.contains(store)) d.createObjectStore(store, { keyPath });
      }
    };
    req.onsuccess = () => {
      // Another tab upgrading the database: let it, and open afresh next time.
      req.result.onversionchange = () => {
        req.result.close();
        opening = null;
      };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error ?? new Error("The device's storage could not be opened."));
    req.onblocked = () => reject(new Error("The device's storage is in use by another tab."));
  });
  // A failed open is not remembered: private windows and full disks can recover.
  opening.catch(() => (opening = null));
  return opening;
}

/**
 * Run `fn` in one transaction over `stores`; resolves with what `fn` returned once the
 * transaction has committed (a write counts then, not when its request succeeds). Everything
 * written in one call is written together or not at all.
 */
export function idbTx<T>(stores: StoreName[], mode: IDBTransactionMode, fn: (s: Record<StoreName, IDBObjectStore>, tx: IDBTransaction) => T): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const tx = d.transaction(stores, mode);
        const handles = Object.fromEntries(stores.map((n) => [n, tx.objectStore(n)])) as Record<StoreName, IDBObjectStore>;
        let out: T;
        try {
          out = fn(handles, tx);
        } catch (e) {
          tx.abort();
          reject(e);
          return;
        }
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error ?? new Error("The device's storage refused the change."));
        tx.onabort = () => reject(tx.error ?? new Error("The device's storage refused the change."));
      }),
  );
}

/** The result of a request, once its transaction has committed. */
function one<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return idbTx([store], mode, (s) => fn(s[store])).then((req) => req.result as T);
}

export const idbGet = <T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> => one<T | undefined>(store, "readonly", (s) => s.get(key));
export const idbAll = <T>(store: StoreName): Promise<T[]> => one<T[]>(store, "readonly", (s) => s.getAll());
export const idbPut = (store: StoreName, value: unknown): Promise<void> => one(store, "readwrite", (s) => s.put(value)).then(() => undefined);
export const idbDelete = (store: StoreName, key: IDBValidKey): Promise<void> => one(store, "readwrite", (s) => s.delete(key)).then(() => undefined);
