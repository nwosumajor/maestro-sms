// =============================================================================
// What makes two webhook deliveries THE SAME event — per rail (stage 4)
// =============================================================================
// The inbox de-duplicates on (gateway, providerEventId). Get the identity wrong
// in one direction and a retry is processed twice (harmless today, because
// settlement is idempotent on the reference — but the inbox exists so that is
// not the ONLY guard). Get it wrong in the other and two DIFFERENT events
// collapse into one, and the second is silently never processed. That second
// failure is the dangerous one, so where a rail is ambiguous the payload hash
// is added: an identical redelivery still matches, anything different does not.
//
//   STRIPE    every event carries `id` (evt_…), stable across retries.
//   PAYSTACK  no event id at all. `<event>:<data.id>` — the transaction (or
//             dispute) id is stable across retries of ONE event. DISPUTE events
//             repeat legitimately (charge.dispute.remind is sent more than once
//             for one dispute, carrying a new deadline), so they add the hash.
//   null      no stable identity: recorded and processed, never de-duplicated —
//             downstream idempotency remains the guard (R4 in the plan).
// =============================================================================

import { createHash } from "node:crypto";

export function payloadHash(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export function paystackEventId(event: { event?: string; data?: { id?: number | string | null } } | null | undefined, hash: string): string | null {
  const type = event?.event;
  const id = event?.data?.id;
  if (!type || id === undefined || id === null || String(id) === "") return null;
  return type.startsWith("charge.dispute.") ? `${type}:${String(id)}:${hash.slice(0, 16)}` : `${type}:${String(id)}`;
}

export function stripeEventId(event: { id?: string | null } | null | undefined): string | null {
  const id = event?.id;
  return typeof id === "string" && /^evt_[A-Za-z0-9]+$/.test(id) ? id : null;
}
