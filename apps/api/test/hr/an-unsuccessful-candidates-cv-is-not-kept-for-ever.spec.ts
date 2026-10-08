/**
 * CV retention — the rule (`@sms/types/cv-retention`) and the two moments the
 * recruitment service now records so the rule has something to count from.
 *
 * The sweep's SQL is exercised against Postgres in
 * `cv-retention.e2e-spec.ts`; this pins the arithmetic every screen states and
 * the stamps that feed it.
 */
import { CV_RETENTION_MONTHS, addMonthsClamped, cvRetainUntil, turnedDownAt } from "@sms/types";
import { RecruitmentService } from "../../src/hr/recruitment.service";

const d = (s: string) => new Date(`${s}T10:00:00.000Z`);

describe("when an unsuccessful candidate's CV goes", () => {
  it("is six months after they were turned down", () => {
    expect(CV_RETENTION_MONTHS).toBe(6);
    expect(cvRetainUntil({ stage: "REJECTED", decidedAt: d("2027-01-15"), convertedUserId: null, requisitionClosedAt: null })).toEqual(d("2027-07-15"));
  });

  it("adds months as POSTGRES does — a month-end clamps, never rolls into the next month", () => {
    // 31 Aug + 6 months: Postgres says 28 Feb, JS setUTCMonth says 3 Mar. The
    // sweep's SQL is Postgres, so a screen saying "3 Mar" would promise three
    // days the sweep does not keep.
    expect(addMonthsClamped(d("2026-08-31"), 6)).toEqual(d("2027-02-28"));
    expect(addMonthsClamped(d("2027-08-31"), 6)).toEqual(d("2028-02-29")); // leap year
    expect(addMonthsClamped(d("2026-03-31"), 6)).toEqual(d("2026-09-30"));
    expect(addMonthsClamped(d("2026-01-15"), 6)).toEqual(d("2026-07-15"));
  });

  it("counts from the EARLIER of the rejection and the vacancy closing", () => {
    expect(turnedDownAt({ stage: "REJECTED", decidedAt: d("2027-03-01"), convertedUserId: null, requisitionClosedAt: d("2027-02-01") })).toEqual(d("2027-02-01"));
    expect(turnedDownAt({ stage: "REJECTED", decidedAt: d("2027-01-01"), convertedUserId: null, requisitionClosedAt: d("2027-02-01") })).toEqual(d("2027-01-01"));
  });

  it("a candidate left in the pipeline is turned down when the vacancy closes", () => {
    expect(turnedDownAt({ stage: "INTERVIEW", decidedAt: null, convertedUserId: null, requisitionClosedAt: d("2027-02-01") })).toEqual(d("2027-02-01"));
  });

  it("no rule removes a hired candidate's CV, or a live candidate's on an open vacancy", () => {
    expect(cvRetainUntil({ stage: "HIRED", decidedAt: d("2027-01-01"), convertedUserId: null, requisitionClosedAt: d("2027-02-01") })).toBeNull();
    expect(cvRetainUntil({ stage: "OFFER", decidedAt: null, convertedUserId: "u1", requisitionClosedAt: d("2027-02-01") })).toBeNull();
    expect(cvRetainUntil({ stage: "SCREENING", decidedAt: null, convertedUserId: null, requisitionClosedAt: null })).toBeNull();
  });

  it("a stale decidedAt on a candidate moved BACK into the pipeline does not count", () => {
    // Only a REJECTED stage reads decidedAt.
    expect(turnedDownAt({ stage: "INTERVIEW", decidedAt: d("2027-01-01"), convertedUserId: null, requisitionClosedAt: null })).toBeNull();
  });
});

describe("the moments recruitment now records", () => {
  function harness(applicant: Record<string, unknown>, requisition: Record<string, unknown>) {
    const writes: Array<{ model: string; data: Record<string, unknown> }> = [];
    let a = { ...applicant };
    let r = { ...requisition };
    const tx = {
      applicant: {
        findFirst: jest.fn(async () => a),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          writes.push({ model: "applicant", data });
          a = { ...a, ...data };
          return a;
        }),
        count: jest.fn(async () => 1),
      },
      jobRequisition: {
        findFirst: jest.fn(async () => r),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          writes.push({ model: "requisition", data });
          r = { ...r, ...data };
          return r;
        }),
      },
    };
    const svc = new RecruitmentService(
      { runAsTenant: <T,>(_c: unknown, fn: (t: unknown) => Promise<T>) => fn(tx) } as never,
      { record: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { svc, writes };
  }
  const P = { schoolId: "S", userId: "hr", roles: ["hr_manager"], permissions: [] } as never;
  const APPLICANT = { id: "a1", requisitionId: "r1", name: "N", email: "e", phone: null, stage: "INTERVIEW", notes: null, convertedUserId: null, cvName: "cv.pdf", cvKey: "careers/S/x.pdf", decidedAt: null, cvRemovedAt: null, createdAt: d("2027-01-01") };
  const OPEN = { id: "r1", title: "T", department: null, description: null, status: "OPEN", openings: 1, closedAt: null, createdAt: d("2027-01-01") };

  it("a rejection is stamped, and the DTO states the removal date", async () => {
    const { svc, writes } = harness(APPLICANT, OPEN);
    const dto = await svc.moveStage(P, "a1", "REJECTED");
    expect(writes[0].data.decidedAt).toBeInstanceOf(Date);
    expect(dto.cvRetainUntil).toEqual(addMonthsClamped(writes[0].data.decidedAt as Date, 6));
  });

  it("moving a candidate back into the pipeline clears the stamp — reconsidered is not turned down", async () => {
    const { svc, writes } = harness({ ...APPLICANT, stage: "REJECTED", decidedAt: d("2027-01-05") }, OPEN);
    const dto = await svc.moveStage(P, "a1", "INTERVIEW");
    expect(writes[0].data.decidedAt).toBeNull();
    expect(dto.cvRetainUntil).toBeNull();
  });

  it("a vacancy's close is stamped once (CLOSED then FILLED keeps the first) and cleared on reopening", async () => {
    const first = d("2027-02-01");
    const { svc, writes } = harness(APPLICANT, { ...OPEN, status: "CLOSED", closedAt: first });
    await svc.setRequisitionStatus(P, "r1", "FILLED");
    expect(writes[0].data.closedAt).toEqual(first);
    await svc.setRequisitionStatus(P, "r1", "OPEN");
    expect(writes[1].data.closedAt).toBeNull();
  });
});
