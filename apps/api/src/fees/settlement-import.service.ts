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
  matchSettlementLine,
  parseSettlementCsv,
  type SettlementDetailDto,
  type SettlementDto,
  type SettlementImportResultDto,
  type SettlementLineDto,
  type SettlementPageDto,
  type SettlementProvider,
} from "@sms/types";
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
/** 20,000 lines of the template is well under this. */
export const SETTLEMENT_FILE_MAX_BYTES = 3 * 1024 * 1024;
/** One file lands whole or not at all; a large one needs longer than 5s. */
const IMPORT_TIMEOUT_MS = 60_000;
const CHUNK = 1_000;

/** Statuses a later re-match may change. A clean match, ours-but-not-a-bill and
 *  a duplicate are settled facts. */
const REMATCHABLE = ["UNMATCHED", "NOT_POSTED", "AMOUNT_MISMATCH", "CURRENCY_MISMATCH"];

type LineIn = { reference: string; currency: string; amountMinor: number };
type Facts = {
  payments: Map<string, { id: string; status: string; kind: string; currency: string; amountMinor: number; chargedMinor: number | null }>;
  other: Set<string>;
  settled: Set<string>;
};

function chunks<T>(xs: T[], n = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

@Injectable()
export class SettlementImportService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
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

  /** Everything the rule needs, for a set of references, in a few batched reads.
   *  `excludeSettlementId`: lines of this settlement do not count as "settled
   *  elsewhere" (a re-match asks about its own lines). */
  private async facts(tx: TenantTx, refs: string[], excludeSettlementId?: string): Promise<Facts> {
    const payments: Facts["payments"] = new Map();
    const other = new Set<string>();
    const settled = new Set<string>();
    for (const part of chunks([...new Set(refs)])) {
      const [pays, credits, forms, prior] = await Promise.all([
        tx.payment.findMany({
          where: { reference: { in: part } },
          select: { id: true, reference: true, status: true, kind: true, amountMinor: true, invoice: { select: { currency: true } } },
        }),
        tx.studentCreditEntry.findMany({ where: { reference: { in: part } }, select: { reference: true } }),
        tx.admissionApplication.findMany({ where: { formFeeRef: { in: part } }, select: { formFeeRef: true } }),
        tx.settlementTransaction.findMany({
          where: { providerReference: { in: part }, matchStatus: { not: "DUPLICATE" }, ...(excludeSettlementId ? { settlementId: { not: excludeSettlementId } } : {}) },
          select: { providerReference: true },
        }),
      ]);
      const attempts = await tx.paymentAttempt.findMany({
        where: { reference: { in: part } },
        select: { reference: true, chargedMinor: true },
      });
      const charged = new Map(attempts.map((a) => [a.reference, a.chargedMinor]));
      // A reference can name a refund or a reversal too (CB-…, RFD-…); what a
      // provider SETTLED is money received, so prefer the payment received.
      for (const p of pays.sort((a, b) => (a.kind === "PAYMENT" ? -1 : 1) - (b.kind === "PAYMENT" ? -1 : 1))) {
        if (!p.reference || payments.has(p.reference)) continue;
        payments.set(p.reference, {
          id: p.id, status: p.status, kind: p.kind, currency: p.invoice.currency, amountMinor: p.amountMinor,
          chargedMinor: charged.get(p.reference) ?? null,
        });
      }
      for (const c of credits) if (c.reference) other.add(c.reference);
      for (const f of forms) if (f.formFeeRef) other.add(f.formFeeRef);
      for (const s of prior) settled.add(s.providerReference);
    }
    return { payments, other, settled };
  }

  private match(f: Facts, line: LineIn, alreadySettled: boolean) {
    const pay = f.payments.get(line.reference) ?? null;
    const m = matchSettlementLine({
      currency: line.currency,
      amountMinor: line.amountMinor,
      payment: pay,
      otherOfOurs: f.other.has(line.reference),
      alreadySettled,
    });
    return { ...m, paymentId: m.status === "DUPLICATE" || m.status === "UNMATCHED" || m.status === "OTHER" ? null : (pay?.id ?? null) };
  }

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
        const refs = fresh.flatMap((s) => s.lines.map((l) => l.reference));
        const f = await this.facts(tx, refs);
        const seenInFile = new Set<string>();
        const counts: Record<string, number> = {};
        let lines = 0;
        for (const s of fresh) {
          const gross = s.lines.reduce((n, l) => n + l.amountMinor, 0);
          const fee = s.lines.reduce((n, l) => n + l.feeMinor, 0);
          const row = await tx.settlement.create({
            data: {
              schoolId: p.schoolId,
              importId: imp.id,
              provider,
              providerSettlementId: s.providerSettlementId,
              settledOn: new Date(`${s.settledOn}T00:00:00.000Z`),
              currency: s.currency,
              grossMinor: gross,
              feeMinor: fee,
              netMinor: gross - fee,
              source: "CSV",
            },
          });
          const data = s.lines.map((l) => {
            const m = this.match(f, { ...l, currency: s.currency }, f.settled.has(l.reference) || seenInFile.has(l.reference));
            seenInFile.add(l.reference);
            counts[m.status] = (counts[m.status] ?? 0) + 1;
            return {
              schoolId: p.schoolId,
              settlementId: row.id,
              providerReference: l.reference,
              currency: s.currency,
              amountMinor: l.amountMinor,
              feeMinor: l.feeMinor,
              netMinor: l.amountMinor - l.feeMinor,
              matchStatus: m.status,
              matchedPaymentId: m.paymentId,
              expectedMinor: m.expectedMinor,
            };
          });
          for (const part of chunks(data)) await tx.settlementTransaction.createMany({ data: part });
          lines += data.length;
        }
        await this.audit.record(
          {
            actorId: p.userId,
            action: "fee.settlement.import",
            entity: "settlement_import",
            entityId: imp.id,
            schoolId: p.schoolId,
            metadata: { provider, importHash, fileName, settlementsCreated: fresh.length, settlementsSkipped: [...held], lines, matchCounts: counts },
          },
          tx,
        );
        return { importId: imp.id, skipped: [...held], lines, counts, created: fresh.length };
      },
      { timeoutMs: IMPORT_TIMEOUT_MS },
    );
    return {
      importId: outcome.importId,
      alreadyImported: false,
      settlementsCreated: outcome.created,
      settlementsSkipped: outcome.skipped,
      linesImported: outcome.lines,
      matchCounts: outcome.counts,
      errors: [],
    };
  }

  /** What an earlier import did — for the same file sent again. */
  private async summaryOf(p: Principal, importId: string, alreadyImported: boolean): Promise<SettlementImportResultDto> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const imp = await tx.settlementImport.findFirst({ where: { id: importId }, select: { id: true, settlementsCreated: true } });
      const grouped = await tx.settlementTransaction.groupBy({ by: ["matchStatus"], where: { settlement: { importId } }, _count: { _all: true } });
      return {
        importId,
        alreadyImported,
        settlementsCreated: imp?.settlementsCreated ?? 0,
        settlementsSkipped: [],
        linesImported: grouped.reduce((n, g) => n + g._count._all, 0),
        matchCounts: Object.fromEntries(grouped.map((g) => [g.matchStatus, g._count._all])),
        errors: [],
      };
    });
  }

  /** Match a settlement's unsettled lines again — after the ledger has moved. */
  async rematch(p: Principal, settlementId: string): Promise<{ rematched: number; changed: number; matchCounts: Record<string, number> }> {
    this.assertFinance(p);
    return this.db.runAsTenant(
      this.ctx(p),
      async (tx) => {
        const s = await tx.settlement.findFirst({ where: { id: settlementId }, select: { id: true } });
        if (!s) throw new NotFoundException("Settlement not found");
        const lines = await tx.settlementTransaction.findMany({
          where: { settlementId, matchStatus: { in: REMATCHABLE } },
          select: { id: true, providerReference: true, currency: true, amountMinor: true, matchStatus: true, matchedPaymentId: true, expectedMinor: true },
        });
        const f = await this.facts(tx, lines.map((l) => l.providerReference), settlementId);
        let changed = 0;
        for (const l of lines) {
          // A re-match never invents a duplicate: it asks only whether the
          // ledger now explains the line.
          const m = this.match(f, { reference: l.providerReference, currency: l.currency, amountMinor: l.amountMinor }, false);
          if (m.status === l.matchStatus && m.paymentId === l.matchedPaymentId && m.expectedMinor === l.expectedMinor) continue;
          await tx.settlementTransaction.update({
            where: { id: l.id },
            data: { matchStatus: m.status, matchedPaymentId: m.paymentId, expectedMinor: m.expectedMinor, matchedAt: new Date() },
          });
          changed++;
        }
        const grouped = await tx.settlementTransaction.groupBy({ by: ["matchStatus"], where: { settlementId }, _count: { _all: true } });
        const matchCounts = Object.fromEntries(grouped.map((g) => [g.matchStatus, g._count._all]));
        await this.audit.record(
          { actorId: p.userId, action: "fee.settlement.rematch", entity: "settlement", entityId: settlementId, schoolId: p.schoolId, metadata: { rematched: lines.length, changed, matchCounts } },
          tx,
        );
        return { rematched: lines.length, changed, matchCounts };
      },
      { timeoutMs: IMPORT_TIMEOUT_MS },
    );
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /** Every settlement, newest SETTLED first — a record, paged and counted. */
  async list(p: Principal, opts: { page?: number }): Promise<SettlementPageDto> {
    this.assertFinance(p);
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const [rows, total, all] = await Promise.all([
        tx.settlement.findMany({
          orderBy: [{ settledOn: "desc" }, { id: "desc" }],
          skip: (page - 1) * PAGE_SIZE,
          take: PAGE_SIZE,
          include: { import: { select: { importedById: true } } },
        }),
        tx.settlement.count(),
        tx.settlementTransaction.groupBy({ by: ["matchStatus"], _count: { _all: true } }),
      ]);
      const items = await this.toDtos(tx, rows);
      const lineCounts: Record<string, number> = Object.fromEntries(SETTLEMENT_MATCH_STATUSES.map((s) => [s, 0]));
      for (const g of all) lineCounts[g.matchStatus] = g._count._all;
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
      const pupils = await tx.user.findMany({ where: { id: { in: [...new Set(pays.map((x) => x.invoice.studentId))] } }, select: { id: true, name: true } });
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
        };
      });
      return { settlement: (await this.toDtos(tx, [s]))[0], lines, total, page, pageSize: PAGE_SIZE };
    });
  }

  private async toDtos(
    tx: TenantTx,
    rows: Array<{
      id: string; provider: string; providerSettlementId: string; settledOn: Date; currency: string; grossMinor: number; feeMinor: number;
      netMinor: number; source: string; createdAt: Date; import: { importedById: string } | null;
    }>,
  ): Promise<SettlementDto[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const [grouped, people] = await Promise.all([
      tx.settlementTransaction.groupBy({ by: ["settlementId", "matchStatus"], where: { settlementId: { in: ids } }, _count: { _all: true } }),
      tx.user.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.import?.importedById).filter((x): x is string => Boolean(x)))] } }, select: { id: true, name: true } }),
    ]);
    const nameOf = new Map(people.map((u) => [u.id, u.name]));
    return rows.map((r) => {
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
        createdAt: r.createdAt,
      };
    });
  }
}
