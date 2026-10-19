// =============================================================================
// The daily settlement pull (finance stage 7c, part 2)
// =============================================================================
// What Paystack paid out, pulled ONCE for the platform and written per school —
// never trusting the provider's listing to say whose a charge is.
//
//   1. List the platform's settlements for a window (default the last 7 days —
//      overlapping on purpose: a re-read is idempotent). Only FINISHED ones
//      (`success`) are recorded; a pending one is left for a later run.
//   2. A settlement paid to the platform's OWN account (no subaccount) is the
//      platform's record, not a school's — counted, never shown to a school.
//   3. The SCHOOL is the one whose `paystackSubaccountCode` the settlement was
//      paid to. A subaccount that is no school's: HELD.
//   4. Every charge in it is ATTRIBUTED FROM OUR RECORDS — the attempt, the
//      payment, the credit purchase, the form fee its reference names — and,
//      where Paystack says, by the subaccount it was split to. ONE charge that
//      is another school's, or split elsewhere: the WHOLE settlement is HELD
//      and the platform's owners are told. A charge that is nobody's is kept,
//      as UNMATCHED: the provider paid it to this school's bank, so it is this
//      school's to see.
//   5. Mixed currencies: HELD. Charges that could not all be read: NOT held —
//      a transient failure, counted in `failed` and retried next run.
//   6. Written INSIDE the school's own tenant transaction, by the one writer
//      the CSV import uses (`recordSettlementInTx`), so RLS's WITH CHECK
//      refuses a row for any other school even if this code were wrong.
//
// SWITCHED OFF unless PAYSTACK_SETTLEMENT_SYNC=on. Paystack's settlement API
// has never been exercised against a sandbox here; switch it on after one
// sandbox pull has confirmed the fields, whether amounts are gross or net, and
// what a subaccount settlement contains. Holds are read and resolved at
// /operator/settlement-holds (platform permission), never by a school.
// =============================================================================

import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient } from "@sms/db";
import type { SettlementHoldDto } from "@sms/types";
import { AUDIT_LOG_SERVICE, TENANT_DATABASE, type AuditLogService, type Principal, type TenantDatabase } from "../integrity/integrity.foundation";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { NotificationService } from "../notifications/notification.service";
import { PaystackService, type PaystackSettlement } from "../payments/paystack.service";
import { alertPlatformOwners } from "../common/operator-alert";
import { recordSettlementInTx, settlementFacts } from "./settlement-record";

export const SETTLEMENT_SYNC_QUEUE = "settlement-sync";
export const SETTLEMENT_SYNC_JOB = "settlement-sync";
export const SETTLEMENT_SYNC_SCHEDULER_ID = "settlement-sync-scheduler";
/** Daily at 05:40 — after the 04:40 ledger-integrity sweep, before the office opens. */
export const DEFAULT_SETTLEMENT_SYNC_CRON = "40 5 * * *";
const DEFAULT_WINDOW_DAYS = 7;
/** A manual run may reach back this far — a backfill, bounded. */
const MAX_WINDOW_DAYS = 90;
const CHUNK = 1_000;

export interface SettlementSyncResult {
  /** Why nothing was done, when nothing was. */
  disabled?: string;
  scanned: number;
  recorded: number;
  /** Already recorded in an earlier run — the idempotent re-read. */
  alreadyRecorded: number;
  /** Not finished at the provider yet — read again next run. */
  notFinal: number;
  /** Paid to the platform's own account — the platform's record, no school's. */
  platformAccount: number;
  /** Newly held this run (each tells the owners). */
  held: number;
  /** Held in an earlier run and still unresolved — left alone. */
  stillHeld: number;
  /** Work this run could not do: a listing or a settlement it could not read
   *  whole, or an error writing one. Retried next run. */
  failed: number;
}

type HoldReason = "FOREIGN_LINES" | "UNKNOWN_SUBACCOUNT" | "MIXED_CURRENCY";

@Injectable()
export class SettlementSyncService {
  private readonly logger = new Logger("SettlementSync");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly privileged: PrivilegedDatabaseService,
    private readonly paystack: PaystackService,
    private readonly notifications: NotificationService,
  ) {}

  async sync(trigger: "SCHEDULED" | "MANUAL", opts: { fromDays?: number } = {}): Promise<SettlementSyncResult> {
    const result: SettlementSyncResult = { scanned: 0, recorded: 0, alreadyRecorded: 0, notFinal: 0, platformAccount: 0, held: 0, stillHeld: 0, failed: 0 };
    if (process.env.PAYSTACK_SETTLEMENT_SYNC !== "on") return { ...result, disabled: "PAYSTACK_SETTLEMENT_SYNC is not 'on' — switch it on after a sandbox pull has confirmed Paystack's settlement fields." };
    if (!this.paystack.isConfigured()) return { ...result, disabled: "Paystack is not configured." };
    const client = this.privileged.client;
    if (!client) return { ...result, disabled: "No privileged database client — the pull reads across schools to attribute charges." };

    const days = Math.min(MAX_WINDOW_DAYS, Math.max(1, Math.floor(opts.fromDays ?? DEFAULT_WINDOW_DAYS)));
    const to = new Date();
    const from = new Date(to.getTime() - days * 86_400_000);
    const listed = await this.paystack.listSettlements({ from, to });
    if (!listed.complete) {
      // A floor, not the whole: what was read is processed; the rest next run.
      result.failed++;
      this.logger.warn(`settlement pull: the listing for ${from.toISOString()}..${to.toISOString()} could not be read whole`);
    }
    result.scanned = listed.settlements.length;

    // Every school with a subaccount, once per run — the fleet is thousands, not millions.
    const schools = await client.school.findMany({ where: { paystackSubaccountCode: { not: null } }, select: { id: true, paystackSubaccountCode: true } });
    const schoolOf = new Map(schools.map((s) => [s.paystackSubaccountCode as string, s.id]));

    for (const st of listed.settlements) {
      try {
        await this.one(client, st, schoolOf, result);
      } catch (err) {
        // One settlement's failure does not end the run — counted and named.
        result.failed++;
        this.logger.error(`settlement pull: ${st.id} could not be recorded — ${(err as Error).message}`);
      }
    }
    if (trigger === "SCHEDULED" || result.held || result.failed) {
      this.logger.log(`settlement pull: ${JSON.stringify(result)}`);
    }
    return result;
  }

  private async one(client: PrismaClient, st: PaystackSettlement, schoolOf: Map<string, string>, result: SettlementSyncResult): Promise<void> {
    if (st.status.toLowerCase() !== "success") {
      result.notFinal++;
      return;
    }
    if (await client.settlement.findFirst({ where: { provider: "PAYSTACK", providerSettlementId: st.id }, select: { id: true } })) {
      result.alreadyRecorded++;
      return;
    }
    if (await client.settlementHold.findFirst({ where: { provider: "PAYSTACK", providerSettlementId: st.id, resolvedAt: null }, select: { id: true } })) {
      result.stillHeld++;
      return;
    }
    if (!st.subaccountCode) {
      result.platformAccount++;
      return;
    }
    const schoolId = schoolOf.get(st.subaccountCode) ?? null;
    if (!schoolId) {
      await this.hold(client, st, null, "UNKNOWN_SUBACCOUNT", { subaccountCode: st.subaccountCode }, result);
      return;
    }
    if (!st.settledOn) {
      result.failed++;
      this.logger.warn(`settlement pull: ${st.id} is finished but carries no settlement date — not recorded`);
      return;
    }
    const read = await this.paystack.listSettlementTransactions(st.id);
    if (!read.complete) {
      result.failed++;
      this.logger.warn(`settlement pull: ${st.id}'s charges could not all be read — retried next run`);
      return;
    }
    const lines = read.lines;
    const currency = st.currency || lines[0]?.currency || "";
    const otherCurrency = lines.filter((l) => l.currency && l.currency !== currency);
    if (!currency || otherCurrency.length) {
      await this.hold(client, st, schoolId, "MIXED_CURRENCY", { currency, otherCurrencies: [...new Set(otherCurrency.map((l) => l.currency))], lines: lines.length }, result);
      return;
    }

    // ATTRIBUTION — from OUR records, across schools (the privileged client):
    // whose is each reference, by the attempt, the payment, the credit purchase
    // or the form fee that carries it.
    const owners = await this.ownersOf(client, lines.map((l) => l.reference));
    const foreign = lines.filter((l) => {
      const ours = owners.get(l.reference);
      const splitElsewhere = l.subaccountCode !== null && l.subaccountCode !== st.subaccountCode;
      const someoneElses = ours !== undefined && [...ours].some((s) => s !== schoolId);
      return splitElsewhere || someoneElses;
    });
    if (foreign.length) {
      await this.hold(
        client,
        st,
        schoolId,
        "FOREIGN_LINES",
        {
          lines: lines.length,
          foreignLines: foreign.length,
          // What the operator needs to find them — references, and whose they are.
          examples: foreign.slice(0, 20).map((l) => ({ reference: l.reference, splitTo: l.subaccountCode, ownedBy: [...(owners.get(l.reference) ?? [])] })),
        },
        result,
      );
      return;
    }

    // Written in the SCHOOL's tenant transaction: RLS refuses any other school's row.
    try {
      await this.db.runAsTenant(
        { schoolId, userId: SYSTEM_ACTOR_ID },
        async (tx) => {
          const facts = await settlementFacts(tx, lines.map((l) => l.reference));
          const written = await recordSettlementInTx(tx, facts, new Set<string>(), {
            schoolId,
            importId: null,
            provider: "PAYSTACK",
            providerSettlementId: st.id,
            settledOn: st.settledOn!,
            currency,
            source: "API",
            providerStatus: st.status,
            reportedTotalMinor: st.totalMinor,
            lines: lines.map((l) => ({ reference: l.reference, amountMinor: l.amountMinor, feeMinor: l.feeMinor })),
          });
          await this.audit.record(
            {
              actorId: SYSTEM_ACTOR_ID,
              action: "fee.settlement.pulled",
              entity: "settlement",
              entityId: written.settlementId,
              schoolId,
              metadata: { provider: "PAYSTACK", providerSettlementId: st.id, lines: written.lines, matchCounts: written.counts, reportedTotalMinor: st.totalMinor },
            },
            tx,
          );
        },
        { timeoutMs: 60_000 },
      );
      result.recorded++;
    } catch (err) {
      // Two runs at once: the second meets the unique key. It is recorded.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        result.alreadyRecorded++;
        return;
      }
      throw err;
    }
  }

  /** Reference → the schools OUR records say it belongs to. */
  private async ownersOf(client: PrismaClient, refs: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    const add = (ref: string | null, school: string) => {
      if (!ref) return;
      const s = out.get(ref) ?? new Set<string>();
      s.add(school);
      out.set(ref, s);
    };
    const unique = [...new Set(refs)];
    for (let i = 0; i < unique.length; i += CHUNK) {
      const part = unique.slice(i, i + CHUNK);
      const [attempts, payments, credits, forms] = await Promise.all([
        client.paymentAttempt.findMany({ where: { reference: { in: part } }, select: { reference: true, schoolId: true } }),
        client.payment.findMany({ where: { reference: { in: part } }, select: { reference: true, schoolId: true } }),
        client.studentCreditEntry.findMany({ where: { reference: { in: part } }, select: { reference: true, schoolId: true } }),
        client.admissionApplication.findMany({ where: { formFeeRef: { in: part } }, select: { formFeeRef: true, schoolId: true } }),
      ]);
      for (const a of attempts) add(a.reference, a.schoolId);
      for (const p of payments) add(p.reference, p.schoolId);
      for (const c of credits) add(c.reference, c.schoolId);
      for (const f of forms) add(f.formFeeRef, f.schoolId);
    }
    return out;
  }

  private async hold(
    client: PrismaClient,
    st: PaystackSettlement,
    schoolId: string | null,
    reason: HoldReason,
    detail: Record<string, unknown>,
    result: SettlementSyncResult,
  ): Promise<void> {
    try {
      await client.settlementHold.create({
        data: { provider: "PAYSTACK", providerSettlementId: st.id, paidToSchoolId: schoolId, reason, detail: { ...detail, currency: st.currency, settledOn: st.settledOn, reportedTotalMinor: st.totalMinor } as Prisma.InputJsonValue },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        result.stillHeld++;
        return;
      }
      throw err;
    }
    result.held++;
    const why: Record<HoldReason, string> = {
      FOREIGN_LINES: "it contains charges that belong to a DIFFERENT school than the one it was paid to",
      UNKNOWN_SUBACCOUNT: "it was paid to a subaccount that is no school's",
      MIXED_CURRENCY: "its charges are in more than one currency",
    };
    await alertPlatformOwners(
      { privileged: this.privileged, notifications: this.notifications, logger: this.logger },
      {
        title: `Settlement ${st.id} held — not shown to any school`,
        body: `Paystack settlement ${st.id} was not recorded: ${why[reason]}. No school can see it until it is reviewed under Operator → Held settlements.`,
        data: { providerSettlementId: st.id, reason },
      },
    );
  }

  // ---------------------------------------------------------------------------
  // The operator's view (platform permission; privileged reads)
  // ---------------------------------------------------------------------------

  async listHolds(opts: { open: boolean }): Promise<SettlementHoldDto[]> {
    const client = this.privileged.client;
    if (!client) return [];
    const rows = await client.settlementHold.findMany({
      where: opts.open ? { resolvedAt: null } : { resolvedAt: { not: null } },
      orderBy: opts.open ? [{ createdAt: "asc" }, { id: "asc" }] : [{ resolvedAt: "desc" }, { id: "desc" }],
      take: 200,
    });
    const schools = await client.school.findMany({ where: { id: { in: rows.map((r) => r.paidToSchoolId).filter((x): x is string => Boolean(x)) } }, select: { id: true, name: true } });
    const nameOf = new Map(schools.map((s) => [s.id, s.name]));
    return rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      providerSettlementId: r.providerSettlementId,
      schoolId: r.paidToSchoolId,
      schoolName: r.paidToSchoolId ? (nameOf.get(r.paidToSchoolId) ?? null) : null,
      reason: r.reason,
      detail: r.detail as Record<string, unknown>,
      createdAt: r.createdAt,
      resolvedAt: r.resolvedAt,
    }));
  }

  /** The cause is fixed (a subaccount re-mapped, a mis-filed charge explained):
   *  release the hold so the next pull tries the settlement again. */
  async resolveHold(p: Principal, id: string, note: string): Promise<{ resolved: true }> {
    const client = this.privileged.client;
    if (!client) throw new NotFoundException("Hold not found");
    const done = await client.settlementHold.updateMany({ where: { id, resolvedAt: null }, data: { resolvedAt: new Date(), resolvedById: p.userId } });
    if (done.count === 0) throw new NotFoundException("Hold not found, or already resolved");
    await this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, (tx) =>
      this.audit.record({ actorId: p.userId, action: "fee.settlement.hold.resolved", entity: "settlement_hold", entityId: id, schoolId: p.schoolId, metadata: { note: note.slice(0, 500) } }, tx),
    );
    return { resolved: true };
  }
}
