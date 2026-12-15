// =============================================================================
// A pupil's ACCOUNT STATEMENT (finance stage 6d)
// =============================================================================
// Everything owed and paid for one pupil, per currency, over a period, with an
// opening balance, a running balance and a closing one — built from the SAME
// records every other figure is, so it cannot disagree with them:
//
//   CHARGES are invoice LINES. An issued bill is one entry ("Invoice INV-…"),
//   dated when it was issued; a line added later (a late fee, a credit note) is
//   its own dated entry. A DRAFT never appears — it is not a bill. A cancelled
//   bill is a credit entry when it was cancelled.
//   MONEY is payment ALLOCATIONS — where money went, since stage 5. A payment's
//   first allocation is dated when it was PAID; anything later (a move between
//   this pupil's bills, money moved into credit) is dated when it happened.
//
// Per CURRENCY, never mixed. Payments awaiting a second signature are listed
// beside the balance, not in it; credit held is shown, not netted (it reduces a
// bill only when applied, and then appears here as an entry).
//
// Seen by the finance read scope, the pupil and their guardians — the one rule
// in pupil-money-scope.ts, 404 for anyone else. Audited: it is a financial
// record about a minor (Golden Rule #5).
//
// Bounded by ONE PUPIL's records (dozens of bills over a school career), read
// through tenant-leading indexes on invoice, line and allocation; the opening
// balance is the same fold over the entries before the period.
// =============================================================================
import { BadRequestException, Inject, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { createHash } from "node:crypto";
import { formatMoneyPdf, resolveRegion, schoolDateString, schoolMidnight, type StatementCurrencyDto, type StatementDto } from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
} from "../integrity/integrity.foundation";
import { isIsoDay } from "../common/calendar-day";
import { EVER_ENROLLED_STUDENT } from "../common/student-scope";
import { assertCanSeePupilMoney } from "./pupil-money-scope";
import { billFactsByReference } from "./bill-facts";
import { BrandingService } from "../branding/branding.service";
import { drawQrCode } from "../certificate/qr";
import { publicWebUrl } from "../common/public-url";
import { formatVerificationCode, generateVerificationCode } from "../common/verification-code";
import { Prisma } from "@sms/db";
import { createPdfDocument } from "../common/pdf-document";

/** A line added within this long of a bill's issue is part of the bill as
 *  issued: lines are written in the same transaction that issues it, with the
 *  database's clock, while `issuedAt` is the server's — they can differ by
 *  milliseconds. A late fee or a credit note comes days later. */
const ISSUE_TOLERANCE = "60 seconds";

type Row = {
  at: Date;
  kind: string;
  description: string;
  invoiceReference: string | null;
  receiptNumber: string | null;
  currency: string;
  amountMinor: number;
};

function shiftDay(isoDay: string, days: number): string {
  return new Date(Date.parse(`${isoDay}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

@Injectable()
export class StatementService {
  private readonly logger = new Logger(StatementService.name);

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    // LAST and @Optional: a statement is a family's record of money; a logo
    // lookup that fails must never cost them the statement.
    @Optional() private readonly branding?: BrandingService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  async statement(p: Principal, studentId: string, opts: { from?: string; to?: string } = {}): Promise<StatementDto> {
    for (const d of [opts.from, opts.to]) if (d !== undefined && !isIsoDay(d)) throw new BadRequestException("from and to must be real YYYY-MM-DD days");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await assertCanSeePupilMoney(tx, p, studentId, "Student not found");
      const pupil = await tx.user.findFirst({ where: { id: studentId, ...EVER_ENROLLED_STUDENT }, select: { name: true } });
      if (!pupil) throw new NotFoundException("Student not found");
      const school = await tx.school.findFirst({
        where: { id: p.schoolId },
        select: { name: true, address: true, country: true, timezone: true, locale: true, currency: true, complianceRegime: true },
      });
      const timezone = resolveRegion(school ?? {}).timezone;
      // Default: the year to today, on the SCHOOL's calendar.
      const to = opts.to ?? schoolDateString(timezone);
      const from = opts.from ?? shiftDay(to, -365);
      if (from > to) throw new BadRequestException("from must not be after to");
      const start = schoolMidnight(from, timezone);
      const end = schoolMidnight(shiftDay(to, 1), timezone);

      const rows = await tx.$queryRaw<Row[]>`
        WITH inv AS (
          SELECT i.id, i.reference, i.currency, i."issuedAt" AS ia, i.status::text AS status,
                 -- A cancellation made before cancelledAt existed is dated by
                 -- the row's last change, which was the cancellation.
                 COALESCE(i."cancelledAt", i."updatedAt") AS "cancelledAt"
            FROM invoice i
           WHERE i."studentId" = ${studentId}::uuid AND i."issuedAt" IS NOT NULL
        ),
        lines AS (
          SELECT l."invoiceId", l.description, (l."amountMinor"::bigint * l.quantity) AS amt, l."createdAt"
            FROM invoice_line_item l JOIN inv ON inv.id = l."invoiceId"
        ),
        alloc AS (
          SELECT a."paymentId", a."createdAt" AS at, inv.currency, SUM(a."amountMinor")::bigint AS amt,
                 string_agg(DISTINCT inv.reference, ', ') AS refs, max(a.reason) AS reason
            FROM payment_allocation a JOIN inv ON inv.id = a."invoiceId"
           GROUP BY a."paymentId", a."createdAt", inv.currency
        ),
        firsts AS (
          SELECT a."paymentId", min(a."createdAt") AS first_at
            FROM payment_allocation a
           WHERE a."paymentId" IN (SELECT "paymentId" FROM alloc)
           GROUP BY a."paymentId"
        )
        SELECT inv.ia AS at, 'INVOICE' AS kind, 'Invoice ' || inv.reference AS description, inv.reference AS "invoiceReference",
               NULL::text AS "receiptNumber", inv.currency, SUM(lines.amt)::float8 AS "amountMinor"
          FROM inv JOIN lines ON lines."invoiceId" = inv.id AND lines."createdAt" <= inv.ia + ${ISSUE_TOLERANCE}::interval
         GROUP BY inv.id, inv.ia, inv.reference, inv.currency
        UNION ALL
        SELECT lines."createdAt", CASE WHEN lines.amt < 0 THEN 'CREDIT' ELSE 'CHARGE' END, lines.description, inv.reference,
               NULL, inv.currency, lines.amt::float8
          FROM lines JOIN inv ON inv.id = lines."invoiceId"
         WHERE lines."createdAt" > inv.ia + ${ISSUE_TOLERANCE}::interval
        UNION ALL
        SELECT inv."cancelledAt", 'CANCELLED',
               'Invoice ' || inv.reference || ' cancelled'
               -- Before finding F-1 a bill could be cancelled while holding money,
               -- which then sat on no live bill. Say so: the balance counts it
               -- as the family's, and the school has to refund or move it.
               || CASE WHEN (SELECT COALESCE(SUM("amountMinor"), 0) FROM payment_allocation WHERE "invoiceId" = inv.id) <> 0
                       THEN ' — money paid on it was left there; refund it or move it to credit' ELSE '' END,
               inv.reference, NULL, inv.currency,
               -(SELECT COALESCE(SUM(amt), 0) FROM lines WHERE lines."invoiceId" = inv.id)::float8
          FROM inv WHERE inv.status = 'CANCELLED'
        UNION ALL
        SELECT CASE WHEN g.at = f.first_at THEN p."paidAt" ELSE g.at END,
               CASE
                 WHEN g.reason IN ('moved to credit', 'invoice cancelled into credit') THEN 'MOVED'
                 WHEN g.at <> f.first_at THEN 'MOVED'
                 WHEN p.kind = 'PAYMENT' THEN 'PAYMENT'
                 WHEN cb.id IS NOT NULL THEN 'CHARGEBACK'
                 WHEN p.kind = 'REFUND' THEN 'REFUND'
                 WHEN p.kind = 'CREDIT' THEN 'CREDIT_APPLIED'
                 ELSE 'SCHOLARSHIP'
               END,
               CASE
                 WHEN g.reason IN ('moved to credit', 'invoice cancelled into credit') THEN 'Moved from ' || g.refs || ' into credit'
                 WHEN g.at <> f.first_at THEN 'Payment moved — ' || g.refs
                 WHEN p.kind = 'PAYMENT' THEN 'Payment received — ' || initcap(replace(p.method::text, '_', ' '))
                      || COALESCE(' · ref ' || p.reference, '')
                 -- A refund's reference is its OWN number (RFD-…, stage 7a): the one a
                 -- family quotes back to the office.
                 -- A lost chargeback's reversal (stage 7b): the bank took it back;
                 -- nobody at the school sent it, and the family should read that.
                 WHEN cb.id IS NOT NULL THEN 'Chargeback — your bank returned this card payment'
                 WHEN p.kind = 'REFUND' THEN 'Refund — ' || initcap(replace(p.method::text, '_', ' '))
                      || COALESCE(' · ' || p.reference, '')
                 WHEN p.kind = 'CREDIT' THEN 'Credit applied'
                 ELSE 'Scholarship award'
               END,
               g.refs, r.number, g.currency, (-g.amt)::float8
          FROM alloc g
          JOIN firsts f ON f."paymentId" = g."paymentId"
          JOIN payment p ON p.id = g."paymentId"
          LEFT JOIN payment_dispute cb ON cb."reversalPaymentId" = p.id
          LEFT JOIN LATERAL (SELECT number FROM receipt WHERE "paymentId" = p.id AND status = 'ISSUED' LIMIT 1) r
            ON g.at = f.first_at
         ORDER BY 1, 2`;

      const [pending, credit] = await Promise.all([
        tx.payment.findMany({
          where: { status: "PENDING_APPROVAL", kind: "PAYMENT", invoice: { studentId } },
          select: { amountMinor: true, invoice: { select: { currency: true } } },
        }),
        tx.studentCreditEntry.groupBy({ by: ["currency"], where: { studentId }, _sum: { deltaMinor: true } }),
      ]);

      // WHAT EACH ENTRY WAS FOR — the bill's purpose, in the same words as every
      // bill, email and PDF (fees/bill-facts.ts). ONE batched lookup for every
      // bill the statement mentions, however long the history; a payment that
      // spread across bills ("INV-1, INV-2") names each.
      const refsOf = (r: string | null) => (r ? r.split(",").map((x) => x.trim()).filter(Boolean) : []);
      const purposeByRef = new Map(
        (await billFactsByReference(tx, [...new Set(rows.flatMap((r) => refsOf(r.invoiceReference)))])).map((b) => [b.reference, b.purpose]),
      );
      const purposeOf = (ref: string | null): string | null => {
        const ps = [...new Set(refsOf(ref).map((x) => purposeByRef.get(x)).filter((x): x is string => !!x))];
        return ps.length ? ps.join(" | ") : null;
      };

      const byCurrency = new Map<string, StatementCurrencyDto>();
      const get = (currency: string) => {
        let c = byCurrency.get(currency);
        if (!c) {
          c = { currency, openingMinor: 0, lines: [], closingMinor: 0, debitsMinor: 0, creditsMinor: 0, awaitingApprovalMinor: 0, creditMinor: 0 };
          byCurrency.set(currency, c);
        }
        return c;
      };
      for (const r of rows) {
        const at = new Date(r.at);
        if (at >= end) continue; // after the period
        const c = get(r.currency);
        const amount = Number(r.amountMinor);
        if (at < start) {
          c.openingMinor += amount;
          continue;
        }
        const balance = (c.lines.at(-1)?.balanceMinor ?? c.openingMinor) + amount;
        c.lines.push({
          at,
          kind: r.kind,
          description: r.description,
          purpose: purposeOf(r.invoiceReference),
          invoiceReference: r.invoiceReference,
          receiptNumber: r.receiptNumber,
          amountMinor: amount,
          balanceMinor: balance,
        });
      }
      for (const c of byCurrency.values()) {
        c.closingMinor = c.lines.at(-1)?.balanceMinor ?? c.openingMinor;
        // The two legs, from the same signed lines the balance runs on.
        c.debitsMinor = c.lines.reduce((n, l) => n + Math.max(0, l.amountMinor), 0);
        c.creditsMinor = c.lines.reduce((n, l) => n + Math.max(0, -l.amountMinor), 0);
      }
      for (const x of pending) get(x.invoice.currency).awaitingApprovalMinor += x.amountMinor;
      const home = resolveRegion(school ?? {}).currency;
      for (const g of credit) {
        const amount = g._sum.deltaMinor ?? 0;
        if (amount !== 0) get(g.currency ?? home).creditMinor += amount;
      }

      await this.audit.record(
        { actorId: p.userId, action: "fee.statement.read", entity: "user", entityId: studentId, schoolId: p.schoolId, metadata: { from, to } },
        tx,
      );
      return {
        studentId,
        studentName: pupil.name,
        schoolName: school?.name ?? "",
        schoolAddress: school?.address ?? null,
        from,
        to,
        timezone,
        currencies: [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
      };
    });
  }

  /**
   * Record this statement AS ISSUED and return its public verification code.
   *
   * ONE ROW PER DISTINCT STATEMENT: the hash covers the pupil, the period and
   * every printed figure, so downloading the same statement again returns the
   * SAME code, and any change (a new payment, another period) is a new document
   * with its own. Growth is bounded by statements that differ, never by clicks.
   */
  private async issue(p: Principal, st: StatementDto): Promise<{ code: string; slug: string }> {
    const summary = st.currencies.map((c) => ({
      currency: c.currency,
      openingMinor: c.openingMinor,
      debitsMinor: c.debitsMinor,
      creditsMinor: c.creditsMinor,
      closingMinor: c.closingMinor,
    }));
    const contentHash = createHash("sha256")
      .update(
        JSON.stringify({
          studentId: st.studentId,
          from: st.from,
          to: st.to,
          currencies: st.currencies.map((c) => ({
            ...summary.find((x) => x.currency === c.currency),
            lines: c.lines.map((l) => [new Date(l.at).toISOString(), l.kind, l.amountMinor, l.invoiceReference, l.receiptNumber]),
          })),
        }),
      )
      .digest("hex");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const school = await tx.school.findFirst({ where: { id: p.schoolId }, select: { slug: true } });
      const slug = school?.slug ?? "";
      const existing = await tx.statementIssue.findFirst({
        where: { studentId: st.studentId, contentHash },
        select: { code: true },
      });
      if (existing) return { code: existing.code, slug };
      // A 60-bit code clashing is vanishingly rare; a second attempt settles it.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const code = generateVerificationCode();
        try {
          await tx.$executeRaw`SAVEPOINT statement_issue`;
          await tx.statementIssue.create({
            data: {
              schoolId: p.schoolId,
              studentId: st.studentId,
              code,
              periodFrom: new Date(`${st.from}T00:00:00Z`),
              periodTo: new Date(`${st.to}T00:00:00Z`),
              summary: summary as Prisma.InputJsonValue,
              contentHash,
              issuedById: p.userId,
            },
          });
          await this.audit.record(
            {
              actorId: p.userId,
              action: "fee.statement.issue",
              entity: "user",
              entityId: st.studentId,
              schoolId: p.schoolId,
              metadata: { from: st.from, to: st.to, code },
            },
            tx,
          );
          return { code, slug };
        } catch (e) {
          if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT statement_issue`;
          // The SAME statement issued by a concurrent download: use its code.
          const raced = await tx.statementIssue.findFirst({ where: { studentId: st.studentId, contentHash }, select: { code: true } });
          if (raced) return { code: raced.code, slug };
        }
      }
      throw new Error("Could not allocate a statement verification code");
    });
  }

  /**
   * The statement as a PDF — the same figures as `statement()`, which it calls —
   * on the school's letterhead (logo, name, address), with a PURPOSE column, and
   * a QR code that verifies it against the school.
   */
  async statementPdf(p: Principal, studentId: string, opts: { from?: string; to?: string } = {}): Promise<{ buffer: Buffer; filename: string }> {
    const st = await this.statement(p, studentId, opts);
    const { code, slug } = await this.issue(p, st);
    const verifyUrl = `${publicWebUrl()}/verify/statement/${encodeURIComponent(slug)}/${code}`;
    const logo = (await this.branding?.getLogoBytes(p.schoolId).catch(() => null)) ?? null;
    const day = (d: Date) => schoolDateString(st.timezone, d);
    const buffer = await new Promise<Buffer>((resolve, reject) => {
      const doc = createPdfDocument({ size: "A4", margin: 40 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);
      const L = doc.page.margins.left;
      const W = doc.page.width - L - doc.page.margins.right;
      // Date | Entry | Purpose | Debit | Credit | Balance — the two legs apart.
      const fixed = [56, 66, 66, 74];
      const rest = W - fixed.reduce((a, b) => a + b, 0);
      const cols = [fixed[0], Math.round(rest * 0.53), rest - Math.round(rest * 0.53), fixed[1], fixed[2], fixed[3]];
      const xs = cols.map((_, i) => L + cols.slice(0, i).reduce((a, b) => a + b, 0));
      const MONEY_FROM = 3;
      const bottom = () => doc.page.height - doc.page.margins.bottom - 30;
      const row = (cells: string[], opts: { bold?: boolean } = {}) => {
        const h = Math.max(...cells.map((c, i) => doc.fontSize(8).heightOfString(c, { width: cols[i] - 6 }))) + 4;
        if (doc.y + h > bottom()) {
          doc.addPage();
          doc.y = doc.page.margins.top;
        }
        const y = doc.y;
        doc.font(opts.bold ? "Helvetica-Bold" : "Helvetica").fontSize(8);
        cells.forEach((c, i) => doc.text(c, xs[i] + 3, y + 2, { width: cols[i] - 6, align: i >= MONEY_FROM ? "right" : "left" }));
        doc.y = y + h;
        doc.moveTo(L, doc.y).lineTo(L + W, doc.y).lineWidth(0.3).strokeColor("#cccccc").stroke();
      };

      // THE SCHOOL'S LETTERHEAD: logo, name, address.
      let top = doc.page.margins.top;
      if (logo) {
        try {
          doc.image(logo, doc.page.width / 2 - 24, top, { fit: [48, 48], align: "center" });
          top += 54;
        } catch {
          /* a corrupt logo must not cost a family their statement */
        }
      }
      doc.font("Helvetica-Bold").fontSize(15).fillColor("black").text(st.schoolName, L, top, { width: W, align: "center" });
      if (st.schoolAddress) doc.font("Helvetica").fontSize(8.5).fillColor("#444444").text(st.schoolAddress, { width: W, align: "center" });
      doc.fillColor("black").moveDown(0.3).font("Helvetica").fontSize(11).text("STATEMENT OF ACCOUNT", { width: W, align: "center" });
      doc.moveDown(0.8).fontSize(9.5);
      doc.text(`Pupil: ${st.studentName}`, L);
      doc.text(`Period: ${st.from} to ${st.to}`);
      doc.text(`Printed: ${day(new Date())}`);
      if (st.currencies.length === 0) {
        doc.moveDown().text("Nothing has been billed to this pupil.");
      }
      for (const c of st.currencies) {
        const m = (n: number) => formatMoneyPdf(n, c.currency);
        doc.moveDown(1.2).font("Helvetica-Bold").fontSize(11).text(c.currency, L);
        doc.moveDown(0.3);
        row(["Date", "Entry", "Purpose", "Debit (charged)", "Credit (paid)", "Balance"], { bold: true });
        row([st.from, "Opening balance", "", "", "", m(c.openingMinor)]);
        for (const l of c.lines) {
          const entry = [l.description, l.receiptNumber ? `receipt ${l.receiptNumber}` : null, l.kind === "INVOICE" ? null : l.invoiceReference ? `(${l.invoiceReference})` : null]
            .filter(Boolean)
            .join(" · ");
          row([day(l.at), entry, l.purpose ?? "", l.amountMinor > 0 ? m(l.amountMinor) : "", l.amountMinor < 0 ? m(-l.amountMinor) : "", m(l.balanceMinor)]);
        }
        row(["", "Totals for the period", "", m(c.debitsMinor), m(c.creditsMinor), ""], { bold: true });
        row([st.to, "Closing balance — owed", "", "", "", m(c.closingMinor)], { bold: true });
        doc.moveDown(0.4).font("Helvetica").fontSize(8.5).fillColor("#444444");
        if (c.awaitingApprovalMinor > 0) doc.text(`Payments of ${m(c.awaitingApprovalMinor)} are recorded and awaiting approval — not yet in the balance.`, L);
        if (c.creditMinor !== 0) doc.text(`Credit held: ${m(c.creditMinor)} — applied automatically to the pupil's next bill.`, L);
        doc.fillColor("black");
      }

      // HOW A STRANGER CHECKS IT: the school's own page answers for the code,
      // so a doctored figure on a forwarded PDF is caught by comparison.
      const qr = 64;
      if (doc.y + qr + 40 > bottom()) {
        doc.addPage();
        doc.y = doc.page.margins.top;
      }
      doc.moveDown(1.5);
      const y = doc.y;
      drawQrCode(doc, verifyUrl, L + W - qr, y, qr);
      const textWidth = W - qr - 10;
      doc.font("Helvetica").fontSize(8).fillColor("#333333").text(`Verification code ${formatVerificationCode(code)}`, L, y + 6, { width: textWidth });
      doc.text(`Scan the code, or check this statement at ${verifyUrl.replace(/^https?:\/\//, "")}`, { width: textWidth });
      doc.y = Math.max(doc.y, y + qr);
      doc.moveDown(1).fontSize(7.5).fillColor("#666666").text("A positive balance is owed to the school. Debits add to it; credits take it off. Each currency is a separate account.", L, doc.y, { width: W, align: "center" });
      doc.end();
    });
    const safe = st.studentName.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "pupil";
    return { buffer, filename: `statement-${safe}-${st.from}-to-${st.to}.pdf` };
  }
}
