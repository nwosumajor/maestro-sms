// =============================================================================
// Who pays which fee — the pure rules behind a fee schedule (finance stage 2)
// =============================================================================
// `chargesForPupil` is the ONE definition used by the preview a bursar reads,
// the summary an approver signs and the generation that bills families. These
// pin it, the state machine and the document number format.
// =============================================================================

import {
  FEE_SCHEDULE_STATUSES,
  FEE_SCHEDULE_TRANSITIONS,
  canTransitionFeeSchedule,
  chargesForPupil,
  eligibilityRuleShapeProblem,
  feeScheduleProblems,
  formatDocumentNumber,
  DOCUMENT_PREFIX_PATTERN,
  type FeeRuleLike,
  type PupilFeeFacts,
} from "@sms/types";

const pupil = (over: Partial<PupilFeeFacts> = {}): PupilFeeFacts => ({
  studentId: "p1",
  classIds: ["c1"],
  levels: [7],
  streams: ["Science"],
  boarding: false,
  routeIds: [],
  firstEnrolledAt: new Date("2025-09-03"),
  ...over,
});
const ctx = { sessionStart: new Date("2026-09-01") };
const item = (id: string, amountMinor: number, mandatory = true, rules: FeeRuleLike[] = []) => ({ id, name: id, amountMinor, mandatory, rules });

describe("chargesForPupil", () => {
  const tuition = item("tuition", 5_000_000);
  const boarding = item("boarding", 3_000_000, true, [{ kind: "BOARDING", value: null }]);
  const bus = item("bus", 1_000_000, false, [{ kind: "ROUTE", value: null }]);
  const lab = item("lab", 200_000, true, [{ kind: "STREAM", value: "science" }]);
  const schedule = { rules: [] as FeeRuleLike[], items: [tuition, boarding, bus, lab] };

  it("a mandatory item with no rules applies to everyone in scope", () => {
    expect(chargesForPupil(schedule, pupil({ streams: [] }), ctx)!.map((i) => i.id)).toEqual(["tuition"]);
  });

  it("a mandatory item's own rules narrow it; streams compare without case", () => {
    expect(chargesForPupil(schedule, pupil(), ctx)!.map((i) => i.id)).toEqual(["tuition", "lab"]);
    expect(chargesForPupil(schedule, pupil({ boarding: true }), ctx)!.map((i) => i.id)).toContain("boarding");
  });

  it("an OPTIONAL item charges only the pupils its rules name — never everyone", () => {
    expect(chargesForPupil(schedule, pupil(), ctx)!.map((i) => i.id)).not.toContain("bus");
    expect(chargesForPupil(schedule, pupil({ routeIds: ["r1"] }), ctx)!.map((i) => i.id)).toContain("bus");
    const ruleless = { rules: [], items: [item("optional", 1, false)] };
    expect(chargesForPupil(ruleless, pupil(), ctx)).toEqual([]);
  });

  it("schedule-level rules decide scope: out of scope is null, not an empty bill", () => {
    const jss1 = { rules: [{ kind: "LEVEL" as const, value: "7" }], items: [tuition] };
    expect(chargesForPupil(jss1, pupil({ levels: [8] }), ctx)).toBeNull();
    expect(chargesForPupil(jss1, pupil(), ctx)).toHaveLength(1);
    // Several rules at one level are OR'd.
    const either = { rules: [{ kind: "LEVEL" as const, value: "8" }, { kind: "CLASS" as const, value: "c1" }], items: [tuition] };
    expect(chargesForPupil(either, pupil(), ctx)).toHaveLength(1);
  });

  it("NEW_STUDENT needs the session's start date — without one it matches NOBODY", () => {
    const fresh = { rules: [], items: [item("form", 50_000, true, [{ kind: "NEW_STUDENT", value: null }])] };
    const newcomer = pupil({ firstEnrolledAt: new Date("2026-09-05") });
    expect(chargesForPupil(fresh, newcomer, ctx)).toHaveLength(1);
    expect(chargesForPupil(fresh, pupil(), ctx)).toHaveLength(0);
    expect(chargesForPupil(fresh, newcomer, { sessionStart: null })).toHaveLength(0);
  });

  it("a route rule with a value names that route only", () => {
    const r1 = { rules: [], items: [item("bus", 1, false, [{ kind: "ROUTE", value: "r1" }])] };
    expect(chargesForPupil(r1, pupil({ routeIds: ["r2"] }), ctx)).toHaveLength(0);
    expect(chargesForPupil(r1, pupil({ routeIds: ["r1"] }), ctx)).toHaveLength(1);
  });
});

describe("feeScheduleProblems", () => {
  it("names every problem at once, in the bursar's words", () => {
    const p = feeScheduleProblems({
      items: [item("Bus", 0, false)],
      rules: [{ kind: "NEW_STUDENT", value: null }],
      sessionStart: null,
    });
    expect(p.join(" ")).toMatch(/amount above zero/);
    expect(p.join(" ")).toMatch(/optional, so say who takes it/);
    expect(p.join(" ")).toMatch(/session's start date/);
  });
  it("an empty schedule cannot be submitted; a sound one has no problems", () => {
    expect(feeScheduleProblems({ items: [], rules: [], sessionStart: null })).toHaveLength(1);
    expect(feeScheduleProblems({ items: [item("Tuition", 5)], rules: [], sessionStart: null })).toEqual([]);
  });
  it("rule shapes", () => {
    expect(eligibilityRuleShapeProblem("CLASS", "")).toMatch(/say which/);
    expect(eligibilityRuleShapeProblem("BOARDING", "x")).toMatch(/takes no value/);
    expect(eligibilityRuleShapeProblem("LEVEL", "seven")).toMatch(/whole number/);
    expect(eligibilityRuleShapeProblem("ROUTE", null)).toBeNull();
  });
});

describe("the schedule state machine", () => {
  it("a published schedule is never edited — only archived by a new version", () => {
    expect(FEE_SCHEDULE_TRANSITIONS.PUBLISHED).toEqual(["ARCHIVED"]);
    expect(FEE_SCHEDULE_TRANSITIONS.ARCHIVED).toEqual([]);
    expect(canTransitionFeeSchedule("PUBLISHED", "DRAFT")).toBe(false);
    expect(canTransitionFeeSchedule("DRAFT", "APPROVED")).toBe(false); // never without review
    expect(canTransitionFeeSchedule("DRAFT", "PUBLISHED")).toBe(false);
  });
  it("every status has an entry", () => {
    for (const s of FEE_SCHEDULE_STATUSES) expect(FEE_SCHEDULE_TRANSITIONS[s]).toBeDefined();
  });
});

describe("document numbers (D5)", () => {
  it("INV-2026-000123, wider past a million", () => {
    expect(formatDocumentNumber("INV", 2026, 123)).toBe("INV-2026-000123");
    expect(formatDocumentNumber("SAC", 2027, 1_234_567)).toBe("SAC-2027-1234567");
  });
  it("a prefix is capitals and digits, starting with a letter", () => {
    expect(DOCUMENT_PREFIX_PATTERN.test("INV")).toBe(true);
    expect(DOCUMENT_PREFIX_PATTERN.test("1NV")).toBe(false);
    expect(DOCUMENT_PREFIX_PATTERN.test("IN-V")).toBe(false);
    expect(DOCUMENT_PREFIX_PATTERN.test("ABCDEFGHI")).toBe(false);
  });
});
