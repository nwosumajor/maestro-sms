// =============================================================================
// A school's message-credit balance — the ONE rule, read three ways
// =============================================================================
// The ledger is one row per SMS/WhatsApp sent (`SEND`, delta -1), plus
// purchases, comps, refunds and CHECKPOINTs. A checkpoint has delta 0 and
// records the FULL-ledger balance at its instant (the reconciliation sweep
// recomputes it from the whole ledger, so drift self-heals). So:
//
//   balance = newest checkpoint's balanceAfter + SUM(deltas after it)
//
// exactly, without reading the school's lifetime. The school's own balance
// read learned this first (500 messages a day for five years is 900,000 rows,
// and a full SUM before every message was 64 ms). The OPERATOR's credits page
// and its comp/adjust did not, and summed every row of every school on the page
// — 112-165 ms PER SCHOOL at that volume, 25 schools a page. Sibling asymmetry;
// this module is where the rule lives now.
// =============================================================================

import { Prisma, type PrismaClient } from "@sms/db";
import type { TenantTx } from "../integrity/integrity.foundation";

/** One school's balance, checkpoint-bounded. Used before every metered send. */
export async function creditBalanceInTx(tx: TenantTx, schoolId: string): Promise<number> {
  const checkpoint = await tx.messageCreditEntry.findFirst({
    where: { schoolId, reason: "CHECKPOINT" },
    orderBy: { createdAt: "desc" },
    select: { balanceAfter: true, createdAt: true },
  });
  const agg = await tx.messageCreditEntry.aggregate({
    where: checkpoint ? { schoolId, createdAt: { gt: checkpoint.createdAt } } : { schoolId },
    _sum: { deltaCredits: true },
  });
  return (checkpoint?.balanceAfter ?? 0) + (agg._sum.deltaCredits ?? 0);
}

/**
 * Balances for a PAGE of schools, in one statement, by the same rule.
 *
 * Privileged client (cross-tenant). The "since" sum compares `createdAt` with
 * the checkpoint's own column, never through a COALESCE — wrapped, the planner
 * cannot treat it as an index range and read the school's whole ledger (73 ms);
 * bare, it is a range on `(schoolId, createdAt)`: 0.4 ms. A school with no
 * checkpoint yet (a young one) is summed in full, which is small by definition.
 */
export async function creditBalancesFor(client: PrismaClient, schoolIds: string[]): Promise<Map<string, number>> {
  if (schoolIds.length === 0) return new Map();
  const rows = await client.$queryRaw<Array<{ schoolId: string; balance: number | null }>>(Prisma.sql`
    SELECT s.id AS "schoolId",
           CASE WHEN cp."createdAt" IS NULL THEN full_sum.d ELSE cp."balanceAfter" + COALESCE(since.d, 0) END AS balance
      FROM unnest(${schoolIds}::uuid[]) AS s(id)
      LEFT JOIN LATERAL (
        SELECT c."balanceAfter", c."createdAt" FROM message_credit_entry c
         WHERE c."schoolId" = s.id AND c.reason = 'CHECKPOINT'
         ORDER BY c."createdAt" DESC LIMIT 1) cp ON true
      LEFT JOIN LATERAL (
        SELECT sum(e."deltaCredits")::float8 AS d FROM message_credit_entry e
         WHERE e."schoolId" = s.id AND e."createdAt" > cp."createdAt") since ON true
      LEFT JOIN LATERAL (
        SELECT sum(e."deltaCredits")::float8 AS d FROM message_credit_entry e
         WHERE e."schoolId" = s.id AND cp."createdAt" IS NULL) full_sum ON true`);
  return new Map(rows.map((r) => [r.schoolId, Number(r.balance ?? 0)]));
}

/**
 * Every NON-SEND reason's lifetime total for a page of schools — purchases,
 * comps, refunds, checkpoints: a few rows a month, read from
 * `message_credit_entry_not_send_idx` (migration 20270627000001), which is
 * partial on the LITERAL `reason <> 'SEND'` and so must be asked in exactly
 * those words. SEND is never summed: it is the one reason that grows with use,
 * and its total is derived — see `creditTotalsFor`.
 */
async function nonSendTotalsFor(
  client: PrismaClient,
  schoolIds: string[],
): Promise<Array<{ schoolId: string; reason: string; d: number }>> {
  if (schoolIds.length === 0) return [];
  const rows = await client.$queryRaw<Array<{ schoolId: string; reason: string; d: number }>>(Prisma.sql`
    SELECT "schoolId", reason, sum("deltaCredits")::float8 AS d
      FROM message_credit_entry
     WHERE "schoolId" = ANY(${schoolIds}::uuid[]) AND reason <> 'SEND'
     GROUP BY 1, 2`);
  return rows.map((r) => ({ schoolId: r.schoolId, reason: r.reason, d: Number(r.d) }));
}

export type CreditTotals = { balance: number; purchased: number; sent: number; adjusted: number };

/**
 * Balance plus lifetime purchased / sent / adjusted, for a page of schools,
 * without reading a single SEND row.
 *
 * SENT IS DERIVED, and exactly: the ledger sums to the balance, so
 * `SUM(SEND) = balance - SUM(every other reason)`, and messages sent is its
 * negation. It reads two tiny sets (a checkpoint and what followed it; the
 * non-SEND rows) where the old group-by read every message ever sent.
 */
export async function creditTotalsFor(client: PrismaClient, schoolIds: string[]): Promise<Map<string, CreditTotals>> {
  const [balances, nonSend] = await Promise.all([creditBalancesFor(client, schoolIds), nonSendTotalsFor(client, schoolIds)]);
  const out = new Map<string, CreditTotals>();
  for (const id of schoolIds) out.set(id, { balance: balances.get(id) ?? 0, purchased: 0, sent: 0, adjusted: 0 });
  const otherSum = new Map<string, number>();
  for (const r of nonSend) {
    const t = out.get(r.schoolId);
    if (!t) continue;
    otherSum.set(r.schoolId, (otherSum.get(r.schoolId) ?? 0) + r.d);
    if (r.reason === "PURCHASE") t.purchased += r.d;
    else if (r.reason === "ADJUST") t.adjusted += r.d;
  }
  // SEND rows are stored as -1 each; report consumption as a positive count.
  for (const [id, t] of out) t.sent = (otherSum.get(id) ?? 0) - t.balance;
  return out;
}
