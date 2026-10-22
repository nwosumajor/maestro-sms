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
// =============================================================================

import { Prisma } from "@sms/db";
import type { SettlementHeldDto } from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";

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

/**
 * Every unreleased held payment, with its invoice's currency, ROW-LOCKED — for
 * a release, and only inside the transaction that stamps them.
 *
 * `FOR UPDATE OF p`: a release reads these, records their total, then stamps
 * them, and at READ COMMITTED nothing held them in between — two overlapping
 * presses each read the same payments and each recorded a release for one
 * transfer. Locked, the second WAITS; when the first commits, Postgres
 * re-checks the predicate on the rows it waited for, the stamped ones no longer
 * match `"platformReleaseId" IS NULL`, and the second finds nothing — the same
 * answer a later press gets. `OF p`: the invoices are only read.
 */
export function heldPaymentsForReleaseInTx(
  tx: TenantTx,
  schoolId: string,
): Promise<Array<{ id: string; amountMinor: number; currency: string }>> {
  return tx.$queryRaw`SELECT p.id, p."amountMinor", i.currency ${heldWhere(schoolId)} FOR UPDATE OF p`;
}

/**
 * The balance owed, PER CURRENCY — never one figure across currencies. Summed
 * in SQL (`::float8`: an int4 sum can overflow a lifetime total, and an int8
 * arrives as a BigInt that JSON cannot carry).
 */
export async function heldByCurrencyInTx(tx: TenantTx, schoolId: string): Promise<SettlementHeldDto[]> {
  const rows = await tx.$queryRaw<Array<{ currency: string; amountMinor: number; paymentCount: number }>>`
    SELECT i.currency, sum(p."amountMinor")::float8 AS "amountMinor", count(*)::int AS "paymentCount"
    ${heldWhere(schoolId)}
    GROUP BY i.currency
    ORDER BY i.currency`;
  return rows.map((r) => ({ currency: r.currency, amountMinor: Number(r.amountMinor), paymentCount: Number(r.paymentCount) }));
}
