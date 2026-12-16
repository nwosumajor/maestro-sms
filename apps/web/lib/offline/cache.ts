// Lists fetched IN ADVANCE so a screen still works when the connection drops:
// a class roll for today's register, the scan desk's member list. Belongs to the
// person who fetched it (refused to anybody else), expires after a day, and is
// wiped on sign-out — a shared device must not keep a school's roll.
import { CACHE_MAX_AGE_MS, deviceStore, type OfflineStore } from "./store";

export async function remember<T>(key: string, userId: string, data: T, store: OfflineStore = deviceStore()): Promise<void> {
  try {
    await store.cachePut({ key, userId, savedAt: Date.now(), data });
  } catch {
    /* a device that cannot store simply has no offline copy — never an error */
  }
}

export async function recall<T>(key: string, userId: string, store: OfflineStore = deviceStore(), now = Date.now()): Promise<{ data: T; savedAt: number } | null> {
  try {
    const e = await store.cacheGet<T>(key);
    if (!e || e.userId !== userId || now - e.savedAt > CACHE_MAX_AGE_MS) return null;
    return { data: e.data, savedAt: e.savedAt };
  } catch {
    return null;
  }
}

/**
 * A LIST PAST ITS AGE IS DELETED, NOT MERELY IGNORED. Rolls are kept per class
 * PER DAY, so a key that is never read again is written every school day: a
 * teacher's phone gathered one dead copy per class per day, for ever. Run when
 * the app opens; one pass over a small store.
 */
export async function pruneOfflineLists(store: OfflineStore = deviceStore(), now = Date.now()): Promise<number> {
  try {
    return await store.cachePrune(now - CACHE_MAX_AGE_MS);
  } catch {
    return 0;
  }
}

/** Sign-out: forget every list fetched for offline use (the OUTBOX is kept). */
export async function forgetOfflineLists(store: OfflineStore = deviceStore()): Promise<void> {
  try {
    await store.cacheClear();
  } catch {
    /* nothing stored */
  }
  try {
    navigator.serviceWorker?.controller?.postMessage({ type: "forget-offline-pages" });
  } catch {
    /* no service worker */
  }
}
