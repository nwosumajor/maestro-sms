// =============================================================================
// Settlements — import and matching (finance stage 7c)
// =============================================================================
// What the providers actually paid into the school's bank, recorded and
// compared with the ledger. A settlement file in the platform's template (see
// SETTLEMENT_CSV_TEMPLATE) is:
//   - read by the ONE parser (`parseSettlementCsv`, shared with the browser),
//     and imported NOT AT ALL if any line is wrong — a settlement half-read is
//     a total that is wrong in a way nobody can see;
//   - idempotent on its SHA-256: the same file again is the first import;
//   - idempotent per settlement: one the school already holds (same provider
//     and provider id) is skipped and NAMED, never doubled;
//   - written in ONE transaction, so a failure leaves nothing to half-trust.
// Every line is matched by the ONE rule (`matchSettlementLine`) against what we
// recorded under its reference — payment, what the gateway was asked to charge,
// credit purchase, admission form fee, and whether another settlement already
// covered it. A line that does not match can be matched again later (a payment
// the reconciliation sweep posts afterwards); the provider's figures never move.
//
// Finance read scope only (404 otherwise). Reading changes nothing; importing
// changes no money — it records what a provider says and what the ledger says.
// =============================================================================

import { createHash } from "node:crypto";
import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import {
  SETTLEMENT_MATCH_STATUSES,
  SETTLEMENT_PROVIDERS,
  inFinanceReadScope,
  parseSettlementCsv,
  type SettlementDetailDto,
  type SettlementDto,
  type SettlementImportResultDto,
  type SettlementLineDto,
  type SettlementPageDto,
  type SettlementProvider,
  type UnsettledPaymentPageDto,
} from "@sms/types";
import { Prisma } from "@sms/db";
import { ReconciliationCaseService } from "./reconciliation-case.service";
import { matchLine, recordSettlementInTx, settlementFacts } from "./settlement-record";
import { closeLineCasesInTx, closeUnsettledCasesInTx, isExceptionStatus, openLineCasesInTx } from "./reconciliation-case-record";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";

const PAGE_SIZE = 50;
/** A provider pays in days, not hours: a card payment is "not yet settled" once
 *  older than this. Paystack's usual is the next working day; a week of
 *  weekends and holidays fits inside it. */
export const UNSETTLED_GRACE_DAYS = 5;
/** The live view checks the last 90 days: it is about money that should have
 *  ARRIVED by now. Read over a school's whole history it was a scan growing
 *  with the school's age (1.48 s at ten years); bounded, the worst window is a
 *  term's card payments (43 ms). An older gap is a standing exception — the
 *  reconciliation cases (stage 7d) are where it is kept. */
export const UNSETTLED_WINDOW_DAYS = 90;
/** 20,000 lines of the template is well under this. */
export const SETTLEMENT_FILE_MAX_BYTES = 3 * 1024 * 1024;
/** One file lands whole or not at all; a large one needs longer than 5s. */
const IMPORT_TIMEOUT_MS = 60_000;

/** Statuses a later re-match may change. A clean match, ours-but-not-a-bill and
 *  a duplicate are settled facts. */
const REMATCHABLE = ["UNMATCHED", "NOT_POSTED", "AMOUNT_MISMATCH", "CURRENCY_MISMATCH"];


@Injectable()
export class SettlementImportService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    // A file's word on "not yet settled" payments goes to a second fee approver.
    private readonly cases: ReconciliationCaseService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** SECURITY: 404, not 403 — a settlement names pupils and what they paid. */
  private assertFinance(p: Principal): void {
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException("Not found");
  }

  // ---------------------------------------------------------------------------
  // Matching — facts gathered in batches, the rule applied per line
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Import
  // ---------------------------------------------------------------------------

  async importCsv(p: Principal, input: { provider: string; fileName?: string; content: string }): Promise<SettlementImportResultDto> {
    this.assertFinance(p);
    if (!(SETTLEMENT_PROVIDERS as readonly string[]).includes(input.provider)) {
      throw new BadRequestException(`provider must be one of ${SETTLEMENT_PROVIDERS.join(", ")}`);
    }
    const provider = input.provider as SettlementProvider;
    const content = input.content ?? "";
    if (Buffer.byteLength(content, "utf8") > SETTLEMENT_FILE_MAX_BYTES) throw new BadRequestException("The file is larger than 3 MB — split it.");
    const parsed = parseSettlementCsv(content);
    if (parsed.errors.length) {
      // Imported NOT AT ALL, and every problem named with its line.
      throw new BadRequestException({ message: `Nothing was imported — ${parsed.errors.length} line(s) need fixing first.`, errors: parsed.errors.slice(0, 200) });
    }
    if (parsed.settlements.length === 0) throw new BadRequestException("The file has no settlement lines.");
    const importHash = createHash("sha256").update(content, "utf8").digest("hex");
    const fileName = (input.fileName ?? "").trim().slice(0, 200) || null;

    const prior = await this.db.runAsTenantReadOnly(this.ctx(p), (tx) => tx.settlementImport.findFirst({ where: { importHash }, select: { id: true } }));
    if (prior) return this.summaryOf(p, prior.id, true);

    const outcome = await this.db.runAsTenant(
      this.ctx(p),
      async (tx) => {
        const existing = await tx.settlement.findMany({
          where: { provider, providerSettlementId: { in: parsed.settlements.map((s) => s.providerSettlementId) } },
          select: { providerSettlementId: true },
        });
        const held = new Set(existing.map((e) => e.providerSettlementId));
        const fresh = parsed.settlements.filter((s) => !held.has(s.providerSettlementId));
        const imp = await tx.settlementImport.create({
          data: {
            schoolId: p.schoolId,
            provider,
            source: "CSV",
            importHash,
            fileName,
            rowCount: parsed.settlements.reduce((n, s) => n + s.lines.length, 0),
            settlementsCreated: fresh.length,
            importedById: p.userId,
          },
        });
        const facts = await settlementFacts(tx, fresh.flatMap((s) => s.lines.map((l) => l.reference)));
        const seenInFile = new Set<string>();
        const counts: Record<string, number> = {};
        let lines = 0;
        let casesOpened = 0;
        let unsettledClosed = 0;
        const awaiting: string[] = [];
        let firstSettlementId: string | null = null;
        for (const s of fresh) {
          const written = await recordSettlementInTx(tx, facts, seenInFile, p.userId, {
            schoolId: p.schoolId,
            importId: imp.id,
            provider,
            providerSettlementId: s.providerSettlementId,
            settledOn: s.settledOn,
            currency: s.currency,
            source: "CSV",
            providerStatus: null,
            reportedTotalMinor: null,
            lines: s.lines,
          });
          for (const [k, v] of Object.entries(written.counts)) counts[k] = (counts[k] ?? 0) + v;
          lines += written.lines;
          casesOpened += written.casesOpened;
          unsettledClosed += written.unsettledClosed;
          awaiting.push(...written.unsettledAwaiting);
          firstSettlementId ??= written.settlementId;
        }
        await this.audit.record(
          {
            actorId: p.userId,
            action: "fee.settlement.import",
            entity: "settlement_import",
            entityId: imp.id,
            schoolId: p.schoolId,
            metadata: { provider, importHash, fileName, settlementsCreated: fresh.length, settlementsSkipped: [...held], lines, matchCounts: counts, casesOpened, unsettledClosed },
          },
          tx,
        );
        return { importId: imp.id, skipped: [...held], lines, counts, created: fresh.length, casesOpened, awaiting, firstSettlementId };
      },
      { timeoutMs: IMPORT_TIMEOUT_MS },
    );
    // AFTER the import commits: the file is recorded whatever the approver says.
    const confirm = outcome.awaiting.length && outcome.firstSettlementId
      ? await this.cases.requestSettlementConfirmation(p, { settlementId: outcome.firstSettlementId, caseIds: outcome.awaiting, source: fileName ?? "imported file" })
      : { awaiting: 0, requestId: null, reason: null };
    return {
      awaitingConfirmation: confirm.awaiting,
      confirmationNote: confirm.reason ?? (confirm.awaiting > 0
        ? `${confirm.awaiting} not-yet-settled payment(s) this file covers stay open until a different fee approver confirms the file (under Approvals).`
        : null),
      importId: outcome.importId,
      alreadyImported: false,
      settlementsCreated: outcome.created,
      settlementsSkipped: outcome.skipped,
      linesImported: outcome.lines,
      matchCounts: outcome.counts,
      casesOpened: outcome.casesOpened,
      errors: [],
    };
  }

  /** What an earlier import did — for the same file sent again. */
  private async summaryOf(p: Principal, importId: string, alreadyImported: boolean): Promise<SettlementImportResultDto> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const imp = await tx.settlementImport.findFirst({ where: { id: importId }, select: { id: true, settlementsCreated: true } });
      const [grouped, cases] = await Promise.all([
        tx.settlementTransaction.groupBy({ by: ["matchStatus"], where: { settlement: { importId } }, _count: { _all: true } }),
        tx.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM reconciliation_case c
            JOIN settlement_transaction t ON t.id = c."settlementTransactionId"
            JOIN settlement s ON s.id = t."settlementId"
           WHERE s."importId" = ${importId}::uuid`,
      ]);
      return {
        importId,
        alreadyImported,
        settlementsCreated: imp?.settlementsCreated ?? 0,
        settlementsSkipped: [],
        linesImported: grouped.reduce((n, g) => n + g._count._all, 0),
        matchCounts: Object.fromEntries(grouped.map((g) => [g.matchStatus, g._count._all])),
        casesOpened: cases[0]?.n ?? 0,
        awaitingConfirmation: 0,
        confirmationNote: null,
        errors: [],
      };
    });
  }

  /** Match a settlement's unsettled lines again — after the ledger has moved. */
  async rematch(p: Principal, settlementId: string): Promise<{ rematched: number; changed: number; matchCounts: Record<string, number>; casesOpened: number; casesClosed: number; awaitingConfirmation: number }> {
    this.assertFinance(p);
    let awaiting: string[] = [];
    const done = await this.db.runAsTenant(
      this.ctx(p),
      async (tx) => {
        // Serialised: two re-matches of one settlement at once would each close
        // and open the same cases. The second waits, then finds nothing changed.
        // An ADVISORY lock — a settlement is append-only, so the app role holds
        // no UPDATE on it and FOR UPDATE is refused.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"settlement_rematch:" + settlementId}))`;
        const s = await tx.settlement.findFirst({ where: { id: settlementId }, select: { id: true, source: true } });
        if (!s) throw new NotFoundException("Settlement not found");
        const lines = await tx.settlementTransaction.findMany({
          where: { settlementId, matchStatus: { in: REMATCHABLE } },
          select: { id: true, providerReference: true, currency: true, amountMinor: true, matchStatus: true, matchedPaymentId: true, expectedMinor: true },
        });
        const f = await settlementFacts(tx, lines.map((l) => l.providerReference), settlementId);
        const changes: Array<{ id: string; status: string; paymentId: string | null; expectedMinor: number | null }> = [];
        for (const l of lines) {
          // A re-match never invents a duplicate: it asks only whether the
          // ledger now explains the line.
          const m = matchLine(f, { reference: l.providerReference, currency: l.currency, amountMinor: l.amountMinor }, false);
          if (m.status === l.matchStatus && m.paymentId === l.matchedPaymentId && m.expectedMinor === l.expectedMinor) continue;
          changes.push({ id: l.id, status: m.status, paymentId: m.paymentId, expectedMinor: m.expectedMinor });
        }
        // SET-BASED, a thousand lines a statement — never one UPDATE per line
        // inside the transaction (a large settlement re-matched after a backlog
        // cleared could be thousands of round trips).
        for (let i = 0; i < changes.length; i += 1_000) {
          const values = Prisma.join(
            changes.slice(i, i + 1_000).map((c) => Prisma.sql`(${c.id}::uuid, ${c.status}, ${c.paymentId}::uuid, ${c.expectedMinor}::int)`),
          );
          await tx.$executeRaw`
            UPDATE settlement_transaction t
               SET "matchStatus" = v.status, "matchedPaymentId" = v.pid, "expectedMinor" = v.exp, "matchedAt" = now()
              FROM (VALUES ${values}) AS v(id, status, pid, exp)
             WHERE t.id = v.id`;
        }
        const changed = changes.length;

        // The reconciliation follows the lines (stage 7d). A line the ledger now
        // explains closes its case; a line with a DIFFERENT problem closes its
        // case and opens one naming the new problem (a case's figures never
        // change). Lines recorded before cases existed were given theirs by
        // migration 20270620000000, so no re-match has to look for them.
        const nowExplained = changes.filter((c) => !isExceptionStatus(c.status)).map((c) => c.id);
        const nowDifferent = changes.filter((c) => isExceptionStatus(c.status)).map((c) => c.id);
        let casesClosed = await closeLineCasesInTx(tx, nowExplained, "MATCHED", p.userId, "The ledger explains this charge now (matched again).");
        casesClosed += await closeLineCasesInTx(tx, nowDifferent, "SUPERSEDED", p.userId, "Matched again: the charge has a different problem now, named in a new case.");
        const unsettled = await closeUnsettledCasesInTx(
          tx,
          changes.filter((c) => c.status === "MATCHED" && c.paymentId).map((c) => c.paymentId as string),
          p.userId,
          "Matched again: a settlement now covers this payment.",
          s.source === "API" ? "API" : "CSV",
        );
        casesClosed += unsettled.closed;
        awaiting = unsettled.awaitingConfirmation;
        const fresh = nowDifferent.length === 0 ? [] : await tx.settlementTransaction.findMany({
          where: { id: { in: nowDifferent } },
          select: { id: true, matchStatus: true, providerReference: true, currency: true, amountMinor: true, expectedMinor: true, matchedPaymentId: true },
        });
        const casesOpened = await openLineCasesInTx(tx, p.schoolId, fresh, null);

        const grouped = await tx.settlementTransaction.groupBy({ by: ["matchStatus"], where: { settlementId }, _count: { _all: true } });
        const matchCounts = Object.fromEntries(grouped.map((g) => [g.matchStatus, g._count._all]));
        await this.audit.record(
          { actorId: p.userId, action: "fee.settlement.rematch", entity: "settlement", entityId: settlementId, schoolId: p.schoolId, metadata: { rematched: lines.length, changed, matchCounts, casesOpened, casesClosed } },
          tx,
        );
        return { rematched: lines.length, changed, matchCounts, casesOpened, casesClosed };
      },
      { timeoutMs: IMPORT_TIMEOUT_MS },
    );
    const confirm = awaiting.length
      ? await this.cases.requestSettlementConfirmation(p, { settlementId, caseIds: awaiting, source: "re-matched file" })
      : { awaiting: 0 };
    return { ...done, awaitingConfirmation: confirm.awaiting };
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /** Every settlement, newest SETTLED first — a record, paged and counted. */
  async list(p: Principal, opts: { page?: number }): Promise<SettlementPageDto> {
    this.assertFinance(p);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const [rows, total, lines, exceptions] = await Promise.all([
        tx.settlement.findMany({
          orderBy: [{ settledOn: "desc" }, { id: "desc" }],
          skip: (page - 1) * PAGE_SIZE,
          take: PAGE_SIZE,
          include: { import: { select: { importedById: true } } },
        }),
        tx.settlement.count(),
        // BOUNDED, not a count of every line ever settled: each settlement
        // carries its line count; only the EXCEPTIONS are counted, on a partial
        // index that holds only them — with the LITERAL 'MATCHED', which a bound
        // parameter could not prove to the planner. Matched is the rest.
        tx.settlement.aggregate({ _sum: { lineCount: true } }),
        tx.$queryRaw<Array<{ matchStatus: string; n: number }>>`
          SELECT "matchStatus", count(*)::int AS n FROM settlement_transaction WHERE "matchStatus" <> 'MATCHED' GROUP BY "matchStatus"`,
      ]);
      const items = await this.toDtos(tx, rows);
      const lineCounts: Record<string, number> = Object.fromEntries(SETTLEMENT_MATCH_STATUSES.map((s) => [s, 0]));
      for (const g of exceptions) lineCounts[g.matchStatus] = g.n;
      lineCounts.MATCHED = (lines._sum.lineCount ?? 0) - exceptions.reduce((n, g) => n + g.n, 0);
      return { items, total, page, pageSize: PAGE_SIZE, lineCounts };
    });
  }

  /** One settlement and its lines — filtered by match status, paged. */
  async detail(p: Principal, settlementId: string, opts: { status?: string; page?: number }): Promise<SettlementDetailDto> {
    this.assertFinance(p);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const s = await tx.settlement.findFirst({ where: { id: settlementId }, include: { import: { select: { importedById: true } } } });
      if (!s) throw new NotFoundException("Settlement not found");
      const where = { settlementId, ...(opts.status ? { matchStatus: opts.status } : {}) };
      const [rows, total] = await Promise.all([
        tx.settlementTransaction.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
        tx.settlementTransaction.count({ where }),
      ]);
      // ONE read for the payments' invoices and pupils, never one per line.
      const pays = await tx.payment.findMany({
        where: { id: { in: rows.map((r) => r.matchedPaymentId).filter((x): x is string => Boolean(x)) } },
        select: { id: true, invoice: { select: { reference: true, studentId: true } } },
      });
      const [pupils, caseRows] = await Promise.all([
        tx.user.findMany({ where: { id: { in: [...new Set(pays.map((x) => x.invoice.studentId))] } }, select: { id: true, name: true } }),
        // The page's cases, in one read: newest first, so a line's live case
        // (there is at most one) or else its latest comes first.
        tx.reconciliationCase.findMany({
          where: { settlementTransactionId: { in: rows.map((r) => r.id) } },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          select: { id: true, number: true, status: true, settlementTransactionId: true },
        }),
      ]);
      const caseOf = new Map<string, { id: string; number: string; status: string }>();
      for (const c of caseRows) {
        const key = c.settlementTransactionId as string;
        const had = caseOf.get(key);
        if (!had || (!["OPEN", "ASSIGNED"].includes(had.status) && ["OPEN", "ASSIGNED"].includes(c.status))) caseOf.set(key, c);
      }
      const payOf = new Map(pays.map((x) => [x.id, x.invoice]));
      const nameOf = new Map(pupils.map((u) => [u.id, u.name]));
      const lines: SettlementLineDto[] = rows.map((r) => {
        const inv = r.matchedPaymentId ? payOf.get(r.matchedPaymentId) : undefined;
        return {
          id: r.id,
          providerReference: r.providerReference,
          amountMinor: r.amountMinor,
          feeMinor: r.feeMinor,
          netMinor: r.netMinor,
          matchStatus: r.matchStatus,
          expectedMinor: r.expectedMinor,
          differenceMinor: r.expectedMinor !== null && r.expectedMinor !== r.amountMinor ? r.expectedMinor - r.amountMinor : null,
          paymentId: r.matchedPaymentId,
          invoiceReference: inv?.reference ?? null,
          studentName: inv ? (nameOf.get(inv.studentId) ?? null) : null,
          caseId: caseOf.get(r.id)?.id ?? null,
          caseNumber: caseOf.get(r.id)?.number ?? null,
          caseStatus: caseOf.get(r.id)?.status ?? null,
        };
      });
      return { settlement: (await this.toDtos(tx, [s]))[0], lines, total, page, pageSize: PAGE_SIZE };
    });
  }

  /**
   * Card payments the provider has NOT been seen to settle — the other half of
   * reconciliation: a settlement proves money arrived; this finds money that
   * should have and did not.
   *
   * Only once the school's settlements are PULLED (before that, every card
   * payment would look unsettled, which says nothing), only Paystack card
   * charges (the provider pulled), only payments that settle to the school's
   * own bank (not `settledToPlatform`), only from the first pulled settlement's
   * day on, and only once older than the grace a provider takes to pay.
   * Oldest first, counted — an unsettled payment is an old one.
   */
  async unsettled(p: Principal, opts: { page?: number }): Promise<UnsettledPaymentPageDto> {
    this.assertFinance(p);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const first = await tx.settlement.aggregate({ where: { source: "API", provider: "PAYSTACK" }, _min: { settledOn: true } });
      const firstPulled = first._min.settledOn;
      const base = { active: false, since: null, graceDays: UNSETTLED_GRACE_DAYS, windowDays: UNSETTLED_WINDOW_DAYS, items: [], total: 0, page, pageSize: PAGE_SIZE };
      if (!firstPulled) return base;
      // The later of: the first pulled settlement's day, and 90 days ago.
      const windowStart = new Date(Date.now() - UNSETTLED_WINDOW_DAYS * 86_400_000);
      const since = firstPulled > windowStart ? firstPulled : windowStart;
      const cutoff = new Date(Date.now() - UNSETTLED_GRACE_DAYS * 86_400_000);
      const where = Prisma.sql`
        p.kind = 'PAYMENT' AND p.status = 'POSTED' AND p.method = 'CARD' AND p.manual = false AND p."settledToPlatform" = false
        AND p."paidAt" >= ${since} AND p."paidAt" < ${cutoff}
        AND EXISTS (SELECT 1 FROM payment_attempt a WHERE a."paymentId" = p.id AND a.provider = 'PAYSTACK')
        AND NOT EXISTS (SELECT 1 FROM settlement_transaction t WHERE t."matchedPaymentId" = p.id)`;
      const [rows, counted] = await Promise.all([
        tx.$queryRaw<Array<{ id: string; reference: string | null; amountMinor: number; currency: string; paidAt: Date; invoiceReference: string; studentName: string; caseId: string | null; caseNumber: string | null }>>`
          SELECT p.id, p.reference, p."amountMinor", i.currency, p."paidAt", i.reference AS "invoiceReference", u.name AS "studentName",
                 c.id AS "caseId", c.number AS "caseNumber"
            FROM payment p JOIN invoice i ON i.id = p."invoiceId" JOIN "user" u ON u.id = i."studentId"
            -- At most one: a payment's live UNSETTLED case is a partial unique index.
            LEFT JOIN reconciliation_case c ON c."paymentId" = p.id AND c.type = 'UNSETTLED' AND c.status IN ('OPEN', 'ASSIGNED')
           WHERE ${where}
           ORDER BY p."paidAt" ASC, p.id ASC
           LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
        tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM payment p WHERE ${where}`,
      ]);
      return {
        ...base,
        active: true,
        since,
        items: rows.map((r) => ({ paymentId: r.id, reference: r.reference, amountMinor: r.amountMinor, currency: r.currency, paidAt: r.paidAt, invoiceReference: r.invoiceReference, studentName: r.studentName, caseId: r.caseId, caseNumber: r.caseNumber })),
        total: counted[0]?.n ?? 0,
      };
    });
  }

  private async toDtos(
    tx: TenantTx,
    rows: Array<{
      id: string; provider: string; providerSettlementId: string; settledOn: Date; currency: string; grossMinor: bigint; feeMinor: bigint;
      netMinor: bigint; source: string; createdAt: Date; import: { importedById: string } | null; reportedTotalMinor: bigint | null;
    }>,
  ): Promise<SettlementDto[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const [grouped, people] = await Promise.all([
      tx.settlementTransaction.groupBy({ by: ["settlementId", "matchStatus"], where: { settlementId: { in: ids } }, _count: { _all: true } }),
      tx.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.import?.importedById).filter((x): x is string => Boolean(x)))] } }, select: { id: true, name: true } }),
    ]);
    const nameOf = new Map(people.map((u) => [u.id, u.name]));
    return rows.map((raw) => {
      // bigint in the database (a day's total can pass int4); a number on the
      // wire, exact to 2^53 — far past any settlement.
      const r = {
        ...raw,
        grossMinor: Number(raw.grossMinor),
        feeMinor: Number(raw.feeMinor),
        netMinor: Number(raw.netMinor),
        reportedTotalMinor: raw.reportedTotalMinor === null ? null : Number(raw.reportedTotalMinor),
      };
      const counts: Record<string, number> = {};
      for (const g of grouped) if (g.settlementId === r.id) counts[g.matchStatus] = g._count._all;
      return {
        id: r.id,
        provider: r.provider,
        providerSettlementId: r.providerSettlementId,
        settledOn: r.settledOn,
        currency: r.currency,
        grossMinor: r.grossMinor,
        feeMinor: r.feeMinor,
        netMinor: r.netMinor,
        source: r.source,
        lineCount: Object.values(counts).reduce((n, c) => n + c, 0),
        matchCounts: counts,
        importedByName: r.import ? (nameOf.get(r.import.importedById) ?? null) : null,
        reportedTotalMinor: r.reportedTotalMinor,
        // Whether the provider's own total is the gross or the net of its lines
        // is exactly what a sandbox pull must confirm — so agreeing with EITHER
        // is agreement, and agreeing with neither is shown, not resolved.
        totalsAgree: r.reportedTotalMinor === null ? null : r.reportedTotalMinor === r.grossMinor || r.reportedTotalMinor === r.netMinor,
        createdAt: r.createdAt,
      };
    });
  }
}
