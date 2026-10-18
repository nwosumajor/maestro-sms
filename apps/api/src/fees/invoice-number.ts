// =============================================================================
// Invoice numbers — ONE definition for every writer that raises a bill
// =============================================================================
// Decision D5: per-school, per-year sequential numbers (`INV-2026-000123`),
// reserved atomically. Before this every writer minted its own shape —
// `INV-<base36 time>-<4 hex>` for a hand-raised bill, `HOSTEL-<ms>-<5>`,
// `TRANSPORT-<ms>-<5>`, `FINE-<ms>-<5>` — so a family's bills had four
// numbering schemes, none sequential and none a parent could read back over
// the phone. Four writers, four spellings: the shape this repo keeps finding.
//
// The counter is ONE upsert that increments by the block size and RETURNS the
// new value, so two writers can never draw the same number (the row lock
// serialises them) and a 1,200-invoice generation reserves its block in one
// round trip. The year is the SCHOOL's calendar year (`schoolToday`), not the
// server's — a Lagos bill raised at 00:30 on 1 January is next year's.
//
// GAPS: the upsert runs IN the caller's transaction, so a rollback returns the
// numbers with everything else. A gap appears only when a reserved number goes
// unused — a pupil found already billed mid-chunk — and the generation run
// names every pupil it skipped, so a gap is always explained.
// =============================================================================

import { DEFAULT_DOCUMENT_PREFIX, formatDocumentNumber, resolveRegion, schoolToday, type DocumentSequenceKind } from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";

/** The school's current calendar year. */
async function schoolYear(tx: TenantTx, schoolId: string): Promise<number> {
  const school = await tx.school.findFirst({
    where: { id: schoolId },
    select: { country: true, timezone: true, locale: true, currency: true, complianceRegime: true },
  });
  return schoolToday(resolveRegion(school ?? {}).timezone).getUTCFullYear();
}

/**
 * Reserve `count` consecutive numbers of one document KIND for this school, in
 * order. Invoices and credit notes (stage 3) each keep their own sequence —
 * a credit note is not an invoice, and sharing a counter would leave gaps in
 * both that nobody could explain.
 */
export async function reserveDocumentNumbers(tx: TenantTx, schoolId: string, kind: DocumentSequenceKind, count: number): Promise<string[]> {
  if (count <= 0) return [];
  const year = await schoolYear(tx, schoolId);
  const rows = await tx.$queryRaw<Array<{ prefix: string; year: number; nextValue: number }>>`
    INSERT INTO "document_sequence" ("id", "schoolId", "kind", "prefix", "year", "nextValue", "updatedAt")
    VALUES (gen_random_uuid(), ${schoolId}::uuid, ${kind}, ${DEFAULT_DOCUMENT_PREFIX[kind]}, ${year}, ${1 + count}, now())
    ON CONFLICT ("schoolId", "kind") DO UPDATE SET
      "nextValue" = CASE WHEN "document_sequence".year = EXCLUDED.year
                         THEN "document_sequence"."nextValue" + ${count}
                         ELSE 1 + ${count} END,
      year = EXCLUDED.year,
      "updatedAt" = now()
    RETURNING prefix, year, "nextValue"`;
  const row = rows[0];
  const first = Number(row.nextValue) - count;
  return Array.from({ length: count }, (_, i) => formatDocumentNumber(row.prefix, Number(row.year), first + i));
}

/** Reserve `count` consecutive invoice numbers for this school, in order. */
export function reserveInvoiceNumbers(tx: TenantTx, schoolId: string, count: number): Promise<string[]> {
  return reserveDocumentNumbers(tx, schoolId, "INVOICE", count);
}

/** One credit-note number — taken when a second person APPROVES the note. */
export async function nextCreditNoteNumber(tx: TenantTx, schoolId: string): Promise<string> {
  return (await reserveDocumentNumbers(tx, schoolId, "CREDIT_NOTE", 1))[0];
}

/** One number — the hand-raised bill, the hostel/transport run, a library fine. */
export async function nextInvoiceNumber(tx: TenantTx, schoolId: string): Promise<string> {
  return (await reserveInvoiceNumbers(tx, schoolId, 1))[0];
}

/** What the next number WILL be, without reserving it — for the settings card. */
export async function peekInvoiceNumber(tx: TenantTx, schoolId: string): Promise<{ prefix: string; next: string }> {
  const year = await schoolYear(tx, schoolId);
  const row = await tx.documentSequence.findFirst({ where: { schoolId, kind: "INVOICE" } });
  const prefix = row?.prefix ?? DEFAULT_DOCUMENT_PREFIX.INVOICE;
  const n = row && row.year === year ? row.nextValue : 1;
  return { prefix, next: formatDocumentNumber(prefix, year, n) };
}
