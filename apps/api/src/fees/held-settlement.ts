// =============================================================================
// What the platform is holding for a school — ONE predicate, read three ways
// =============================================================================
// A card payment settles into the PLATFORM's account when the school had no
// settlement subaccount at the time; it is owed to the school until a release
// discharges it. Three places asked that question — the school's settlement
// card, the operator's holding view and the release itself — each spelling the
// predicate out again, and they had already drifted: the operator's view
// answered per currency, while the school's card summed every currency into
// one number and printed it in the school's own (kobo added to cents).
//
// RAW, with every flag a LITERAL. Prisma sends `settledToPlatform: true` as a
// bound parameter, and under RLS a partial index is used only when the query
// PROVES its predicate — so `payment_settledToPlatform_idx` (WHERE
// "settledToPlatform") was never chosen and every read scanned every payment
// the school ever took. Measured at ten years (391,900 payments), as the app
// role on a generic plan: ~120 ms -> ~0.5 ms.
//
// A payment carries no currency of its own — its INVOICE does, per row, so an
// NGN invoice stays NGN whatever the school later charges in.
//
// AND NOT ONLY PAYMENTS. A prepayment, a dedicated-account transfer that became
// credit and an admission form fee are the school's money too, and land in the
// platform's account the same way — but none is a `payment`, so the held figure
// could not see them and the platform owed them to nobody on any screen. Each
// is a `platform_held_receipt` row (written with the money, by
// `recordHeldReceiptInTx`), read here BESIDE the payments and discharged by the
// same release.
// =============================================================================

import { Prisma } from "@sms/db";
import type { HeldMoneySource, SettlementHeldDto } from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";

/**
 * Did this charge's money land in the PLATFORM's gateway account rather than
 * the school's own bank? THE rule, for every rail that records school money.
 *
 * WHERE A CHARGE'S MONEY WENT is a fact about the charge — recorded when it was
 * opened (its checkout's `splitTo`), or by the rail it came through (a
 * dedicated account's own `splitTo`, passed as `declared`). Decided from the
 * school's CURRENT subaccount, a transfer into an account made with no split
 * read "not held" once the school had registered a bank: the platform kept the
 * cash and nothing said it was owed. Only a charge with neither record (from
 * before routes were recorded) falls back to the school's state, as it always
 * was decided — `payment_attempt.reference` is unique, so this is one probe.
 */
export async function routedToPlatform(tx: TenantTx, schoolId: string, reference: string, declared: string | null | undefined): Promise<boolean> {
  const attempt = await tx.paymentAttempt.findFirst({ where: { reference }, select: { splitTo: true } });
  const route = attempt?.splitTo ?? declared ?? null;
  if (route) return route === "PLATFORM";
  const school = await tx.school.findFirst({ where: { id: schoolId }, select: { paystackSubaccountCode: true } });
  return !school?.paystackSubaccountCode;
}

/**
 * Record school money the platform holds that is not a bill payment — in the
 * SAME transaction that records the money, so the credit (or the paid form
 * fee) and the debt to the school cannot exist one without the other.
 * Idempotent on (school, reference): a retried webhook writes nothing more.
 */
export async function recordHeldReceiptInTx(
  tx: TenantTx,
  r: {
    schoolId: string;
    source: Exclude<HeldMoneySource, "INVOICE_PAYMENT">;
    reference: string;
    currency: string;
    amountMinor: number;
    studentId?: string | null;
    applicationId?: string | null;
  },
): Promise<void> {
  if (r.amountMinor <= 0) return;
  await tx.platformHeldReceipt.createMany({
    data: [
      {
        schoolId: r.schoolId,
        source: r.source,
        reference: r.reference,
        currency: r.currency.toUpperCase(),
        amountMinor: r.amountMinor,
        studentId: r.studentId ?? null,
        applicationId: r.applicationId ?? null,
      },
    ],
    skipDuplicates: true,
  });
}

function heldWhere(schoolId: string): Prisma.Sql {
  return Prisma.sql`
     FROM payment p
     JOIN invoice i ON i.id = p."invoiceId"
    WHERE p."schoolId" = ${schoolId}::uuid
      AND p."settledToPlatform"
      AND p.status = 'POSTED'
      -- kind PAYMENT on purpose: a refund to the PAYER is not a release to the
      -- school, so no refund sign belongs in what the platform owes it.
      AND p.kind = 'PAYMENT'
      AND p."platformReleaseId" IS NULL`;
}

/** The unreleased held receipts — the literal predicate the partial index states. */
function heldReceiptWhere(schoolId: string): Prisma.Sql {
  return Prisma.sql`
     FROM platform_held_receipt r
    WHERE r."schoolId" = ${schoolId}::uuid
      AND r."platformReleaseId" IS NULL`;
}

/** One thing a release discharges: a held payment, or a held receipt. */
export interface HeldItem {
  kind: "PAYMENT" | "RECEIPT";
  id: string;
  amountMinor: number;
  currency: string;
}

/**
 * Every unreleased held payment AND receipt, with its currency, ROW-LOCKED —
 * for a release, and only inside the transaction that stamps them.
 *
 * `FOR UPDATE OF p`: a release reads these, records their total, then stamps
 * them, and at READ COMMITTED nothing held them in between — two overlapping
 * presses each read the same payments and each recorded a release for one
 * transfer. Locked, the second WAITS; when the first commits, Postgres
 * re-checks the predicate on the rows it waited for, the stamped ones no longer
 * match `"platformReleaseId" IS NULL`, and the second finds nothing — the same
 * answer a later press gets. `OF p`: the invoices are only read. The receipts
 * are locked the same way, in a fixed order after the payments.
 */
export async function heldItemsForReleaseInTx(tx: TenantTx, schoolId: string): Promise<HeldItem[]> {
  const payments = await tx.$queryRaw<Array<{ id: string; amountMinor: number; currency: string }>>`
    SELECT p.id, p."amountMinor", i.currency ${heldWhere(schoolId)} FOR UPDATE OF p`;
  const receipts = await tx.$queryRaw<Array<{ id: string; amountMinor: number; currency: string }>>`
    SELECT r.id, r."amountMinor", r.currency ${heldReceiptWhere(schoolId)} FOR UPDATE OF r`;
  return [
    ...payments.map((x) => ({ kind: "PAYMENT" as const, id: x.id, amountMinor: Number(x.amountMinor), currency: x.currency })),
    ...receipts.map((x) => ({ kind: "RECEIPT" as const, id: x.id, amountMinor: Number(x.amountMinor), currency: x.currency })),
  ];
}

/**
 * The balance owed, PER CURRENCY — never one figure across currencies — and,
 * within each, what it is made of. Summed in SQL (`::float8`: an int4 sum can
 * overflow a lifetime total, and an int8 arrives as a BigInt that JSON cannot
 * carry). Both halves read only UNRELEASED rows through partial indexes, so the
 * cost tracks what is owed now, not how long the school has been here.
 */
export async function heldByCurrencyInTx(tx: TenantTx, schoolId: string): Promise<SettlementHeldDto[]> {
  const rows = await tx.$queryRaw<Array<{ currency: string; source: HeldMoneySource; amountMinor: number; n: number }>>`
    SELECT currency, source, sum("amountMinor")::float8 AS "amountMinor", count(*)::int AS n FROM (
      SELECT i.currency, 'INVOICE_PAYMENT' AS source, p."amountMinor" ${heldWhere(schoolId)}
      UNION ALL
      SELECT r.currency, r.source, r."amountMinor" ${heldReceiptWhere(schoolId)}
    ) held
    GROUP BY currency, source
    ORDER BY currency, source`;
  const byCurrency = new Map<string, SettlementHeldDto>();
  for (const r of rows) {
    const c = byCurrency.get(r.currency) ?? { currency: r.currency, amountMinor: 0, paymentCount: 0, sources: [] };
    c.amountMinor += Number(r.amountMinor);
    c.paymentCount += Number(r.n);
    c.sources.push({ source: r.source, count: Number(r.n), amountMinor: Number(r.amountMinor) });
    byCurrency.set(r.currency, c);
  }
  return [...byCurrency.values()];
}
