// =============================================================================
// Fee schedules — the pure rules (finance stage 2)
// =============================================================================
// Plan: docs/plans/INVOICE-PAYMENT-EXTENSION.md §5.1, §6.1, §7.1.
//
// Everything here is a pure function of its arguments so the SAME rule runs in
// the preview a bursar reads, the generation that bills families, and the
// tests — three copies of "who pays the boarding fee" would be right in two.
// =============================================================================

export const FEE_SCHEDULE_STATUSES = ["DRAFT", "UNDER_REVIEW", "APPROVED", "PUBLISHED", "ARCHIVED"] as const;
export type FeeScheduleStatusValue = (typeof FEE_SCHEDULE_STATUSES)[number];

export const FEE_SCHEDULE_STATUS_LABELS: Record<FeeScheduleStatusValue, string> = {
  DRAFT: "Draft",
  UNDER_REVIEW: "Awaiting approval",
  APPROVED: "Approved — not yet published",
  PUBLISHED: "Published",
  ARCHIVED: "Archived (replaced by a later version)",
};

/**
 * The schedule state machine (§6.1). One table, used by every writer.
 *
 *   DRAFT ─submit─▶ UNDER_REVIEW ─approve─▶ APPROVED ─publish─▶ PUBLISHED ─supersede─▶ ARCHIVED
 *     ▲                 │ reject                │ reopen
 *     └─────────────────┴───────────────────────┘
 *
 * UNDER_REVIEW → DRAFT is a REJECTION or a returned-for-revision request being
 * picked up for editing; APPROVED → DRAFT is "reopen", which discards the
 * approval (a changed schedule needs a fresh one). PUBLISHED is never edited —
 * it is superseded by a new version, which archives it.
 */
export const FEE_SCHEDULE_TRANSITIONS: Record<FeeScheduleStatusValue, readonly FeeScheduleStatusValue[]> = {
  DRAFT: ["UNDER_REVIEW"],
  UNDER_REVIEW: ["APPROVED", "DRAFT"],
  APPROVED: ["PUBLISHED", "DRAFT"],
  PUBLISHED: ["ARCHIVED"],
  ARCHIVED: [],
};

export function canTransitionFeeSchedule(from: FeeScheduleStatusValue, to: FeeScheduleStatusValue): boolean {
  return FEE_SCHEDULE_TRANSITIONS[from].includes(to);
}

export const FEE_ELIGIBILITY_KINDS = ["CLASS", "LEVEL", "STREAM", "BOARDING", "ROUTE", "NEW_STUDENT", "STUDENT"] as const;
export type FeeEligibilityKindValue = (typeof FEE_ELIGIBILITY_KINDS)[number];

export const FEE_ELIGIBILITY_LABELS: Record<FeeEligibilityKindValue, string> = {
  CLASS: "Pupils in a class",
  LEVEL: "Pupils at a level",
  STREAM: "Pupils in a stream",
  BOARDING: "Boarders (an active hostel place)",
  ROUTE: "Pupils on school transport",
  NEW_STUDENT: "New pupils (first enrolled this session)",
  STUDENT: "One named pupil",
};

/** Kinds whose `value` is required. ROUTE's is optional (any route). */
const VALUE_REQUIRED: ReadonlySet<FeeEligibilityKindValue> = new Set(["CLASS", "LEVEL", "STREAM", "STUDENT"]);
/** Kinds that take no value at all. */
const VALUE_FORBIDDEN: ReadonlySet<FeeEligibilityKindValue> = new Set(["BOARDING", "NEW_STUDENT"]);

/** Why a rule as written cannot be evaluated, or null. Shape only — whether a
 *  named class or pupil EXISTS is the service's question. */
export function eligibilityRuleShapeProblem(kind: FeeEligibilityKindValue, value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  if (VALUE_REQUIRED.has(kind) && !v) return `${FEE_ELIGIBILITY_LABELS[kind]}: say which`;
  if (VALUE_FORBIDDEN.has(kind) && v) return `${FEE_ELIGIBILITY_LABELS[kind]} takes no value`;
  if (kind === "LEVEL" && !/^\d{1,2}$/.test(v)) return "A level is a whole number (e.g. 7)";
  return null;
}

/** What the generator knows about one pupil — read from live records. */
export interface PupilFeeFacts {
  studentId: string;
  /** Classes with an ACTIVE enrolment. */
  classIds: readonly string[];
  levels: readonly number[];
  streams: readonly string[];
  /** Holds an ACTIVE hostel allocation. */
  boarding: boolean;
  /** Routes with an ACTIVE transport assignment. */
  routeIds: readonly string[];
  /** When their EARLIEST enrolment at this school began (null = never enrolled). */
  firstEnrolledAt: Date | null;
}

export interface FeeRuleLike {
  kind: FeeEligibilityKindValue;
  value: string | null;
}

export interface FeeEligibilityContext {
  /** The schedule's session start. NEW_STUDENT matches nobody without one —
   *  and the schedule's problems() says so rather than billing everyone. */
  sessionStart: Date | null;
}

const norm = (s: string) => s.trim().toLowerCase();

export function ruleMatches(rule: FeeRuleLike, f: PupilFeeFacts, ctx: FeeEligibilityContext): boolean {
  const v = (rule.value ?? "").trim();
  switch (rule.kind) {
    case "CLASS":
      return f.classIds.includes(v);
    case "LEVEL":
      return f.levels.includes(Number(v));
    case "STREAM":
      return f.streams.some((s) => norm(s) === norm(v));
    case "BOARDING":
      return f.boarding;
    case "ROUTE":
      return v ? f.routeIds.includes(v) : f.routeIds.length > 0;
    case "NEW_STUDENT":
      return ctx.sessionStart !== null && f.firstEnrolledAt !== null && f.firstEnrolledAt >= ctx.sessionStart;
    case "STUDENT":
      return f.studentId === v;
  }
}

/** Several rules at one level are OR'd; NO rules means "no narrowing". */
export function anyRuleMatches(rules: readonly FeeRuleLike[], f: PupilFeeFacts, ctx: FeeEligibilityContext): boolean {
  return rules.length === 0 || rules.some((r) => ruleMatches(r, f, ctx));
}

export interface FeeItemLike {
  id: string;
  mandatory: boolean;
  amountMinor: number;
  rules: readonly FeeRuleLike[];
}

/**
 * Which of a schedule's items one pupil is charged — the ONE definition.
 *
 *   1. The schedule-level rules decide whether the pupil is in scope at all
 *      (none = every pupil on roll).
 *   2. A MANDATORY item applies to everyone in scope unless its own rules
 *      narrow it; an OPTIONAL item applies ONLY to pupils its own rules name
 *      (an optional item with no rules charges nobody — and cannot be
 *      submitted, see `feeScheduleProblems`).
 *
 * Returns null when the pupil is out of scope, else the items (possibly empty —
 * in scope but nothing applies, which the generator reports rather than
 * billing zero).
 */
export function chargesForPupil<I extends FeeItemLike>(
  schedule: { rules: readonly FeeRuleLike[]; items: readonly I[] },
  f: PupilFeeFacts,
  ctx: FeeEligibilityContext,
): I[] | null {
  if (!anyRuleMatches(schedule.rules, f, ctx)) return null;
  return schedule.items.filter((it) =>
    it.mandatory ? anyRuleMatches(it.rules, f, ctx) : it.rules.length > 0 && it.rules.some((r) => ruleMatches(r, f, ctx)),
  );
}

/** Σ amount — integer minor units, never a float. */
export function sumMinor(items: readonly { amountMinor: number }[]): number {
  return items.reduce((n, i) => n + i.amountMinor, 0);
}

/**
 * Why a schedule cannot be submitted (empty = it can). Every problem a bursar
 * can fix, in their words, ALL at once — a form that reveals its refusals one
 * save at a time is a form people give up on.
 */
export function feeScheduleProblems(s: {
  items: readonly (FeeItemLike & { name: string })[];
  rules: readonly FeeRuleLike[];
  sessionStart: Date | null;
}): string[] {
  const out: string[] = [];
  if (s.items.length === 0) out.push("Add at least one item — a schedule with no charges bills nobody.");
  for (const it of s.items) {
    if (!Number.isInteger(it.amountMinor) || it.amountMinor <= 0) out.push(`"${it.name}" needs an amount above zero.`);
    if (!it.mandatory && it.rules.length === 0)
      out.push(`"${it.name}" is optional, so say who takes it — an optional item is charged only to the pupils its rules name.`);
  }
  const all = [...s.rules, ...s.items.flatMap((i) => i.rules)];
  if (all.some((r) => r.kind === "NEW_STUDENT") && !s.sessionStart)
    out.push("A \"new pupils\" rule needs the session's start date — set it under Academic calendar.");
  for (const r of all) {
    const p = eligibilityRuleShapeProblem(r.kind, r.value);
    if (p) out.push(p);
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------
// Document numbering (decision D5)
// ---------------------------------------------------------------------------

export const DOCUMENT_SEQUENCE_KINDS = ["INVOICE", "CREDIT_NOTE", "RECEIPT", "REFUND", "RECON_CASE", "FEE_QUERY"] as const;
export type DocumentSequenceKind = (typeof DOCUMENT_SEQUENCE_KINDS)[number];

export const DEFAULT_DOCUMENT_PREFIX: Record<DocumentSequenceKind, string> = { INVOICE: "INV", CREDIT_NOTE: "CN", RECEIPT: "RCT", REFUND: "RFD", RECON_CASE: "RC", FEE_QUERY: "FQ" };

/** A prefix is 1–8 upper-case letters/digits starting with a letter — it is
 *  printed on every bill and typed back by parents, so no punctuation. */
export const DOCUMENT_PREFIX_PATTERN = /^[A-Z][A-Z0-9]{0,7}$/;

/** `INV-2026-000123`. Six digits holds a million bills a year per school; a
 *  larger number still prints, just wider. */
export function formatDocumentNumber(prefix: string, year: number, n: number): string {
  return `${prefix}-${year}-${String(n).padStart(6, "0")}`;
}
