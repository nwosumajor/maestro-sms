"use client";

// The header pill. Silent when there is nothing to say — online with nothing
// waiting — so it never becomes furniture people stop reading.
import Link from "next/link";
import { useOffline } from "./OfflineProvider";

export function OfflineStatus() {
  const o = useOffline();
  if (!o) return null;
  if (o.online && o.waiting === 0 && o.attention === 0) return null;
  const parts: string[] = [];
  if (!o.online) parts.push("Offline");
  if (o.waiting > 0) parts.push(`${o.waiting} waiting to sync`);
  if (o.attention > 0) parts.push(`${o.attention} need${o.attention === 1 ? "s" : ""} attention`);
  const tone = o.attention > 0 ? "border-destructive/50 text-destructive" : !o.online ? "border-amber-500/50 text-amber-600 dark:text-amber-400" : "border-primary/40 text-primary";
  return (
    <Link
      href="/sync"
      aria-live="polite"
      className={`hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium sm:inline-flex ${tone}`}
    >
      <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${o.online ? "bg-current" : "animate-pulse bg-current"}`} />
      {parts.join(" · ")}
    </Link>
  );
}

/** The same, for a phone, where the header has no room: a strip under it. */
export function OfflineStrip() {
  const o = useOffline();
  if (!o || (o.online && o.waiting === 0 && o.attention === 0)) return null;
  return (
    <Link href="/sync" className="block border-b border-amber-500/40 bg-amber-500/10 px-4 py-1.5 text-center text-xs text-amber-700 sm:hidden dark:text-amber-300">
      {!o.online ? "Offline — work is saved on this device. " : ""}
      {o.waiting > 0 ? `${o.waiting} waiting to sync. ` : ""}
      {o.attention > 0 ? `${o.attention} need attention.` : ""}
    </Link>
  );
}
