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
// what a subaccount settlement contains. PAYSTACK_SETTLEMENT_SYNC=dry-run is
// that rehearsal against the LIVE account: every read, attribution and match
// runs, and the run reports what it WOULD record or hold — settlement by
// settlement, with whether the reported total is gross or net of fees — while
// writing nothing and telling nobody. Run it for a few days and compare it with
// the Paystack dashboard before turning it on. Holds are read and resolved at
// /operator/settlement-holds (platform permission), never by a school.
// =============================================================================

import { Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma, type PrismaClient } from "@sms/db";
import { FEES_PERMISSIONS, type SettlementHoldPageDto } from "@sms/types";
import { holdersOf } from "../common/approvers";
import { AUDIT_LOG_SERVICE, TENANT_DATABASE, type AuditLogService, type Principal, type TenantDatabase } from "../integrity/integrity.foundation";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { NotificationService } from "../notifications/notification.service";
import { PaystackService, type PaystackSettlement } from "../payments/paystack.service";
import { alertPlatformOwners } from "../common/operator-alert";
import { matchLine, recordSettlementInTx, settlementFacts } from "./settlement-record";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
export const SETTLEMENT_SYNC_QUEUE = "settlement-sync";
export const SETTLEMENT_SYNC_JOB = "settlement-sync";
export const SETTLEMENT_SYNC_SCHEDULER_ID = "settlement-sync-scheduler";
/** Daily at 05:40 — after the 04:40 ledger-integrity sweep, before the office opens. */
export const DEFAULT_SETTLEMENT_SYNC_CRON = "40 5 * * *";
/** Three days, overlapping: a daily run re-reads two days it has seen (an
 *  idempotent no-op per settlement) so one missed run loses nothing. A longer
 *  outage is the manual run's `days`, up to MAX_WINDOW_DAYS. */
const DEFAULT_WINDOW_DAYS = 3;
const HOLD_PAGE_SIZE = 50;
/** Pages of 100 the listing may read: enough for the WHOLE fleet's window in
 *  one run (5,000 schools settling daily is ~15,000 in three days). A cap a
 *  run cannot get past is one that re-reads the same first pages forever. */
const MAX_LIST_PAGES = 1_000;
/** Settlements processed at once — each is independent and written in its own
 *  school's transaction. Small, to stay polite to the provider's rate limit. */
const CONCURRENCY = 4;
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
  /** A DRY RUN: nothing was written and nobody was told. `recorded` and `held`
   *  then count what WOULD have been, and `preview` names them. */
  dryRun?: true;
  preview?: SettlementPreview[];
  /** Settlements past the preview's cap — counted above, not listed. */
  previewOmitted?: number;
}

/** One settlement as a dry run would have treated it. */
export interface SettlementPreview {
  providerSettlementId: string;
  outcome: "RECORD" | "HOLD";
  holdReason?: HoldReason;
  /** The school it would be recorded for (null: paid to no school's account). */
  schoolId: string | null;
  currency: string;
  settledOn: string | null;
  /** Null when the provider reported no total. */
  reportedTotalMinor: number | null;
  lines?: number;
  /** How each line would match the ledger (MATCHED, MISMATCH, OTHER, …). */
  matchCounts?: Record<string, number>;
  /** The question a first pull must answer: is the reported total the sum of
   *  the charges (GROSS), the sum net of fees (NET), or neither? */
  totalIs?: "GROSS" | "NET" | "NEITHER";
}

/** Enough to compare against the dashboard; the counters carry the rest. */
const PREVIEW_CAP = 50;

type HoldReason = "FOREIGN_LINES" | "UNKNOWN_SUBACCOUNT" | "MIXED_CURRENCY";

const recordedKey = (schoolId: string, providerSettlementId: string) => `${schoolId}:${providerSettlementId}`;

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

  @RunsPrivileged({ timeoutMs: 600_000 })
  async sync(trigger: "SCHEDULED" | "MANUAL", opts: { fromDays?: number } = {}): Promise<SettlementSyncResult> {
    const result: SettlementSyncResult = { scanned: 0, recorded: 0, alreadyRecorded: 0, notFinal: 0, platformAccount: 0, held: 0, stillHeld: 0, failed: 0 };
    const mode = process.env.PAYSTACK_SETTLEMENT_SYNC;
    if (mode !== "on" && mode !== "dry-run") {
      return { ...result, disabled: "PAYSTACK_SETTLEMENT_SYNC is not 'on' — run it as 'dry-run' first, and switch it on once its reports agree with the Paystack dashboard." };
    }
    const dry = mode === "dry-run";
    if (dry) {
      result.dryRun = true;
      result.preview = [];
      result.previewOmitted = 0;
    }
    if (!this.paystack.isConfigured()) return { ...result, disabled: "Paystack is not configured." };
    const client = this.privileged.client;
    if (!client) return { ...result, disabled: "No privileged database client — the pull reads across schools to attribute charges." };

    const days = Math.min(MAX_WINDOW_DAYS, Math.max(1, Math.floor(opts.fromDays ?? DEFAULT_WINDOW_DAYS)));
    const to = new Date();
    const from = new Date(to.getTime() - days * 86_400_000);
    const listed = await this.paystack.listSettlements({ from, to, maxPages: MAX_LIST_PAGES });
    if (!listed.complete) {
      // A floor, not the whole: what was read is processed; the rest next run.
      result.failed++;
      this.logger.warn(`settlement pull: the listing for ${from.toISOString()}..${to.toISOString()} could not be read whole`);
    }
    result.scanned = listed.settlements.length;

    // Every school with a subaccount, once per run — the fleet is thousands, not millions.
    const schools = await client.school.findMany({ where: { paystackSubaccountCode: { not: null } }, select: { id: true, paystackSubaccountCode: true } });
    // EVERY code a school has had, not only today's: a charge taken before a
    // school changed its account settles under the OLD code, and keyed on the
    // current one alone it was held as UNKNOWN_SUBACCOUNT — the school's own
    // money, waiting on an operator. Today's codes win any tie.
    const history = await client.schoolSettlementAccount.findMany({
      where: { subaccountCode: { not: null }, status: { in: ["APPLIED", "SUPERSEDED"] } },
      select: { schoolId: true, subaccountCode: true },
    });
    const schoolOf = new Map<string, string>(history.map((h) => [h.subaccountCode as string, h.schoolId]));
    for (const sc of schools) schoolOf.set(sc.paystackSubaccountCode as string, sc.id);

    // What is already recorded or held, read in BATCHES for the whole listing —
    // not two queries per settlement, most of which (the overlap) are no-ops.
    const ids = [...new Set(listed.settlements.map((x) => x.id))];
    const recorded = new Set<string>();
    const held = new Set<string>();
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const [r, h] = await Promise.all([
        client.settlement.findMany({ where: { provider: "PAYSTACK", providerSettlementId: { in: part } }, select: { schoolId: true, providerSettlementId: true } }),
        client.settlementHold.findMany({ where: { provider: "PAYSTACK", providerSettlementId: { in: part }, resolvedAt: null }, select: { providerSettlementId: true } }),
      ]);
      // Keyed by SCHOOL as well: a settlement id is unique per school, not across
      // the fleet, and any school's finance office can import a CSV naming a
      // PAYSTACK settlement id of its choosing. Keyed by the id alone, one school
      // could mark another's real settlement "already recorded" in advance, and
      // the pull would skip it for ever with nothing failed and nothing held.
      for (const x of r) recorded.add(recordedKey(x.schoolId, x.providerSettlementId));
      for (const x of h) held.add(x.providerSettlementId);
    }

    // A small pool: one school's slow or failing settlement does not hold up the rest.
    const queue = [...listed.settlements];
    const worker = async () => {
      for (let st = queue.shift(); st; st = queue.shift()) {
        try {
          await this.one(client, st, schoolOf, recorded, held, result, dry);
        } catch (err) {
          // One settlement's failure does not end the run — counted and named.
          result.failed++;
          this.logger.error(`settlement pull: ${st.id} could not be recorded — ${(err as Error).message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    if (trigger === "SCHEDULED" || dry || result.held || result.failed) {
      this.logger.log(`settlement pull: ${JSON.stringify(result)}`);
    }
    return result;
  }

  private async one(
    client: PrismaClient,
    st: PaystackSettlement,
    schoolOf: Map<string, string>,
    recorded: Set<string>,
    held: Set<string>,
    result: SettlementSyncResult,
    dry = false,
  ): Promise<void> {
    if (st.status.toLowerCase() !== "success") {
      result.notFinal++;
      return;
    }
    if (held.has(st.id)) {
      result.stillHeld++;
      return;
    }
    if (!st.subaccountCode) {
      result.platformAccount++;
      return;
    }
    const schoolId = schoolOf.get(st.subaccountCode) ?? null;
    if (!schoolId) {
      await this.hold(client, st, null, "UNKNOWN_SUBACCOUNT", { subaccountCode: st.subaccountCode }, result, dry);
      return;
    }
    // Recorded for the school it was PAID TO — never "by somebody".
    if (recorded.has(recordedKey(schoolId, st.id))) {
      result.alreadyRecorded++;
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
      await this.hold(client, st, schoolId, "MIXED_CURRENCY", { currency, otherCurrencies: [...new Set(otherCurrency.map((l) => l.currency))], lines: lines.length }, result, dry);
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
        dry,
      );
      return;
    }

    if (dry) {
      // The same facts and the same per-line rule the write uses, read-only in
      // the school's own tenant — so the preview is what the record WOULD say.
      const matchCounts = await this.db.runAsTenantReadOnly({ schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
        const facts = await settlementFacts(tx, lines.map((l) => l.reference));
        const seen = new Set<string>();
        const counts: Record<string, number> = {};
        for (const l of lines) {
          const m = matchLine(facts, { reference: l.reference, currency, amountMinor: l.amountMinor }, facts.settled.has(l.reference) || seen.has(l.reference));
          seen.add(l.reference);
          counts[m.status] = (counts[m.status] ?? 0) + 1;
        }
        return counts;
      });
      // One currency by now (a mixed settlement was held above); said here
      // rather than assumed, because these are sums of money.
      const same = lines.filter((l) => !l.currency || l.currency === currency);
      const gross = same.reduce((a, l) => a + l.amountMinor, 0);
      const net = same.reduce((a, l) => a + l.amountMinor - l.feeMinor, 0);
      result.recorded++;
      this.preview(result, {
        providerSettlementId: st.id,
        outcome: "RECORD",
        schoolId,
        currency,
        settledOn: st.settledOn,
        reportedTotalMinor: st.totalMinor,
        lines: lines.length,
        matchCounts,
        totalIs: st.totalMinor === null ? undefined : st.totalMinor === gross ? "GROSS" : st.totalMinor === net ? "NET" : "NEITHER",
      });
      return;
    }

    // Written in the SCHOOL's tenant transaction: RLS refuses any other school's row.
    let casesOpened = 0;
    try {
      await this.db.runAsTenant(
        { schoolId, userId: SYSTEM_ACTOR_ID },
        async (tx) => {
          const facts = await settlementFacts(tx, lines.map((l) => l.reference));
          const written = await recordSettlementInTx(tx, facts, new Set<string>(), SYSTEM_ACTOR_ID, {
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
              metadata: { provider: "PAYSTACK", providerSettlementId: st.id, lines: written.lines, matchCounts: written.counts, reportedTotalMinor: st.totalMinor, casesOpened: written.casesOpened, unsettledClosed: written.unsettledClosed },
            },
            tx,
          );
          casesOpened = written.casesOpened;
        },
        { timeoutMs: 60_000 },
      );
      result.recorded++;
      if (casesOpened > 0) await this.announceCases(schoolId, st.id, casesOpened);
    } catch (err) {
      // Two runs at once: the second meets the unique key. It is recorded.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        result.alreadyRecorded++;
        return;
      }
      throw err;
    }
  }

  /** Nobody watched the pull, so the people who work cases are told what it
   *  opened — one message per settlement, never one per case. Best-effort. */
  private async announceCases(schoolId: string, settlementId: string, n: number): Promise<void> {
    try {
      const ctx = { schoolId, userId: SYSTEM_ACTOR_ID };
      const ids = await this.db.runAsTenantReadOnly(ctx, (tx) => holdersOf(tx, FEES_PERMISSIONS.FEE_RECONCILE_MANAGE));
      await this.notifications.enqueueMany(ctx, ids, {
        type: "FINANCE_EXCEPTION",
        title: `${n} reconciliation case${n === 1 ? "" : "s"} from a Paystack settlement`,
        body: `Paystack settlement ${settlementId} has ${n} charge${n === 1 ? "" : "s"} our records do not explain. Open Fees → Reconciliation to give each one an owner.`,
        data: { providerSettlementId: settlementId, casesOpened: n },
      });
    } catch (err) {
      this.logger.error(`settlement pull: could not tell ${schoolId} about ${n} new case(s) — ${(err as Error).message}`);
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
    dry = false,
  ): Promise<void> {
    if (dry) {
      // Counted and named, never written: a held row is what the operator
      // console and the owners' alert act on, and a rehearsal must move neither.
      result.held++;
      this.preview(result, {
        providerSettlementId: st.id,
        outcome: "HOLD",
        holdReason: reason,
        schoolId,
        currency: st.currency,
        settledOn: st.settledOn,
        reportedTotalMinor: st.totalMinor,
        lines: typeof detail.lines === "number" ? detail.lines : undefined,
      });
      return;
    }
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

  private preview(result: SettlementSyncResult, p: SettlementPreview): void {
    if ((result.preview?.length ?? 0) < PREVIEW_CAP) result.preview?.push(p);
    else result.previewOmitted = (result.previewOmitted ?? 0) + 1;
  }

  // ---------------------------------------------------------------------------
  // The operator's view (platform permission; privileged reads)
  // ---------------------------------------------------------------------------

  @RunsPrivileged()
  async listHolds(opts: { open: boolean; page?: number }): Promise<SettlementHoldPageDto> {
    const page = opts.page ?? 1;
    const client = this.privileged.client;
    if (!client) return { items: [], total: 0, page, pageSize: HOLD_PAGE_SIZE };
    // Paged and COUNTED: resolved holds are kept for the record and only grow,
    // and an open backlog after an incident is exactly when every row matters.
    const where = opts.open ? { resolvedAt: null } : { resolvedAt: { not: null } };
    const [rows, total] = await Promise.all([
      client.settlementHold.findMany({
        where,
        orderBy: opts.open ? [{ createdAt: "asc" }, { id: "asc" }] : [{ resolvedAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * HOLD_PAGE_SIZE,
        take: HOLD_PAGE_SIZE,
      }),
      client.settlementHold.count({ where }),
    ]);
    const schools = await client.school.findMany({ where: { id: { in: rows.map((r) => r.paidToSchoolId).filter((x): x is string => Boolean(x)) } }, select: { id: true, name: true } });
    const nameOf = new Map(schools.map((s) => [s.id, s.name]));
    const items = rows.map((r) => ({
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
    return { items, total, page, pageSize: HOLD_PAGE_SIZE };
  }

  /** The cause is fixed (a subaccount re-mapped, a mis-filed charge explained):
   *  release the hold so the next pull tries the settlement again. */
  @RunsPrivileged()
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
