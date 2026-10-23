// =============================================================================
// The finance reports (plan §12, stage 8d)
// =============================================================================
// Eight reports, ONE engine. Each report is a single SQL source of rows; the
// page on screen, the totals and the CSV export are all read FROM that source,
// so an export cannot disagree with the screen for the same filter, and a total
// is an aggregate over the whole filter — never a sum of the page shown.
//
//   PERIOD   [from, to] are days of the SCHOOL's calendar, turned into instants
//            at the school's own midnights.
//   MONEY    every money column sits beside its row's currency, and totals are
//            per currency: nothing is ever added across currencies.
//   SCOPE    billing-wide readers only (the finance read scope) — a report is
//            school-wide by nature, and a family reads its own statement.
// =============================================================================

import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import {
  FINANCE_REPORT_EXPORT_MAX,
  currencyDecimals,
  financeReport,
  toMajor,
  inFinanceReadScope,
  isIsoDay,
  resolveRegion,
  schoolDateString,
  schoolMidnight,
  type FinanceReportDef,
  type FinanceReportPageDto,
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
import { csvCell } from "../common/csv";

const PAGE_SIZE = 100;
/**
 * Reports whose ROWS ARE ALREADY TOTALS — one per class, method, category or
 * kind. There are only ever dozens, so they are read ONCE and paged, counted
 * and totalled from that read: exact (the rows are the whole set of groups),
 * and one pass over the period instead of three (a year of payments: 412 ms).
 */
const GROUPED = new Set(["outstanding-by-class", "payment-methods", "discounts-waivers", "fee-category-performance"]);
/** A grouped report with more groups than this is a fault, not a report. */
const GROUP_CAP = 5_000;
const EXPORT_CHUNK = 2_000;

type Ctx = { from: Date; to: Date; today: string; termId: string | null };
type Row = Record<string, string | number | null>;

/**
 * "Issued in the period": the issue time, or for a bill recorded before issue
 * times existed its creation time. Written as plain column comparisons, NOT as
 * COALESCE(...): under RLS a predicate Postgres cannot prove leakproof is
 * applied after the policy and cannot use an index — COALESCE scanned every
 * bill the school ever issued (see migration 20270623000000).
 */
function issuedIn(alias: string, c: Ctx): Prisma.Sql {
  const a = Prisma.raw(alias);
  return Prisma.sql`((${a}."issuedAt" IS NOT NULL AND ${a}."issuedAt" >= ${c.from}::timestamp AND ${a}."issuedAt" < ${c.to}::timestamp)
    OR (${a}."issuedAt" IS NULL AND ${a}."createdAt" >= ${c.from}::timestamp AND ${a}."createdAt" < ${c.to}::timestamp))`;
}

/** Each report's rows, as one SQL source. The engine pages, counts and totals it. */
function sourceOf(key: string, c: Ctx): { sql: Prisma.Sql; order: Prisma.Sql } {
  // A pupil's current class: their ACTIVE enrolment, the first by name when
  // there are several — one rule for every report that names a class.
  const classOf = (studentCol: Prisma.Sql) => Prisma.sql`COALESCE((
      SELECT cl.name FROM enrollment e JOIN class cl ON cl.id = e."classId"
       WHERE e."studentId" = ${studentCol} AND e.status = 'ACTIVE' ORDER BY cl.name, cl.id LIMIT 1), 'No class')`;
  // Fragments built HERE, not inline: a template nested inside a report's SQL
  // hides that SQL from the gates that read it (money-total, filters).
  const invClass = classOf(Prisma.sql`inv."studentId"`);
  const owingClass = classOf(Prisma.sql`x."studentId"`);
  const creditClass = classOf(Prisma.sql`b."studentId"`);
  const termFilter = c.termId ? Prisma.sql`AND i."termId" = ${c.termId}::uuid` : Prisma.empty;
  const issuedI = issuedIn("i", c);
  switch (key) {
    case "invoice-register":
      return {
        sql: Prisma.sql`
          WITH inv AS (
            SELECT i.id, i.reference, i."studentId", i.currency, i."totalMinor", i."dueDate", i.status,
                   COALESCE(i."issuedAt", i."createdAt") AS issued
              FROM invoice i
             WHERE i.status <> 'DRAFT' AND ${issuedI}
          ), paid AS (
            SELECT a."invoiceId", SUM(a."amountMinor")::float8 AS paid FROM payment_allocation a WHERE a."invoiceId" IN (SELECT id FROM inv) GROUP BY 1
          )
          SELECT inv.id AS "rowId", inv.issued AS "sortAt", to_char(inv.issued, 'YYYY-MM-DD') AS "issuedOn", inv.reference, u.name AS pupil,
                 ${invClass} AS "className",
                 to_char(inv."dueDate", 'YYYY-MM-DD') AS "dueOn", inv.status, inv.currency,
                 inv."totalMinor"::float8 AS "totalMinor", COALESCE(p.paid, 0) AS "paidMinor",
                 CASE WHEN inv.status = 'CANCELLED' THEN 0 ELSE GREATEST(0, inv."totalMinor" - COALESCE(p.paid, 0)) END AS "outstandingMinor"
            FROM inv JOIN "user" u ON u.id = inv."studentId" LEFT JOIN paid p ON p."invoiceId" = inv.id`,
        order: Prisma.sql`"sortAt", reference, "rowId"`,
      };
    case "outstanding-by-class":
      return {
        // Set-based: the bills' payments summed in ONE grouped pass, and each
        // pupil's class looked up ONCE — not per bill (2.2 s at ten years).
        sql: Prisma.sql`
          WITH open_bills AS (
            SELECT i.id, i."studentId", i.currency, i."dueDate", i."totalMinor"
              FROM invoice i
             WHERE i.status IN ('ISSUED', 'PARTIALLY_PAID') ${termFilter}
          ), paid AS (
            SELECT a."invoiceId", SUM(a."amountMinor") AS paid FROM payment_allocation a JOIN open_bills b ON b.id = a."invoiceId" GROUP BY 1
          ), owing AS (
            SELECT b."studentId", b.currency, b."dueDate", b."totalMinor" - COALESCE(p.paid, 0) AS owed
              FROM open_bills b LEFT JOIN paid p ON p."invoiceId" = b.id
             WHERE b."totalMinor" - COALESCE(p.paid, 0) > 0
          ), classes AS (
            SELECT x."studentId", ${owingClass} AS "className" FROM (SELECT DISTINCT "studentId" FROM owing) x
          )
          SELECT cl."className" || '|' || o.currency AS "rowId", cl."className", o.currency,
                 COUNT(DISTINCT o."studentId")::int AS pupils, COUNT(*)::int AS bills,
                 SUM(o.owed)::float8 AS "outstandingMinor",
                 COALESCE(SUM(o.owed) FILTER (WHERE o."dueDate" < ${c.today}::date), 0)::float8 AS "overdueMinor"
            FROM owing o JOIN classes cl ON cl."studentId" = o."studentId"
           GROUP BY cl."className", o.currency`,
        order: Prisma.sql`"className", currency`,
      };
    case "payment-methods":
      return {
        sql: Prisma.sql`
          SELECT p.method::text || '|' || i.currency AS "rowId", p.method::text AS method, i.currency,
                 COUNT(*) FILTER (WHERE p.kind = 'PAYMENT')::int AS payments,
                 COALESCE(SUM(p."amountMinor") FILTER (WHERE p.kind = 'PAYMENT'), 0)::float8 AS "receivedMinor",
                 COUNT(*) FILTER (WHERE p.kind = 'REFUND')::int AS refunds,
                 COALESCE(SUM(p."amountMinor") FILTER (WHERE p.kind = 'REFUND'), 0)::float8 AS "refundedMinor",
                 (COALESCE(SUM(p."amountMinor") FILTER (WHERE p.kind = 'PAYMENT'), 0) - COALESCE(SUM(p."amountMinor") FILTER (WHERE p.kind = 'REFUND'), 0))::float8 AS "netMinor"
            FROM payment p JOIN invoice i ON i.id = p."invoiceId"
           WHERE p.status = 'POSTED' AND p.kind IN ('PAYMENT', 'REFUND') AND p."paidAt" >= ${c.from}::timestamp AND p."paidAt" < ${c.to}::timestamp
           GROUP BY p.method, i.currency`,
        order: Prisma.sql`method, currency`,
      };
    case "discounts-waivers":
      return {
        sql: Prisma.sql`
          WITH lines AS (
            SELECT 'Standing discount' AS source, d."discountType"::text AS type, i.currency, -l."amountMinor" * l.quantity AS amount
              FROM invoice_line_item l JOIN invoice i ON i.id = l."invoiceId" JOIN student_discount d ON d.id = l."studentDiscountId"
             WHERE l."studentDiscountId" IS NOT NULL AND i.status <> 'DRAFT'
               AND ${issuedI}
            UNION ALL
            SELECT 'Credit note' AS source, a.kind AS type, i.currency, a."amountMinor" AS amount
              FROM invoice_adjustment a JOIN invoice i ON i.id = a."invoiceId"
             WHERE a.status = 'APPROVED' AND a."approvedAt" >= ${c.from}::timestamp AND a."approvedAt" < ${c.to}::timestamp
          )
          SELECT source || '|' || type || '|' || currency AS "rowId", source, type, currency, COUNT(*)::int AS lines, SUM(amount)::float8 AS "amountMinor"
            FROM lines GROUP BY source, type, currency`,
        order: Prisma.sql`source, type, currency`,
      };
    case "credit-balances":
      return {
        sql: Prisma.sql`
          WITH bal AS (
            SELECT e."studentId", COALESCE(e.currency, s.currency, 'NGN') AS currency, SUM(e."deltaMinor") AS balance
              FROM student_credit_entry e JOIN school s ON s.id = e."schoolId"
             GROUP BY e."studentId", COALESCE(e.currency, s.currency, 'NGN')
          )
          SELECT b."studentId" || '|' || b.currency AS "rowId", u.name AS pupil, ${creditClass} AS "className",
                 b.currency, b.balance::float8 AS "balanceMinor"
            FROM bal b JOIN "user" u ON u.id = b."studentId" WHERE b.balance <> 0`,
        order: Prisma.sql`pupil, "rowId"`,
      };
    case "refunds":
      return {
        sql: Prisma.sql`
          SELECT r.id AS "rowId", r."createdAt" AS "sortAt", to_char(r."createdAt", 'YYYY-MM-DD') AS "requestedOn", r.number, u.name AS pupil, r.status,
                 r."payoutMethod", to_char(r."processedAt", 'YYYY-MM-DD') AS "processedOn", r.currency, r."amountMinor"::float8 AS "amountMinor"
            FROM refund_request r JOIN "user" u ON u.id = r."studentId"
           WHERE r."createdAt" >= ${c.from}::timestamp AND r."createdAt" < ${c.to}::timestamp`,
        order: Prisma.sql`"sortAt", number, "rowId"`,
      };
    case "reconciliation-exceptions":
      return {
        sql: Prisma.sql`
          SELECT rc.id AS "rowId", rc."createdAt" AS "sortAt", to_char(rc."createdAt", 'YYYY-MM-DD') AS "openedOn", rc.number, rc.type, rc.status, rc.reference,
                 o.name AS owner, to_char(rc."resolvedAt", 'YYYY-MM-DD') AS "closedOn", rc.currency, rc."differenceMinor"::float8 AS "differenceMinor"
            FROM reconciliation_case rc LEFT JOIN "user" o ON o.id = rc."assignedToId"
           WHERE rc."createdAt" >= ${c.from}::timestamp AND rc."createdAt" < ${c.to}::timestamp`,
        order: Prisma.sql`"sortAt", number, "rowId"`,
      };
    case "fee-category-performance":
      return {
        sql: Prisma.sql`
          WITH inv AS (
            SELECT i.id, i.currency, i."totalMinor", i.status FROM invoice i
             WHERE i.status <> 'DRAFT' AND ${issuedI}
          ), lines AS (
            -- A discount line is filed under the category it discounts; a line
            -- not raised from a schedule is "Not from a schedule".
            SELECT l."invoiceId", COALESCE(fc.name, dfc.name, 'Not from a schedule') AS category,
                   CASE WHEN l."amountMinor" > 0 THEN l."amountMinor" * l.quantity ELSE 0 END AS billed,
                   CASE WHEN l."amountMinor" < 0 THEN -l."amountMinor" * l.quantity ELSE 0 END AS discount
              FROM invoice_line_item l
              LEFT JOIN fee_schedule_item fsi ON fsi.id = l."feeScheduleItemId" LEFT JOIN fee_category fc ON fc.id = fsi."categoryId"
              LEFT JOIN student_discount sd ON sd.id = l."studentDiscountId" LEFT JOIN fee_category dfc ON dfc.id = sd."categoryId"
             WHERE l."invoiceId" IN (SELECT id FROM inv)
          ), paid AS (
            SELECT a."invoiceId", SUM(a."amountMinor") AS paid FROM payment_allocation a WHERE a."invoiceId" IN (SELECT id FROM inv) GROUP BY 1
          ), per_bill AS (
            SELECT ln."invoiceId", SUM(ln.billed - ln.discount) AS net FROM lines ln GROUP BY 1
          )
          SELECT ln.category || '|' || inv.currency AS "rowId", ln.category, inv.currency,
                 SUM(ln.billed)::float8 AS "billedMinor", SUM(ln.discount)::float8 AS "discountMinor",
                 SUM(ln.billed - ln.discount)::float8 AS "netMinor",
                 -- Collected, SHARED OUT by each category's net share of its bill.
                 ROUND(SUM(CASE WHEN pb.net > 0 AND inv.status <> 'CANCELLED' THEN COALESCE(p.paid, 0) * (ln.billed - ln.discount) / pb.net ELSE 0 END))::float8 AS "collectedMinor",
                 ROUND(SUM(CASE WHEN inv.status = 'CANCELLED' OR pb.net <= 0 THEN 0 ELSE GREATEST(0, pb.net - COALESCE(p.paid, 0)) * (ln.billed - ln.discount) / pb.net END))::float8 AS "outstandingMinor"
            FROM lines ln JOIN inv ON inv.id = ln."invoiceId" JOIN per_bill pb ON pb."invoiceId" = ln."invoiceId" LEFT JOIN paid p ON p."invoiceId" = ln."invoiceId"
           GROUP BY ln.category, inv.currency`,
        order: Prisma.sql`category, currency`,
      };
    default:
      throw new NotFoundException("No such report");
  }
}

@Injectable()
export class FinanceReportsService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** The report, the school's day and the window — or a refusal saying why. */
  private async prepare(tx: TenantTx, p: Principal, key: string, q: { from?: string; to?: string; termId?: string }) {
    // SECURITY: school-wide figures — billing-wide readers only. 404, not 403.
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException("Not found");
    const def = financeReport(key);
    if (!def) throw new NotFoundException("No such report");
    const school = await tx.school.findFirst({ where: { id: p.schoolId }, select: { country: true, timezone: true, locale: true, currency: true, complianceRegime: true } });
    const tz = resolveRegion(school ?? {}).timezone;
    const today = schoolDateString(tz);
    let from = schoolMidnight(today, tz);
    let to = schoolMidnight(today, tz);
    if (def.window === "period") {
      if (!q.from || !q.to || !isIsoDay(q.from) || !isIsoDay(q.to)) throw new BadRequestException("from and to are needed, as YYYY-MM-DD days of the school's calendar.");
      if (q.from > q.to) throw new BadRequestException("from must not be after to.");
      from = schoolMidnight(q.from, tz);
      // The END day is included: up to the school's midnight that ends it —
      // found from the end day's own midnight (36 h on is always the next day,
      // whatever the clocks did), never by parsing the typed value again.
      to = schoolMidnight(schoolDateString(tz, new Date(schoolMidnight(q.to, tz).getTime() + 36 * 3_600_000)), tz);
    }
    if (q.termId && !/^[0-9a-f-]{36}$/i.test(q.termId)) throw new BadRequestException("termId must be a uuid");
    const c: Ctx = { from, to, today, termId: q.termId ?? null };
    return { def, c, period: def.window === "period" ? { from: q.from!, to: q.to! } : null };
  }

  private async totalsOf(tx: TenantTx, def: FinanceReportDef, src: Prisma.Sql) {
    const sums = def.totals.map((k) => Prisma.sql`COALESCE(SUM(${Prisma.raw(`"${k}"`)}), 0)::float8 AS ${Prisma.raw(`"${k}"`)}`);
    const rows = await tx.$queryRaw<Array<Record<string, number | string>>>`
      SELECT currency, COUNT(*)::int AS "__rows", ${Prisma.join(sums)} FROM (${src}) r GROUP BY currency ORDER BY currency`;
    return rows.map((r) => ({
      currency: String(r.currency),
      rows: Number(r.__rows),
      values: Object.fromEntries(def.totals.map((k) => [k, Number(r[k])])),
    }));
  }

  private shape(def: FinanceReportDef, r: Record<string, unknown>): Row {
    const out: Row = {};
    for (const col of def.columns) {
      const v = r[col.key];
      out[col.key] = v === null || v === undefined ? null : col.kind === "money" || col.kind === "count" ? Math.round(Number(v)) : String(v);
    }
    return out;
  }

  /** A row as CSV: money in ordinary units, scaled by the row's OWN currency
   *  (never by 100), so the file reads into a ledger as the journal does. */
  private csvRow(def: FinanceReportDef, row: Row): string {
    const currency = String(row.currency ?? "");
    return def.columns
      .map((col) => {
        const v = row[col.key];
        if (col.kind === "money" && typeof v === "number" && currency) return csvCell(toMajor(v, currency).toFixed(currencyDecimals(currency)));
        return csvCell(v);
      })
      .join(",");
  }

  async page(p: Principal, key: string, q: { from?: string; to?: string; termId?: string; page?: number }): Promise<FinanceReportPageDto> {
    const page = Math.max(1, Math.floor(q.page ?? 1));
    // Read-WRITE when the report names pupils: a page of children's money is a
    // read of minors' records (Golden Rule #5), and was the one door to it that
    // left no trace — the export of the very same rows was audited.
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const { def, c, period } = await this.prepare(tx, p, key, q);
      const { sql, order } = sourceOf(def.key, c);
      if (def.columns.some((col) => col.key === "pupil")) {
        await this.audit.record(
          { actorId: p.userId, action: "fee.report.read", entity: "finance_report", entityId: def.key, schoolId: p.schoolId, metadata: { ...q, page } },
          tx,
        );
      }
      const head = { key: def.key, title: def.title, from: period?.from ?? null, to: period?.to ?? null, asAt: new Date(), page, pageSize: PAGE_SIZE };
      if (GROUPED.has(def.key)) {
        const all = (await tx.$queryRaw<Array<Record<string, unknown>>>`SELECT * FROM (${sql}) r ORDER BY ${order} LIMIT ${GROUP_CAP + 1}`).map((r) => this.shape(def, r));
        if (all.length > GROUP_CAP) throw new BadRequestException(`This report has more than ${GROUP_CAP.toLocaleString()} groups — narrow the period.`);
        const byCurrency = new Map<string, { currency: string; rows: number; values: Record<string, number> }>();
        for (const r of all) {
          const cur = String(r.currency);
          const t = byCurrency.get(cur) ?? { currency: cur, rows: 0, values: Object.fromEntries(def.totals.map((k) => [k, 0])) };
          t.rows += 1;
          for (const k of def.totals) t.values[k] += Number(r[k] ?? 0);
          byCurrency.set(cur, t);
        }
        return {
          ...head,
          rows: all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
          total: all.length,
          totals: [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
        };
      }
      // The count is the totals' own row counts — every row carries a currency —
      // so the period is read twice (page, totals), not three times.
      const [rows, totals] = await Promise.all([
        tx.$queryRaw<Array<Record<string, unknown>>>`SELECT * FROM (${sql}) r ORDER BY ${order} LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
        this.totalsOf(tx, def, sql),
      ]);
      return { ...head, rows: rows.map((r) => this.shape(def, r)), total: totals.reduce((n, t) => n + t.rows, 0), totals };
    });
  }

  /**
   * The SAME rows as the screen, every one of them, as CSV — read in chunks so
   * a large period does not sit in memory at once. Refused, naming the count,
   * above FINANCE_REPORT_EXPORT_MAX rows: a short export is never delivered.
   * The header says what was asked for and how the figures are dated.
   */
  async *csv(p: Principal, key: string, q: { from?: string; to?: string; termId?: string }): AsyncGenerator<string> {
    // A read-WRITE transaction: the export is audited (who took which figures).
    const head = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const prepared = await this.prepare(tx, p, key, q);
      const { sql } = sourceOf(prepared.def.key, prepared.c);
      const n = (await tx.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM (${sql}) r`)[0]?.n ?? 0;
      if (n > FINANCE_REPORT_EXPORT_MAX) {
        throw new BadRequestException(`That period holds ${n.toLocaleString()} rows, more than the ${FINANCE_REPORT_EXPORT_MAX.toLocaleString()} one export carries. Export it in shorter periods so each file is complete.`);
      }
      await this.audit.record(
        { actorId: p.userId, action: "fee.report.export", entity: "finance_report", entityId: prepared.def.key, schoolId: p.schoolId, metadata: { ...q, rows: n } },
        tx,
      );
      return { ...prepared, n };
    });
    const { def, c, period } = head;
    yield `${csvCell(def.title)}\n`;
    yield `${csvCell(period ? `Period ${period.from} to ${period.to}, dated by ${def.datedBy}` : `As at ${new Date().toISOString()}`)}\n`;
    for (const note of def.notes) yield `${csvCell(note)}\n`;
    yield "\n";
    yield `${def.columns.map((col) => csvCell(col.label)).join(",")}\n`;
    for (let offset = 0; offset < head.n; offset += EXPORT_CHUNK) {
      const chunk = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
        const { sql, order } = sourceOf(def.key, c);
        return tx.$queryRaw<Array<Record<string, unknown>>>`SELECT * FROM (${sql}) r ORDER BY ${order} LIMIT ${EXPORT_CHUNK} OFFSET ${offset}`;
      });
      yield chunk.map((r) => this.csvRow(def, this.shape(def, r))).join("\n") + "\n";
    }
  }
}
