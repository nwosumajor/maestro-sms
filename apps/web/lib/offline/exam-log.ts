// =============================================================================
// The exam room's answer log — every answer a candidate gives, kept ON THE
// DEVICE first, with WHEN it was given, until the school confirms it.
// =============================================================================
// A dropped connection must not cost a pupil their paper. So an answer is
// written here before it is sent; the screen shows the log merged over what the
// server last returned; and anything not yet confirmed is sent in one batch
// (POST …/sittings/:id/sync) when the connection allows. The SERVER still
// decides what counts: only answers given before the deadline, the newest per
// question. Kept in the device's DRAFTS store (not wiped on sign-out — losing a
// paper is the failure this exists to prevent), shown only to its owner.
// The answer key never comes here: the server withholds it until the paper closes.
// =============================================================================
import { deviceStore, type OfflineStore } from "./store";

export interface ExamLogEntry {
  questionId: string;
  /** Objective: the chosen option (null clears). */
  choiceIndex?: number | null;
  /** Theory: the text. */
  text?: string;
  /** When it was given, on the server's clock (lib/offline/clock.ts). */
  at: string;
  /** The school has confirmed it holds THIS answer (or a newer one). */
  synced: boolean;
}

export type ExamLog = Record<string, ExamLogEntry>;

const keyOf = (sittingId: string) => `cbt:${sittingId}`;

export async function loadExamLog(sittingId: string, userId: string, store: OfflineStore = deviceStore()): Promise<ExamLog> {
  try {
    const e = await store.draftGet<ExamLog>(keyOf(sittingId));
    return e && e.userId === userId ? e.data : {};
  } catch {
    return {};
  }
}

export async function saveExamLog(sittingId: string, userId: string, log: ExamLog, store: OfflineStore = deviceStore()): Promise<void> {
  try {
    await store.draftPut({ key: keyOf(sittingId), userId, savedAt: Date.now(), data: log });
  } catch {
    /* the screen still holds it; nothing else to do on a device with no storage */
  }
}

/** The paper closed and its answers are confirmed: nothing left to keep. */
export async function clearExamLog(sittingId: string, store: OfflineStore = deviceStore()): Promise<void> {
  try {
    await store.draftDelete(keyOf(sittingId));
  } catch {
    /* ignore */
  }
}

/** One answer given — replaces any earlier one for the same question. */
export function record(log: ExamLog, entry: Omit<ExamLogEntry, "synced">): ExamLog {
  return { ...log, [entry.questionId]: { ...entry, synced: false } };
}

/** What the school has not yet confirmed. */
export function unsynced(log: ExamLog): ExamLogEntry[] {
  return Object.values(log).filter((e) => !e.synced);
}

/**
 * Mark as confirmed the entries that were SENT — but only if they are still the
 * ones sent: an answer changed while the request was in flight stays unsynced,
 * or its newer value would never be sent.
 */
export function markSynced(log: ExamLog, sent: ExamLogEntry[]): ExamLog {
  const next = { ...log };
  for (const s of sent) {
    const cur = next[s.questionId];
    if (cur && cur.at === s.at) next[s.questionId] = { ...cur, synced: true };
  }
  return next;
}

/**
 * The answers to SHOW: what the server returned, with the answers it does not
 * have yet laid over it. Only UNCONFIRMED ones — a confirmed answer is already
 * in the server's copy, or the server holds a newer one (given on another
 * device), and laying the log's copy over that would show the older answer.
 */
export function merged(
  server: { answers: Record<string, number>; theoryAnswers: Record<string, string> },
  log: ExamLog,
): { answers: Record<string, number>; theoryAnswers: Record<string, string> } {
  const answers = { ...server.answers };
  const theoryAnswers = { ...server.theoryAnswers };
  for (const e of unsynced(log)) {
    if (e.text !== undefined) theoryAnswers[e.questionId] = e.text;
    else if (e.choiceIndex === null || e.choiceIndex === undefined) delete answers[e.questionId];
    else answers[e.questionId] = e.choiceIndex;
  }
  return { answers, theoryAnswers };
}
