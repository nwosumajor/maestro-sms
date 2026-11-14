// =============================================================================
// A paper handed in when the time runs out
// =============================================================================
// A timed assessment's deadline used to be a refusal and nothing more: a pupil
// who had not pressed Submit had handed in NOTHING, though every word was
// autosaved. The server now hands in what was saved — at every door that opens
// a paper, by one function — and a handed-in paper can no longer be written to.
//
// The double below HONOURS ITS WHERE (status, startedAt, id, assessmentId) and
// applies `updateMany` to the rows it holds: a stub whose findMany ignores the
// filter would close papers that were never started and still pass.
// =============================================================================

import { ConflictException } from "@nestjs/common";
import { SUBMIT_GRACE_MS } from "../../src/common/exam-grace";
import { TIME_UP_MESSAGE, closeOverdueSubmissions, examDeadline, isTimeUp, isTimedExam } from "../../src/integrity/exam-timing";
import { IntegrityService } from "../../src/integrity/integrity.service";
import type { TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

type Sub = { id: string; schoolId: string; assessmentId: string; studentId: string; status: string; startedAt: Date | null; content: string | null; submittedAt: Date | null; closedAtDeadline: boolean; fileKey: string | null; fileName: string | null; fileUploaded: boolean };
type Asm = { id: string; timed: boolean; durationMinutes: number | null; opensAt: Date | null; closesAt: Date | null; fileUploadEnabled: boolean };

const MIN = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
const sub = (over: Partial<Sub> = {}): Sub => ({
  id: "s1", schoolId: "A", assessmentId: "a1", studentId: "pupil", status: "IN_PROGRESS", startedAt: null,
  content: null, submittedAt: null, closedAtDeadline: false, fileKey: null, fileName: null, fileUploaded: false, ...over,
});
const TIMED: Asm = { id: "a1", timed: true, durationMinutes: 30, opensAt: null, closesAt: null, fileUploadEnabled: true };

type Acc = { studentId: string; assessmentId: string | null; extraTimePercent: number; monitoringExempt: boolean; revokedAt: Date | null };

function world(subs: Sub[], assessments: Asm[] = [TIMED], accommodations: Acc[] = []) {
  const matches = (row: Record<string, unknown>, where: Record<string, unknown> = {}) =>
    Object.entries(where).every(([k, v]) => {
      const cell = row[k];
      if (v && typeof v === "object" && !(v instanceof Date)) {
        const cond = v as { in?: unknown[]; not?: unknown };
        if ("in" in cond) return cond.in!.includes(cell);
        if ("not" in cond) return cell !== cond.not;
      }
      return cell === v;
    });
  const audits: Array<{ action: string; actorId: string; entityId: string }> = [];
  const tx = {
    submission: {
      findFirst: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve(subs.find((s) => matches(s, where)) ?? null)),
      findMany: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve(subs.filter((s) => matches(s, where)))),
      updateMany: jest.fn(({ where, data }: { where: Record<string, unknown>; data: Partial<Sub> }) => {
        const hit = subs.filter((s) => matches(s, where));
        hit.forEach((s) => Object.assign(s, data));
        return Promise.resolve({ count: hit.length });
      }),
      update: jest.fn(({ where, data }: { where: { id: string }; data: Partial<Sub> }) => {
        const s = subs.find((x) => x.id === where.id)!;
        Object.assign(s, data);
        return Promise.resolve(s);
      }),
      create: jest.fn(),
    },
    assessment: {
      findFirst: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve(assessments.find((a) => matches(a, where)) ?? null)),
      findMany: jest.fn(({ where }: { where: Record<string, unknown> }) => Promise.resolve(assessments.filter((a) => matches(a, where)))),
    },
    submissionDraft: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
    studentIntegrityExemption: {
      // HONOURS the query: the pupil, not revoked, and this paper or every paper.
      findMany: jest.fn(({ where }: { where: { studentId: { in: string[] }; revokedAt: null; OR: [{ assessmentId: { in: string[] } }, { assessmentId: null }] } }) =>
        Promise.resolve(
          accommodations.filter(
            (r) => where.studentId.in.includes(r.studentId) && r.revokedAt === where.revokedAt && (r.assessmentId === null || where.OR[0].assessmentId.in.includes(r.assessmentId)),
          ),
        ),
      ),
    },
  } as unknown as TenantTx;
  const audit = { record: jest.fn((e: { action: string; actorId: string; entityId: string }) => { audits.push(e); return Promise.resolve(); }) };
  const db = { runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx), runAsTenantReadOnly: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx) };
  const queue = { add: jest.fn().mockResolvedValue(undefined) };
  const storage = { presignUpload: jest.fn().mockResolvedValue({ url: "u", expiresInSeconds: 60 }) };
  const consent = { hasIntegrityConsent: jest.fn().mockResolvedValue(true) };
  const service = new IntegrityService(db as never, audit as never, consent as never, queue as never, storage as never, undefined);
  return { tx, audit, audits, service, queue, storage };
}

const CTX: TenantContext = { schoolId: "A", userId: "pupil" };

describe("the rule", () => {
  it("a deadline is start + duration, capped by the window's close", () => {
    const start = new Date("2027-01-10T09:00:00Z");
    expect(examDeadline(start, 30, null).toISOString()).toBe("2027-01-10T09:30:00.000Z");
    expect(examDeadline(start, 30, new Date("2027-01-10T09:10:00Z")).toISOString()).toBe("2027-01-10T09:10:00.000Z");
  });

  it("time is up only AFTER the grace, the same grace the CBT hall gives", () => {
    const a = { timed: true, durationMinutes: 30, closesAt: null };
    const start = new Date("2027-01-10T09:00:00Z");
    const deadline = start.getTime() + 30 * MIN;
    expect(isTimeUp(start, a, new Date(deadline + SUBMIT_GRACE_MS))).toBe(false);
    expect(isTimeUp(start, a, new Date(deadline + SUBMIT_GRACE_MS + 1))).toBe(true);
  });

  it("an exam flagged timed with nothing that ends it is not a timed exam", () => {
    expect(isTimedExam({ timed: true, durationMinutes: null, closesAt: null })).toBe(false);
    expect(isTimedExam({ timed: false, durationMinutes: 30, closesAt: null })).toBe(false);
  });
});

describe("closeOverdueSubmissions", () => {
  it("hands in a started paper whose time is up — at the DEADLINE, marked, audited to the system", async () => {
    const started = ago(40 * MIN);
    const subs = [sub({ startedAt: started, content: "half an essay" })];
    const { tx, audit, audits } = world(subs);
    expect(await closeOverdueSubmissions(tx, audit as never, "A", { id: "s1" })).toEqual(["s1"]);
    expect(subs[0]).toMatchObject({ status: "SUBMITTED", closedAtDeadline: true, content: "half an essay" });
    expect(subs[0].submittedAt!.getTime()).toBe(started.getTime() + 30 * MIN);
    expect(audits).toEqual([expect.objectContaining({ action: "integrity.submission.timeup", entityId: "s1", actorId: "00000000-0000-0000-0000-000000000000" })]);
  });

  it("leaves alone: a paper still in time, one inside the grace, one never started, one already handed in", async () => {
    const subs = [
      sub({ id: "in-time", startedAt: ago(10 * MIN) }),
      sub({ id: "in-grace", startedAt: ago(30 * MIN + 5_000) }),
      sub({ id: "never-started" }),
      sub({ id: "done", startedAt: ago(90 * MIN), status: "SUBMITTED", submittedAt: ago(70 * MIN) }),
    ];
    const { tx, audit } = world(subs);
    expect(await closeOverdueSubmissions(tx, audit as never, "A", { assessmentId: "a1" })).toEqual([]);
    expect(subs.map((s) => s.closedAtDeadline)).toEqual([false, false, false, false]);
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("closes a BLANK started paper too — sat and wrote nothing is still handed in", async () => {
    const subs = [sub({ startedAt: ago(40 * MIN), content: null })];
    const { tx, audit } = world(subs);
    await closeOverdueSubmissions(tx, audit as never, "A", { id: "s1" });
    expect(subs[0]).toMatchObject({ status: "SUBMITTED", closedAtDeadline: true, content: null });
  });

  it("closes a whole class from the teacher's door, each at its OWN deadline", async () => {
    const subs = [sub({ id: "x", startedAt: ago(50 * MIN) }), sub({ id: "y", startedAt: ago(40 * MIN) }), sub({ id: "z", startedAt: ago(5 * MIN) })];
    const { tx, audit } = world(subs);
    expect(await closeOverdueSubmissions(tx, audit as never, "A", { assessmentId: "a1" })).toEqual(["x", "y"]);
    expect(subs[0].submittedAt!.getTime()).not.toBe(subs[1].submittedAt!.getTime());
  });

  it("writes nothing when another request closed it first", async () => {
    const subs = [sub({ startedAt: ago(40 * MIN) })];
    const { tx, audit } = world(subs);
    (tx.submission.updateMany as jest.Mock).mockResolvedValueOnce({ count: 0 });
    expect(await closeOverdueSubmissions(tx, audit as never, "A", { id: "s1" })).toEqual([]);
    expect(audit.record).not.toHaveBeenCalled();
  });
});

describe("the pupil's doors, once time is up", () => {
  const overdue = () => [sub({ startedAt: ago(40 * MIN), content: "what was saved" })];

  it("a LATE submit hands in what was SAVED, not what the request carries, and says so", async () => {
    const subs = overdue();
    const { service } = world(subs);
    await expect(service.submit(CTX, "s1", "what was saved, plus ten more minutes")).rejects.toThrow(TIME_UP_MESSAGE);
    expect(subs[0]).toMatchObject({ status: "SUBMITTED", closedAtDeadline: true, content: "what was saved" });
  });

  it("a late autosave is refused and the paper is closed, unchanged", async () => {
    const subs = overdue();
    const { service, tx } = world(subs);
    await expect(service.autosave(CTX, "s1", "more")).rejects.toBeInstanceOf(ConflictException);
    expect(subs[0]).toMatchObject({ status: "SUBMITTED", content: "what was saved" });
    expect(tx.submissionDraft.create).not.toHaveBeenCalled();
  });

  it("a late file is not accepted either", async () => {
    const subs = overdue();
    const { service, storage } = world(subs);
    await expect(service.presignSubmissionFile(CTX, "s1", { fileName: "a.pdf", contentType: "application/pdf", sizeBytes: 10 })).rejects.toThrow(TIME_UP_MESSAGE);
    expect(storage.presignUpload).not.toHaveBeenCalled();
  });

  it("opening the page closes it, and reports that the server handed it in", async () => {
    const subs = overdue();
    const { service } = world(subs);
    const view = await service.getTakeContext(CTX, "a1");
    expect(view).toMatchObject({ submitted: true, closedAtDeadline: true });
    expect(view.serverNow).toBeInstanceOf(Date);
  });

  it("a submit INSIDE the grace is the pupil's own, with the text they sent", async () => {
    const subs = [sub({ startedAt: ago(30 * MIN + 5_000), content: "saved" })];
    const { service } = world(subs);
    await service.submit(CTX, "s1", "saved, and the last line");
    expect(subs[0]).toMatchObject({ status: "SUBMITTED", closedAtDeadline: false, content: "saved, and the last line" });
  });
});

describe("a handed-in paper is final", () => {
  const done = () => [sub({ startedAt: ago(20 * MIN), status: "SUBMITTED", content: "my answer", submittedAt: ago(5 * MIN) })];

  it("autosave cannot rewrite it — this used to overwrite a submitted answer", async () => {
    const subs = done();
    const { service } = world(subs);
    await expect(service.autosave(CTX, "s1", "a better answer")).rejects.toThrow(/already been handed in/);
    expect(subs[0].content).toBe("my answer");
  });

  it("nor can a second submit", async () => {
    const subs = done();
    const { service } = world(subs);
    await expect(service.submit(CTX, "s1", "a better answer")).rejects.toThrow(/already been handed in/);
    expect(subs[0].content).toBe("my answer");
  });
});

describe("before the clock starts", () => {
  it("nothing can be saved into a timed paper that has not been started", async () => {
    const subs = [sub({ startedAt: null })];
    const { service, tx } = world(subs);
    await expect(service.autosave(CTX, "s1", "written ahead of the clock")).rejects.toThrow(/Start the exam/);
    expect(tx.submissionDraft.create).not.toHaveBeenCalled();
  });

  it("an untimed assessment saves and submits as it always did", async () => {
    const subs = [sub({ startedAt: null })];
    const { service } = world(subs, [{ ...TIMED, timed: false, durationMinutes: null }]);
    await service.autosave(CTX, "s1", "draft");
    await service.submit(CTX, "s1", "final");
    expect(subs[0]).toMatchObject({ status: "SUBMITTED", closedAtDeadline: false, content: "final" });
  });
});

// EXTRA TIME. A pupil with an accommodation is not overdue when the rest of the
// class is — and closing them early is the one failure they cannot undo.
describe("a pupil with extra time", () => {
  const acc = (over: Partial<Acc> = {}): Acc => ({ studentId: "pupil", assessmentId: null, extraTimePercent: 25, monitoringExempt: false, revokedAt: null, ...over });

  it("the deadline moves by a share of the paper's length — and so does the window's close", () => {
    const start = new Date("2027-01-10T09:00:00Z");
    expect(examDeadline(start, 40, null, 25).toISOString()).toBe("2027-01-10T09:50:00.000Z");
    // Started at the open, window closes after 40 minutes: extra time added to
    // the duration alone would be cut off by the close and be worth nothing.
    expect(examDeadline(start, 40, new Date("2027-01-10T09:40:00Z"), 25).toISOString()).toBe("2027-01-10T09:50:00.000Z");
    // No duration, only a close: the paper is as long as this pupil's time to it.
    expect(examDeadline(start, null, new Date("2027-01-10T10:00:00Z"), 50).toISOString()).toBe("2027-01-10T10:30:00.000Z");
    expect(examDeadline(start, 40, null, 0).toISOString()).toBe("2027-01-10T09:40:00.000Z");
  });

  it("is NOT closed when a classmate who started at the same moment is", async () => {
    const started = ago(35 * MIN); // 30-minute paper: 5 minutes over for most, inside 37.5 for this pupil
    const subs = [sub({ id: "classmate", studentId: "other", startedAt: started }), sub({ id: "mine", startedAt: started })];
    const { tx, audit } = world(subs, [TIMED], [acc()]);
    expect(await closeOverdueSubmissions(tx, audit as never, "A", { assessmentId: "a1" })).toEqual(["classmate"]);
    expect(subs[1].status).toBe("IN_PROGRESS");
  });

  it("can still save and submit in their extra time, as their own work", async () => {
    const subs = [sub({ startedAt: ago(35 * MIN), content: "so far" })];
    const { service } = world(subs, [TIMED], [acc()]);
    await service.autosave(CTX, "s1", "so far, and more");
    await service.submit(CTX, "s1", "so far, and more, finished");
    expect(subs[0]).toMatchObject({ status: "SUBMITTED", closedAtDeadline: false, content: "so far, and more, finished" });
  });

  it("is closed once THEIR time is up, at THEIR deadline, and the audit says what they had", async () => {
    const started = ago(45 * MIN);
    const subs = [sub({ startedAt: started })];
    const { tx, audit } = world(subs, [TIMED], [acc()]);
    await closeOverdueSubmissions(tx, audit as never, "A", { id: "s1" });
    expect(subs[0].submittedAt!.getTime()).toBe(started.getTime() + 37.5 * MIN);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ extraTimePercent: 25 }) }), expect.anything());
  });

  it("takes the most generous that applies; ignores a withdrawn one and another paper's", async () => {
    const started = ago(40 * MIN);
    const rows = [acc({ extraTimePercent: 10 }), acc({ assessmentId: "a1", extraTimePercent: 50 }), acc({ assessmentId: "another", extraTimePercent: 100 })];
    const open = world([sub({ startedAt: started })], [TIMED], rows);
    expect(await closeOverdueSubmissions(open.tx, open.audit as never, "A", { id: "s1" })).toEqual([]); // 45 minutes
    const withdrawn = world([sub({ startedAt: started })], [TIMED], [acc({ extraTimePercent: 100, revokedAt: new Date() })]);
    expect(await closeOverdueSubmissions(withdrawn.tx, withdrawn.audit as never, "A", { id: "s1" })).toEqual(["s1"]);
  });

  it("sees THEIR length and deadline on the page, and extra time does not switch monitoring off", async () => {
    const started = ago(5 * MIN);
    const { service } = world([sub({ startedAt: started })], [TIMED], [acc()]);
    const view = await service.getTakeContext(CTX, "a1");
    expect(view.durationMinutes).toBe(38); // 30 + 25%, to the minute
    expect(view.deadline!.getTime()).toBe(started.getTime() + 37.5 * MIN);
    expect(view.exempt).toBe(false);
  });

  it("while a monitoring accommodation still exempts, and gives no time", async () => {
    const started = ago(5 * MIN);
    const { service } = world([sub({ startedAt: started })], [TIMED], [acc({ extraTimePercent: 0, monitoringExempt: true })]);
    const view = await service.getTakeContext(CTX, "a1");
    expect(view.exempt).toBe(true);
    expect(view.deadline!.getTime()).toBe(started.getTime() + 30 * MIN);
  });
});
