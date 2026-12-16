// =============================================================================
// THE OUTBOX — actions taken offline, sent when the connection returns.
// =============================================================================
// Rules, each one a way this could otherwise lose or double a record:
//   - SENT IN ORDER, one at a time, oldest first. A clock-out must not arrive
//     before the clock-in it closes, and a register must not race its own edit.
//     A send that fails for a passing reason stops the run; the rest wait.
//   - SENT ONLY AS THE PERSON WHO TOOK IT. Somebody else signing in on the same
//     device never sends another person's register under their own name; the
//     item waits for its owner.
//   - EVERY SEND CARRIES THE SAME KEY (the item's id), so the server acts once
//     however many times the device is unsure and sends again.
//   - A REFUSAL IS NEVER DROPPED. A 4xx the server will not change its mind
//     about (a closed term, a wrong kiosk code) moves the item to ATTENTION with
//     the server's own words, for a person to read and dismiss. Only a SUCCESS
//     removes an item silently.
//   - A PASSING FAILURE IS RETRIED with backoff: no connection, 5xx, 408, 429,
//     the server's "still processing" 409, or a signed-out session (401 — it
//     resumes once its owner signs in again).
// =============================================================================
import { learnServerClock, serverNow } from "./clock";
import { deviceStore, type OfflineStore, type OutboxItem } from "./store";

export const IN_PROGRESS = "IDEMPOTENCY_IN_PROGRESS";
const BASE_BACKOFF_MS = 5_000;
/**
 * A SEND THAT NEVER ANSWERS MUST NOT HOLD THE QUEUE. `fetch` has no timeout of
 * its own, and a connection that dies mid-request can leave one pending for
 * ever — and because only one run goes at a time, every later run waited on it:
 * measured on the local stack, a due batch sat unsent with the server answering
 * in 118ms, until the page was reloaded. A timed-out send is a PASSING failure:
 * retried with the same key, so if the server did act, the resend is answered
 * with the first outcome rather than acting twice.
 */
export const SEND_TIMEOUT_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;

export interface FlushResult {
  sent: number;
  attention: number;
  /** Why the run stopped early, if it did. */
  stoppedOn?: "offline" | "signed-out" | "retry";
}

type Listener = () => void;
const listeners = new Set<Listener>();
export function onOutboxChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
const changed = () => listeners.forEach((fn) => fn());

/** A key the server accepts (letters, digits, - and _). */
export function newKey(): string {
  const c = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `off-${c.replace(/[^A-Za-z0-9_-]/g, "")}`;
}

export async function enqueue(
  input: { userId: string; path: string; body: unknown; label: string; id?: string; occurredAt?: number },
  store: OfflineStore = deviceStore(),
): Promise<OutboxItem> {
  const at = input.occurredAt ?? serverNow();
  const item: OutboxItem = {
    id: input.id ?? newKey(),
    userId: input.userId,
    path: input.path,
    body: input.body,
    label: input.label,
    occurredAt: at,
    attempts: 0,
    nextAttemptAt: 0,
    state: "WAITING",
  };
  await store.outboxPut(item);
  changed();
  return item;
}

export async function listOutbox(store: OfflineStore = deviceStore()): Promise<OutboxItem[]> {
  return (await store.outboxAll()).sort((a, b) => a.occurredAt - b.occurredAt || a.id.localeCompare(b.id));
}

/** Dismiss an item a person has read (ATTENTION), or withdraw one still waiting. */
export async function dismiss(id: string, store: OfflineStore = deviceStore()): Promise<void> {
  await store.outboxDelete(id);
  changed();
}

/** Move an ATTENTION item back to the queue — e.g. after the office reopened a register. */
export async function retry(id: string, store: OfflineStore = deviceStore()): Promise<void> {
  const item = (await store.outboxAll()).find((i) => i.id === id);
  if (!item) return;
  await store.outboxPut({ ...item, state: "WAITING", attempts: 0, nextAttemptAt: 0, error: undefined });
  changed();
}

async function reason(res: Response): Promise<{ text: string; code?: string }> {
  try {
    const j = (await res.json()) as { message?: string | string[]; code?: string };
    const m = Array.isArray(j.message) ? j.message.join("; ") : j.message;
    return { text: m || `Refused (${res.status})`, code: j.code };
  } catch {
    return { text: `Refused (${res.status})` };
  }
}

let running: Promise<FlushResult> | null = null;

/** Send what is due, in order, as `userId`. One run at a time per page. */
export function flush(
  userId: string,
  opts: { store?: OfflineStore; fetchImpl?: typeof fetch; now?: () => number; force?: boolean; timeoutMs?: number } = {},
): Promise<FlushResult> {
  if (running) return running;
  running = doFlush(userId, opts).finally(() => {
    running = null;
  });
  return running;
}

async function doFlush(
  userId: string,
  {
    store = deviceStore(),
    fetchImpl = fetch,
    now = Date.now,
    force = false,
    timeoutMs = SEND_TIMEOUT_MS,
  }: { store?: OfflineStore; fetchImpl?: typeof fetch; now?: () => number; force?: boolean; timeoutMs?: number },
): Promise<FlushResult> {
  const out: FlushResult = { sent: 0, attention: 0 };
  const items = (await listOutbox(store)).filter((i) => i.userId === userId && i.state === "WAITING");
  for (const item of items) {
    // `force`: the connection has just come back, or a person pressed Send —
    // waiting out a backoff that was about the network is pointless now.
    if (!force && item.nextAttemptAt > now()) {
      out.stoppedOn = "retry";
      break; // in order: nothing after it may overtake it
    }
    let res: Response;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      res = await Promise.race([
        fetchImpl(`/api/sms/${item.path}`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": item.id,
            // For the school's offline-sync report: when it was done, and what
            // its owner saw in their queue. Encoded — a header is ASCII.
            "X-Offline-Recorded-At": String(Math.round(item.occurredAt)),
            "X-Offline-Label": encodeURIComponent(item.label.slice(0, 120)),
          },
          body: JSON.stringify(item.body),
          cache: "no-store",
          signal: abort.signal,
        }),
        // Raced as well as aborted: an implementation that ignores the signal
        // must not be able to hold the queue either.
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            abort.abort();
            reject(new Error("timeout"));
          }, timeoutMs);
        }),
      ]);
    } catch (e) {
      await backoff(store, item, now(), e instanceof Error && e.message === "timeout" ? "No answer from the school's system" : "No connection");
      out.stoppedOn = "offline";
      break;
    }
    clearTimeout(timer);
    learnServerClock(res);
    if (res.ok) {
      await store.outboxDelete(item.id);
      out.sent++;
      continue;
    }
    const why = await reason(res);
    const passing = res.status >= 500 || res.status === 408 || res.status === 429 || res.status === 401 || (res.status === 409 && why.code === IN_PROGRESS);
    if (passing) {
      await backoff(store, item, now(), why.text);
      out.stoppedOn = res.status === 401 ? "signed-out" : "retry";
      break;
    }
    // A final answer from the server: keep it, in its words, for a person.
    await store.outboxPut({ ...item, state: "ATTENTION", error: why.text });
    out.attention++;
  }
  if (out.sent || out.attention || out.stoppedOn) changed();
  return out;
}

async function backoff(store: OfflineStore, item: OutboxItem, now: number, error: string): Promise<void> {
  const attempts = item.attempts + 1;
  const wait = Math.min(BASE_BACKOFF_MS * 2 ** (attempts - 1), MAX_BACKOFF_MS);
  await store.outboxPut({ ...item, attempts, nextAttemptAt: now + wait, error });
}

/** True when the failure is the network itself, not an answer from the server. */
export function isNetworkFailure(e: unknown): boolean {
  return e instanceof TypeError || (typeof navigator !== "undefined" && navigator.onLine === false);
}
