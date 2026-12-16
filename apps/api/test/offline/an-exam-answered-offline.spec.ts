// A CBT paper answered while the connection was down reaches the school later.
// What counts is still decided by the SERVER's clock; every answer that is not
// taken is COUNTED; lateness is RECORDED for a teacher, never penalised.
import { ConflictException } from "@nestjs/common";
import { CbtService, OFFLINE_EXAM_SYNC_WINDOW_MS } from "../../src/cbt/cbt.service";

const MIN = 60_000;
function build(o: { status?: string; minutesSinceDeadline?: number; held?: Record<string, number>; marked?: string[] } = {}) {
  const now = Date.now();
  const deadline = now - (o.minutesSinceDeadline ?? 30) * MIN;
  const startedAt = new Date(deadline - 60 * MIN);
  const sitting = {
    id: "sit-1", examId: "ex-1", studentId: "pupil", status: o.status ?? "EXPIRED", startedAt,
    questionIds: ["q1", "q2", "q3", "q4"], answers: {} as Record<string, number>,
    answerTimes: Object.fromEntries(Object.entries(o.held ?? {}).map(([k, m]) => [k, new Date(deadline - m * MIN).toISOString()])),
    lateSyncAnswers: null as number | null, score: 0, total: 4,
  };
  const updates: Array<Record<string, unknown>> = [];
  const upserts: unknown[] = [];
  const tx = {
    cbtSitting: {
      findFirst: async () => sitting,
      update: async ({ data }: { data: Record<string, unknown> }) => (updates.push(data), Object.assign(sitting, data)),
      updateMany: async () => ({ count: 1 }),
    },
    cbtExam: { findFirst: async () => ({ id: "ex-1", status: "PUBLISHED", durationMinutes: 60, endAt: new Date(now + 24 * 60 * MIN), title: "T", answerRelease: "HELD" }) },
    cbtQuestion: {
      findMany: async () => [
        { id: "q1", type: "OBJECTIVE", answerIndex: 2, maxMarks: 1 },
        { id: "q2", type: "OBJECTIVE", answerIndex: 1, maxMarks: 1 },
        { id: "q3", type: "THEORY", answerIndex: null, maxMarks: 5 },
        { id: "q4", type: "OBJECTIVE", answerIndex: 0, maxMarks: 1 },
      ],
    },
    cbtTheoryAnswer: {
      findMany: async () => (o.marked ?? []).map((questionId) => ({ questionId })),
      upsert: async (a: unknown) => (upserts.push(a), a),
    },
  };
  const log = jest.fn(async () => undefined);
  const svc = Object.assign(Object.create(CbtService.prototype), {
    db: { runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) },
    log,
    sittingView: async () => ({ sittingId: "sit-1" }),
  }) as CbtService;
  const at = (minutesBeforeDeadline: number) => new Date(deadline - minutesBeforeDeadline * MIN).toISOString();
  return { svc, sitting, updates, upserts, log, at };
}
const P = { schoolId: "s1", userId: "pupil" } as never;

describe("a CBT paper answered offline", () => {
  it("takes what was given in time, counts what was not, records the lateness, and re-scores a paper the clock closed", async () => {
    const { svc, sitting, updates, upserts, at } = build({ held: { q4: 5 }, marked: ["q3"] });
    const out = await svc.syncAnswers(P, "sit-1", {
      answers: [
        { questionId: "q1", choiceIndex: 2, at: at(10) },  // in time, correct
        { questionId: "q2", choiceIndex: 1, at: at(-5) },  // AFTER time ended
        { questionId: "q3", text: "essay", at: at(15) },   // theory already marked
        { questionId: "q4", choiceIndex: 0, at: at(20) },  // older than the held answer
      ],
    });
    expect(out).toMatchObject({ applied: 1, givenAfterTime: 1, alreadyMarked: 1, olderThanHeld: 1 });
    expect(out.lateByMinutes).toBeGreaterThanOrEqual(30);
    expect(sitting.answers).toEqual({ q1: 2 });
    expect(upserts).toHaveLength(0);
    expect(updates[0]).toMatchObject({ lateSyncAnswers: 1 });
    expect(updates[0]!.lateSyncAt).toBeInstanceOf(Date);
    // Re-scored by the same rule: q1 is now right.
    expect(updates.at(-1)).toMatchObject({ score: 1, total: 8 });
  });

  it("a paper the pupil SUBMITTED takes nothing more", async () => {
    const { svc, at } = build({ status: "SUBMITTED" });
    await expect(svc.syncAnswers(P, "sit-1", { answers: [{ questionId: "q1", choiceIndex: 2, at: at(10) }] })).rejects.toBeInstanceOf(ConflictException);
  });

  it("past the sync window it is refused, for a teacher to decide", async () => {
    const { svc, at } = build({ minutesSinceDeadline: OFFLINE_EXAM_SYNC_WINDOW_MS / MIN + 5 });
    await expect(svc.syncAnswers(P, "sit-1", { answers: [{ questionId: "q1", choiceIndex: 2, at: at(10) }] })).rejects.toThrow(/teacher/);
  });

  it("answers that arrive ON time are not recorded as late", async () => {
    const { svc, updates, at } = build({ status: "IN_PROGRESS", minutesSinceDeadline: -20 });
    const out = await svc.syncAnswers(P, "sit-1", { answers: [{ questionId: "q1", choiceIndex: 2, at: at(25) }] });
    expect(out.lateByMinutes).toBeNull();
    expect(updates[0]).not.toHaveProperty("lateSyncAt");
  });
});
