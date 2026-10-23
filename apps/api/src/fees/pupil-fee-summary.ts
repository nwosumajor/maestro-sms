// =============================================================================
// A pupil's fees at a glance — the batched reader (finance stage 8a)
// =============================================================================
// The facts `summarisePupilFees` needs, for any number of pupils, in a fixed
// handful of grouped queries — never a query per child. The family page and the
// parent's fees page both read it, so a guardian sees one figure in both places.
//
// The caller has already decided WHO may be read (a guardian's children, a pupil
// themself); this only reads, under the tenant transaction's RLS.
// =============================================================================

import { resolveRegion, schoolDateString, summarisePupilFees, type PupilFeeCurrencySummary } from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";
import { netPaidByInvoice } from "./net-paid";
import { OPEN_INVOICE_STATUSES, pendingByInvoice } from "./open-invoices";
import { creditEntryCurrency } from "./payment-plans.service";

/** "Paid recently" looks this far back — long enough to cover a whole term's bills. */
export const PUPIL_FEE_PAID_WINDOW_DAYS = 120;

export async function pupilFeeSummaries(
  tx: TenantTx,
  schoolId: string,
  studentIds: string[],
): Promise<Map<string, PupilFeeCurrencySummary[]>> {
  const out = new Map<string, PupilFeeCurrencySummary[]>();
  if (studentIds.length === 0) return out;
  const school = await tx.school.findFirst({ where: { id: schoolId }, select: { country: true, timezone: true, locale: true, currency: true, complianceRegime: true } });
  const region = resolveRegion(school ?? {});
  const today = schoolDateString(region.timezone);
  const since = new Date(Date.now() - PUPIL_FEE_PAID_WINDOW_DAYS * 86_400_000);

  const invoices = await tx.invoice.findMany({
    where: { studentId: { in: studentIds }, status: { in: [...OPEN_INVOICE_STATUSES] } },
    select: { id: true, studentId: true, reference: true, currency: true, status: true, dueDate: true, totalMinor: true },
  });
  const ids = invoices.map((i) => i.id);
  const [paid, pending, credits, recent] = await Promise.all([
    ids.length ? netPaidByInvoice(tx, { invoiceId: { in: ids } }) : Promise.resolve(new Map<string, number>()),
    pendingByInvoice(tx, ids),
    tx.studentCreditEntry.groupBy({ by: ["studentId", "currency"], where: { studentId: { in: studentIds } }, _sum: { deltaMinor: true } }),
    // Money that reached these pupils' bills lately — allocations, signed, so a
    // refund or a move into credit subtracts and a move between bills nets out.
    tx.$queryRaw<Array<{ studentId: string; currency: string; minor: number }>>`
      SELECT i."studentId", i.currency, SUM(a."amountMinor")::float8 AS minor
        FROM payment_allocation a JOIN invoice i ON i.id = a."invoiceId"
       WHERE i."studentId" = ANY(${studentIds}::uuid[]) AND a."createdAt" >= ${since}
       GROUP BY 1, 2`,
  ]);
  for (const sid of studentIds) {
    const mine = invoices.filter((i) => i.studentId === sid);
    out.set(
      sid,
      summarisePupilFees(
        mine.map((i) => ({
          id: i.id,
          reference: i.reference,
          currency: i.currency,
          status: i.status,
          // A @db.Date is a DAY, not an instant: read it as the day it stores.
          dueOn: i.dueDate.toISOString().slice(0, 10),
          totalMinor: i.totalMinor,
          paidMinor: paid.get(i.id) ?? 0,
          pendingMinor: pending.get(i.id) ?? 0,
        })),
        credits
          .filter((c) => c.studentId === sid)
          .map((c) => ({ currency: creditEntryCurrency(c.currency, region.currency), balanceMinor: c._sum.deltaMinor ?? 0 })),
        recent.filter((r) => r.studentId === sid).map((r) => ({ currency: r.currency, minor: Number(r.minor) })),
        today,
      ),
    );
  }
  return out;
}
