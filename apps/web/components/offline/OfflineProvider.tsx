"use client";

// =============================================================================
// OfflineProvider — the device's connection, and the work waiting to sync.
// =============================================================================
// Mounted once in AppShell with the signed-in person's id. It sends their
// waiting actions whenever it can: on load, the moment the connection returns,
// and every 20 seconds while something waits and the tab is in view (never in
// a hidden tab — a background tab polling is a battery and data cost on a
// phone). Screens take `useOffline()` to save an action when they cannot send.
// =============================================================================

import * as React from "react";
import { usePathname } from "next/navigation";
import { forgetOfflineLists, pruneOfflineLists } from "@/lib/offline/cache";
import { enqueue, flush, listOutbox, onOutboxChange, type FlushResult } from "@/lib/offline/outbox";

/** Pages that open with no connection — must match OFFLINE_PAGES in public/sw.js. */
export const OFFLINE_PAGES = ["/attendance", "/scan", "/kiosk", "/leave", "/sync", "/gradebook", "/timetable", "/classes", "/admin/import"] as const;
/** Exam sittings are reached at a path carrying their id — must match public/sw.js. */
export const OFFLINE_PAGE_PREFIXES = ["/cbt/sitting/", "/scholarships/sitting/"] as const;
const OWNER_KEY = "maestro-offline-owner";
import type { OutboxItem } from "@/lib/offline/store";

export interface OfflineState {
  userId: string;
  online: boolean;
  /** This person's actions waiting to send. */
  waiting: number;
  /** This person's actions the server refused — a person must read them. */
  attention: number;
  /** Another account's actions on this device, waiting for that person to sign in. */
  others: number;
  save(input: { path: string; body: unknown; label: string; id?: string; occurredAt?: number }): Promise<OutboxItem>;
  /** Send what is waiting NOW. Returns what actually happened — a screen must
   *  report THAT, not the browser's "online" flag, which stays true on a Wi-Fi
   *  router whose internet is down. */
  sendNow(): Promise<FlushResult>;
}

const Ctx = React.createContext<OfflineState | null>(null);

export function OfflineProvider({ userId, children }: { userId: string; children: React.ReactNode }) {
  const [online, setOnline] = React.useState(true);
  const [counts, setCounts] = React.useState({ waiting: 0, attention: 0, others: 0 });
  const pathname = usePathname();

  // A DIFFERENT PERSON on this device: forget the previous person's offline
  // lists and kept pages before anything else runs. (Their RECORDED work stays,
  // and is only ever sent as them.)
  React.useEffect(() => {
    if (!userId) return;
    try {
      const prev = localStorage.getItem(OWNER_KEY);
      if (prev && prev !== userId) void forgetOfflineLists();
      else void pruneOfflineLists();
      localStorage.setItem(OWNER_KEY, userId);
    } catch {
      /* no storage: nothing was kept to forget */
    }
  }, [userId]);

  // Keep a copy of an offline-capable page the person has just opened, so it
  // opens again with no connection (see public/sw.js).
  React.useEffect(() => {
    const keepable =
      pathname && ((OFFLINE_PAGES as readonly string[]).includes(pathname) || OFFLINE_PAGE_PREFIXES.some((p) => pathname.startsWith(p)));
    if (!keepable || !navigator.onLine) return;
    try {
      navigator.serviceWorker?.controller?.postMessage({ type: "keep-offline-page", path: pathname });
    } catch {
      /* no service worker */
    }
  }, [pathname]);

  const refresh = React.useCallback(async () => {
    try {
      const items = await listOutbox();
      setCounts({
        waiting: items.filter((i) => i.userId === userId && i.state === "WAITING").length,
        attention: items.filter((i) => i.userId === userId && i.state === "ATTENTION").length,
        others: items.filter((i) => i.userId !== userId).length,
      });
    } catch {
      /* no device storage: nothing can be waiting */
    }
  }, [userId]);

  const sendNow = React.useCallback(
    () => flush(userId, { force: true }).catch((): FlushResult => ({ sent: 0, attention: 0, stoppedOn: "offline" })),
    [userId],
  );

  React.useEffect(() => {
    setOnline(navigator.onLine);
    void refresh();
    void flush(userId).catch(() => undefined);
    const off = onOutboxChange(() => void refresh());
    const up = () => {
      setOnline(true);
      void flush(userId, { force: true }).catch(() => undefined);
    };
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      off();
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, [userId, refresh]);

  React.useEffect(() => {
    if (counts.waiting === 0) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === "visible") void flush(userId).catch(() => undefined);
    }, 20_000);
    return () => window.clearInterval(t);
  }, [counts.waiting, userId]);

  const value = React.useMemo<OfflineState>(
    () => ({
      userId,
      online,
      ...counts,
      save: (input) => enqueue({ ...input, userId }),
      sendNow,
    }),
    [userId, online, counts, sendNow],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The offline state, or null outside the signed-in shell (the public site). */
export function useOffline(): OfflineState | null {
  return React.useContext(Ctx);
}
