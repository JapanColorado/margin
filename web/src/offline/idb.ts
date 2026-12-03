// A tiny promise wrapper over IndexedDB: just what offline practice needs, no dependency.
// "bundles" holds a book's batch; "sessions" holds runs of offline practice until they are synced.
// One database, two stores, both keyed by a property of the record.

const NAME = "margin-offline";
const VERSION = 1;
export type StoreName = "bundles" | "sessions";
const KEYS: Record<StoreName, string> = { bundles: "book_id", sessions: "id" };

let opening: Promise<IDBDatabase> | null = null;

function db(): Promise<IDBDatabase> {
  if (opening) return opening;
  opening = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("This browser has no IndexedDB, so practice cannot be stored on the device."));
      return;
    }
    const req = indexedDB.open(NAME, VERSION);
    req.onupgradeneeded = () => {
      for (const [store, keyPath] of Object.entries(KEYS)) {
        if (!req.result.objectStoreNames.contains(store)) req.result.createObjectStore(store, { keyPath });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("The device's storage could not be opened."));
    req.onblocked = () => reject(new Error("The device's storage is in use by another tab."));
  });
  // A failed open is not remembered: private windows and full disks can recover.
  opening.catch(() => (opening = null));
  return opening;
}

function run<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return db().then(
    (d) =>
      new Promise<T>((resolve, reject) => {
        const tx = d.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        // A write counts once the transaction has committed, not when the request succeeds.
        tx.oncomplete = () => resolve(req.result);
        tx.onerror = () => reject(tx.error ?? req.error ?? new Error("The device's storage refused the change."));
        tx.onabort = () => reject(tx.error ?? new Error("The device's storage refused the change."));
      }),
  );
}

export const idbGet = <T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> => run<T | undefined>(store, "readonly", (s) => s.get(key) as IDBRequest<T | undefined>);
export const idbAll = <T>(store: StoreName): Promise<T[]> => run<T[]>(store, "readonly", (s) => s.getAll() as IDBRequest<T[]>);
export const idbPut = (store: StoreName, value: unknown): Promise<void> => run(store, "readwrite", (s) => s.put(value)).then(() => undefined);
export const idbDelete = (store: StoreName, key: IDBValidKey): Promise<void> => run(store, "readwrite", (s) => s.delete(key)).then(() => undefined);
