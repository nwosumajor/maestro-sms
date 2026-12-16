// =============================================================================
// Where offline work lives on the device.
// =============================================================================
// Three stores, kept apart on purpose:
//   OUTBOX — actions taken while offline, waiting to be sent. Never wiped on
//            sign-out (that would throw away a register somebody took); each
//            item names the person who took it and is only ever sent as them.
//   CACHE  — lists fetched in advance so a screen works offline (a class roll,
//            the scan desk's member list). Wiped on sign-out, refused by
//            anybody other than the person who fetched it, and expired after
//            CACHE_MAX_AGE_MS — a shared device must not keep a school's roll.
//   DRAFTS — work a person is still TYPING (pupils being registered during an
//            outage). Not wiped on sign-out — that would lose a morning's
//            registrations — and only ever shown to the person who typed them.
// The browser's IndexedDB in the app; an in-memory store in tests.
// =============================================================================

export type OutboxState = "WAITING" | "ATTENTION";

export interface OutboxItem {
  /** Also the Idempotency-Key: the server acts on it once however often it is sent. */
  id: string;
  userId: string;
  /** API path under /api/sms/, e.g. `members/scan/SMS-1A2B`. */
  path: string;
  body: unknown;
  /** What a person reads in the list: "Register — JSS 1A, 15 Dec". */
  label: string;
  /** When it happened, on the SERVER's clock (see clock.ts). */
  occurredAt: number;
  attempts: number;
  nextAttemptAt: number;
  state: OutboxState;
  /** The server's reason, for an item that needs a person. */
  error?: string;
}

export interface CacheEntry<T = unknown> {
  key: string;
  userId: string;
  savedAt: number;
  data: T;
}

export interface OfflineStore {
  outboxAll(): Promise<OutboxItem[]>;
  outboxPut(item: OutboxItem): Promise<void>;
  outboxDelete(id: string): Promise<void>;
  cacheGet<T>(key: string): Promise<CacheEntry<T> | null>;
  cachePut<T>(entry: CacheEntry<T>): Promise<void>;
  cacheClear(): Promise<void>;
  /** Remove lists older than `before` (ms). Returns how many went. */
  cachePrune(before: number): Promise<number>;
  draftGet<T>(key: string): Promise<CacheEntry<T> | null>;
  draftPut<T>(entry: CacheEntry<T>): Promise<void>;
  draftDelete(key: string): Promise<void>;
}

/** A day: long enough to prepare in the morning and work through an outage. */
export const CACHE_MAX_AGE_MS = 24 * 3600_000;

export function memoryStore(): OfflineStore {
  const outbox = new Map<string, OutboxItem>();
  const cache = new Map<string, CacheEntry>();
  const drafts = new Map<string, CacheEntry>();
  return {
    draftGet: async <T,>(k: string) => (drafts.get(k) as CacheEntry<T> | undefined) ?? null,
    draftPut: async (e) => void drafts.set(e.key, e as CacheEntry),
    draftDelete: async (k) => void drafts.delete(k),
    outboxAll: async () => [...outbox.values()].map((i) => ({ ...i })),
    outboxPut: async (i) => void outbox.set(i.id, { ...i }),
    outboxDelete: async (id) => void outbox.delete(id),
    cacheGet: async <T,>(k: string) => (cache.get(k) as CacheEntry<T> | undefined) ?? null,
    cachePut: async (e) => void cache.set(e.key, e as CacheEntry),
    cacheClear: async () => cache.clear(),
    cachePrune: async (before) => {
      let n = 0;
      for (const [k, e] of cache) if (e.savedAt < before) (cache.delete(k), n++);
      return n;
    },
  };
}

const DB = "maestro-offline";
// 2: adds `drafts`. The upgrade only ADDS stores, so a device on 1 keeps its outbox.
const VERSION = 2;

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "id" });
      if (!db.objectStoreNames.contains("cache")) db.createObjectStore("cache", { keyPath: "key" });
      if (!db.objectStoreNames.contains("drafts")) db.createObjectStore("drafts", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run<T>(store: "outbox" | "cache" | "drafts", mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = op(tx.objectStore(store));
        tx.oncomplete = () => {
          db.close();
          resolve(req.result as T);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      }),
  );
}

export function indexedDbStore(): OfflineStore {
  return {
    outboxAll: () => run<OutboxItem[]>("outbox", "readonly", (s) => s.getAll()),
    outboxPut: (i) => run<void>("outbox", "readwrite", (s) => s.put(i)),
    outboxDelete: (id) => run<void>("outbox", "readwrite", (s) => s.delete(id)),
    cacheGet: <T,>(k: string) => run<CacheEntry<T> | undefined>("cache", "readonly", (s) => s.get(k)).then((e) => e ?? null),
    cachePut: (e) => run<void>("cache", "readwrite", (s) => s.put(e)),
    cacheClear: () => run<void>("cache", "readwrite", (s) => s.clear()),
    // One cursor pass; the cache holds a device's working lists, so it is small.
    cachePrune: (before) =>
      open().then(
        (db) =>
          new Promise<number>((resolve, reject) => {
            const tx = db.transaction("cache", "readwrite");
            let n = 0;
            const cur = tx.objectStore("cache").openCursor();
            cur.onsuccess = () => {
              const c = cur.result;
              if (!c) return;
              if ((c.value as CacheEntry).savedAt < before) {
                c.delete();
                n++;
              }
              c.continue();
            };
            tx.oncomplete = () => {
              db.close();
              resolve(n);
            };
            tx.onerror = () => {
              db.close();
              reject(tx.error);
            };
          }),
      ),
    draftGet: <T,>(k: string) => run<CacheEntry<T> | undefined>("drafts", "readonly", (s) => s.get(k)).then((e) => e ?? null),
    draftPut: (e) => run<void>("drafts", "readwrite", (s) => s.put(e)),
    draftDelete: (k) => run<void>("drafts", "readwrite", (s) => s.delete(k)),
  };
}

let shared: OfflineStore | null = null;
/** The device's store — IndexedDB where the browser has it, memory otherwise. */
export function deviceStore(): OfflineStore {
  if (!shared) shared = typeof indexedDB !== "undefined" ? indexedDbStore() : memoryStore();
  return shared;
}
