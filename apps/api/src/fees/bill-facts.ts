// =============================================================================
// WHAT A BILL IS, IN WORDS A FAMILY AND A BURSAR CAN BOTH MATCH — one place.
// =============================================================================
// A guardian with three children received "Invoice INV-2026-000123 has an
// outstanding balance of ₦150,000" — no child's name, no class, nothing about
// what the money was for. Fine for a family with one child; for a family with
// three it is a puzzle, and the commonest call a bursary takes. The same gap at
// the gateway: a card payment reached the school's Paystack dashboard as
// "PAY-1a2b3c4d-…", so reconciling it meant opening the platform to look up
// whose it was.
//
// Every fee message to a family, and the card charge itself, now carries the
// same facts, built here:
//   Pupil:    Ada Obi · JSS 2A · Adm. no. SA/2024/017
//   For:      First Term · 2026/2027 — Tuition, Books, Uniform
//   Invoice:  INV-2026-000123 · ₦150,000.00 · due 15 Jan 2027
// and the pupil's NAME leads the subject line, so a family can tell its
// children's messages apart in the inbox list without opening them.
//
// PURPOSE IS DERIVED, never typed: from the term and session the bill belongs
// to and the fee schedule or line items it is made of. A purpose field somebody
// has to remember to fill in is a field that says "fees" on half the bills.
//
// BATCHED: one query per kind of fact for ANY number of bills — a fee run over
// 2,000 pupils costs the same seven round trips as one bill.
// =============================================================================

import type { TenantContext, TenantDatabase, TenantTx } from "../integrity/integrity.foundation";

export interface BillFacts {
  invoiceId: string;
  reference: string;
  studentId: string;
  pupilName: string;
  className: string | null;
  admissionNumber: string | null;
  /** "First Term · 2026/2027 — Tuition, Books, Uniform" */
  purpose: string;
  totalMinor: number;
  currency: string;
  dueDate: Date;
}

export interface PupilFacts {
  studentId: string;
  pupilName: string;
  className: string | null;
  admissionNumber: string | null;
}

/** How many line items a purpose names before saying "and N more". */
const PURPOSE_ITEMS = 3;

/** Name, class and admission number for each pupil — three queries in all. */
export async function pupilFacts(tx: TenantTx, studentIds: string[]): Promise<Map<string, PupilFacts>> {
  const ids = [...new Set(studentIds)].filter(Boolean);
  const out = new Map<string, PupilFacts>();
  if (ids.length === 0) return out;
  const [users, profiles, classes] = await Promise.all([
    tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
    tx.studentProfile.findMany({ where: { studentId: { in: ids } }, select: { studentId: true, admissionNumber: true } }),
    // The CURRENT class — an ACTIVE enrolment, the first by name. The SAME rule
    // the invoice list and the finance reports use: an email, a PDF and the
    // list must never name two different classes for one pupil.
    tx.$queryRaw<Array<{ studentId: string; name: string }>>`
      SELECT DISTINCT ON (e."studentId") e."studentId", c.name FROM enrollment e JOIN class c ON c.id = e."classId"
       WHERE e."studentId" = ANY(${ids}::uuid[]) AND e.status = 'ACTIVE' ORDER BY e."studentId", c.name, c.id`,
  ]);
  const name = new Map(users.map((u) => [u.id, u.name]));
  const adm = new Map(profiles.map((p) => [p.studentId, p.admissionNumber]));
  const cls = new Map(classes.map((c) => [c.studentId, c.name]));
  for (const id of ids) {
    out.set(id, { studentId: id, pupilName: name.get(id) ?? "your child", className: cls.get(id) ?? null, admissionNumber: adm.get(id) ?? null });
  }
  return out;
}

/** Everything that identifies each bill — seven queries however many bills. */
export async function billFacts(tx: TenantTx, invoiceIds: string[]): Promise<Map<string, BillFacts>> {
  const ids = [...new Set(invoiceIds)].filter(Boolean);
  const out = new Map<string, BillFacts>();
  if (ids.length === 0) return out;
  const invoices = await tx.invoice.findMany({
    where: { id: { in: ids } },
    select: {
      id: true, reference: true, studentId: true, totalMinor: true, currency: true, dueDate: true,
      termId: true, academicSessionId: true, scheduleId: true,
      // What the bill CHARGES for: positive lines only. A discount is its own
      // negative line and is not a purpose ("Tuition, Sibling discount").
      lineItems: { where: { amountMinor: { gt: 0 } }, select: { description: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
    },
  });
  const termIds = [...new Set(invoices.map((i) => i.termId).filter((x): x is string => !!x))];
  const sessionIds = [...new Set(invoices.map((i) => i.academicSessionId).filter((x): x is string => !!x))];
  const scheduleIds = [...new Set(invoices.map((i) => i.scheduleId).filter((x): x is string => !!x))];
  const [pupils, terms, sessions, schedules] = await Promise.all([
    pupilFacts(tx, invoices.map((i) => i.studentId)),
    termIds.length ? tx.term.findMany({ where: { id: { in: termIds } }, select: { id: true, name: true } }) : [],
    sessionIds.length ? tx.academicSession.findMany({ where: { id: { in: sessionIds } }, select: { id: true, name: true } }) : [],
    scheduleIds.length ? tx.feeSchedule.findMany({ where: { id: { in: scheduleIds } }, select: { id: true, name: true } }) : [],
  ]);
  const termName = new Map(terms.map((t) => [t.id, t.name]));
  const sessionName = new Map(sessions.map((s) => [s.id, s.name]));
  const scheduleName = new Map(schedules.map((s) => [s.id, s.name]));
  for (const inv of invoices) {
    const pupil = pupils.get(inv.studentId)!;
    out.set(inv.id, {
      invoiceId: inv.id,
      reference: inv.reference,
      studentId: inv.studentId,
      pupilName: pupil.pupilName,
      className: pupil.className,
      admissionNumber: pupil.admissionNumber,
      purpose: purposeOf({
        term: inv.termId ? termName.get(inv.termId) ?? null : null,
        session: inv.academicSessionId ? sessionName.get(inv.academicSessionId) ?? null : null,
        schedule: inv.scheduleId ? scheduleName.get(inv.scheduleId) ?? null : null,
        lines: inv.lineItems.map((l) => l.description),
      }),
      totalMinor: inv.totalMinor,
      currency: inv.currency,
      dueDate: inv.dueDate,
    });
  }
  return out;
}

/** "First Term · 2026/2027 — Tuition, Books, Uniform and 2 more" (pure). */
export function purposeOf(x: { term: string | null; session: string | null; schedule: string | null; lines: string[] }): string {
  const when = [x.term, x.session].filter(Boolean).join(" · ");
  const items = [...new Set(x.lines.map((l) => l.trim()).filter(Boolean))];
  const what = x.schedule
    ? x.schedule
    : items.length === 0
      ? "School fees"
      : items.slice(0, PURPOSE_ITEMS).join(", ") + (items.length > PURPOSE_ITEMS ? ` and ${items.length - PURPOSE_ITEMS} more` : "");
  return when ? `${when} — ${what}` : what;
}

/** "Ada Obi · JSS 2A · Adm. no. SA/2024/017" (pure). */
export function pupilLine(p: { pupilName: string; className: string | null; admissionNumber: string | null }): string {
  return [p.pupilName, p.className, p.admissionNumber ? `Adm. no. ${p.admissionNumber}` : null].filter(Boolean).join(" · ");
}

/**
 * The block every fee message to a family ends with (pure). Grouped BY PUPIL:
 * each child is named once, with each of their bills under them — so a family
 * with three children sees three named sections, and one child's two bills
 * read as that child's two bills.
 */
export function billBlock(
  bills: BillFacts[],
  fmt: { money: (minor: number, currency: string) => string; date: (d: Date) => string },
  opts: { showDue?: boolean } = {},
): string {
  const byPupil = new Map<string, BillFacts[]>();
  for (const b of bills) byPupil.set(b.studentId, [...(byPupil.get(b.studentId) ?? []), b]);
  return [...byPupil.values()]
    .map((own) =>
      [
        `Pupil: ${pupilLine(own[0])}`,
        ...own.map(
          (b) =>
            `For: ${b.purpose}\nInvoice: ${b.reference} · ${fmt.money(b.totalMinor, b.currency)}${opts.showDue === false ? "" : ` · due ${fmt.date(b.dueDate)}`}`,
        ),
      ].join("\n"),
    )
    .join("\n\n");
}

/**
 * A fee message to a family (pure): the PUPIL leads the subject line, the
 * sentence says what happened, the block says whose bill and what it is for.
 * With no facts (a lookup failed) it degrades to the sentence alone — a notice
 * must never fail to send because it could not be decorated.
 */
export function familyMessage(
  bills: BillFacts[],
  headline: string,
  sentence: string,
  fmt: { money: (minor: number, currency: string) => string; date: (d: Date) => string },
  opts: { showDue?: boolean } = {},
): { title: string; body: string } {
  if (bills.length === 0) return { title: headline, body: sentence };
  return { title: familyTitle(headline, bills.map((b) => b.pupilName)), body: `${sentence}\n\n${billBlock(bills, fmt, opts)}` };
}

/** Facts for bills named by REFERENCE (some notices only carry those). */
export async function billFactsByReference(tx: TenantTx, references: string[]): Promise<BillFacts[]> {
  const refs = [...new Set(references)].filter(Boolean);
  if (refs.length === 0) return [];
  const rows = await tx.invoice.findMany({ where: { reference: { in: refs } }, select: { id: true } });
  const facts = await billFacts(tx, rows.map((r) => r.id));
  // In the order the notice named them.
  const byRef = new Map([...facts.values()].map((f) => [f.reference, f]));
  return refs.map((r) => byRef.get(r)).filter((f): f is BillFacts => !!f);
}

/** Standard formatting for the block — formatMoney and a YYYY-MM-DD day. */
export function defaultBillFmt(money: (minor: number, currency: string) => string) {
  return { money, date: (d: Date) => new Date(d).toISOString().slice(0, 10) };
}

/** "Fee reminder — Ada Obi" / "Fee reminder — Ada Obi and Tunde Obi" (pure). */
export function familyTitle(headline: string, pupilNames: string[]): string {
  const names = [...new Set(pupilNames)].filter(Boolean);
  if (names.length === 0) return headline;
  const who = names.length <= 2 ? names.join(" and ") : `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
  return `${headline} — ${who}`;
}

/**
 * The one call a service makes: look the bills up (batched, read-only) and
 * build the family message. BEST EFFORT — a failed lookup degrades to the
 * sentence alone, because a notice must never fail over its decoration, and
 * a payment or a bill it describes is already real.
 */
export async function familyNoticeFor(
  db: TenantDatabase,
  ctx: TenantContext,
  bills: { invoiceIds?: string[]; references?: string[] },
  headline: string,
  sentence: string,
  money: (minor: number, currency: string) => string,
  opts: { showDue?: boolean } = {},
): Promise<{ title: string; body: string }> {
  let facts: BillFacts[] = [];
  try {
    facts = await db.runAsTenantReadOnly(ctx, async (tx) => [
      ...(bills.invoiceIds?.length ? (await billFacts(tx, bills.invoiceIds)).values() : []),
      ...(bills.references?.length ? await billFactsByReference(tx, bills.references) : []),
    ]);
  } catch {
    facts = [];
  }
  return familyMessage(facts, headline, sentence, defaultBillFmt(money), opts);
}

/** A notice about a PUPIL rather than a bill (a prepayment, an agreed discount). */
export async function pupilNoticeFor(
  db: TenantDatabase,
  ctx: TenantContext,
  studentId: string,
  headline: string,
  sentence: string,
): Promise<{ title: string; body: string }> {
  try {
    const p = (await db.runAsTenantReadOnly(ctx, (tx) => pupilFacts(tx, [studentId]))).get(studentId);
    if (!p) return { title: headline, body: sentence };
    return { title: familyTitle(headline, [p.pupilName]), body: `${sentence}\n\nPupil: ${pupilLine(p)}` };
  } catch {
    return { title: headline, body: sentence };
  }
}

/**
 * What the GATEWAY shows the school about a charge (pure). Paystack prints
 * `metadata.custom_fields` on the transaction in the school's dashboard and on
 * its exports, so a bursar reconciling the settlement report reads whose fees
 * and what for — instead of a bare "PAY-1a2b3c4d-…" to look up one by one.
 * Display only: nothing here is trusted on the way back (the seal covers the
 * facts settlement relies on).
 */
export function gatewayFields(
  bills: Array<Pick<BillFacts, "pupilName" | "className" | "admissionNumber" | "reference" | "purpose">>,
  purposeOverride?: string,
): Array<{ display_name: string; variable_name: string; value: string }> {
  if (bills.length === 0) return [];
  const first = bills[0];
  const f = (display_name: string, variable_name: string, value: string | null) =>
    value ? [{ display_name, variable_name, value: value.slice(0, 200) }] : [];
  return [
    ...f("Pupil", "pupil", first.pupilName),
    ...f("Class", "class", first.className),
    ...f("Admission no.", "admission_number", first.admissionNumber),
    ...f("Invoice", "invoice", bills.map((b) => b.reference).filter(Boolean).join(", ") || null),
    ...f("Purpose", "purpose", purposeOverride ?? [...new Set(bills.map((b) => b.purpose))].join(" | ")),
  ];
}
