// =============================================================================
// The cash desk's END OF DAY (finance stage 6c)
// =============================================================================
// What one person KEYED at the desk on one school day, so the till can be
// counted against it: totals per currency, method, kind and status — computed
// in SQL over the whole day, never summed across currencies, never netting a
// refund into the takings — and the day's payments themselves.
//
// "Keyed at the desk" is `payment.manual`, not `recordedById`: a rail payment
// is stored with `recordedById` = whoever raised the invoice, so filtering on
// the recorder alone put a parent's online card payment into the bursar's till.
//
// "The day" is the SCHOOL's calendar day, by when a payment was KEYED
// (`createdAt`) — the till's clock — not the date written on the slip.
//
// A cashier (record-only) sees their OWN till; the finance office, any
// recorder's, with the list of who keyed anything that day. 404-not-403 for
// anyone outside the finance read scope.
// =============================================================================
import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import {
  FEES_PERMISSIONS,
  inFinanceReadScope,
  resolveRegion,
  schoolDateString,
  schoolMidnight,
  type CashierDayDto,
  type CashierDayTotalDto,
} from "@sms/types";
import {
  TENANT_DATABASE,
  type Principal,
  type TenantContext,
  type TenantDatabase,
} from "../integrity/integrity.foundation";
import { isIsoDay } from "../common/calendar-day";
import { ON_ROLL_STUDENT } from "../common/student-scope";
import { likeLiteral } from "../common/like-literal";

/** One desk's day is bounded by what a person can key in a day; this is a
 *  safety cap, and the total says if it was ever reached. */
const DAY_ROW_CAP = 500;
const PUPIL_SEARCH_CAP = 20;

function nextDay(isoDay: string): string {
  const t = Date.parse(`${isoDay}T00:00:00.000Z`) + 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

@Injectable()
export class CashierService {
  constructor(@Inject(TENANT_DATABASE) private readonly db: TenantDatabase) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** A record-only holder (the cashier) — sees their own till only. */
  private recordOnly(p: Principal): boolean {
    return p.permissions.includes(FEES_PERMISSIONS.FEE_PAYMENT_RECORD) && !p.permissions.includes(FEES_PERMISSIONS.FEE_MANAGE);
  }

  async day(p: Principal, opts: { date?: string; recorderId?: string } = {}): Promise<CashierDayDto> {
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException("Not found");
    const scope = this.recordOnly(p) ? ("OWN" as const) : ("OFFICE" as const);
    const recorderId = opts.recorderId ?? p.userId;
    // SECURITY: a cashier cannot open another person's till — 404, not 403, so
    // the refusal does not confirm who keyed what.
    if (scope === "OWN" && recorderId !== p.userId) throw new NotFoundException("Not found");
    if (opts.date !== undefined && !isIsoDay(opts.date)) throw new BadRequestException("date must be a real YYYY-MM-DD day");

    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const school = await tx.school.findFirst({
        where: { id: p.schoolId },
        select: { country: true, timezone: true, locale: true, currency: true, complianceRegime: true },
      });
      const timezone = resolveRegion(school ?? {}).timezone;
      const date = opts.date ?? schoolDateString(timezone);
      const from = schoolMidnight(date, timezone);
      const to = schoolMidnight(nextDay(date), timezone);
      const window = { schoolId: p.schoolId, recordedById: recorderId, manual: true, createdAt: { gte: from, lt: to } };

      const [totals, items, total, recorderRow, recorders] = await Promise.all([
        tx.$queryRaw<CashierDayTotalDto[]>`
          SELECT i.currency, p.method::text AS method, p.kind::text AS kind, p.status::text AS status,
                 count(*)::int AS count, sum(p."amountMinor")::float8 AS "amountMinor"
            FROM payment p JOIN invoice i ON i.id = p."invoiceId"
           WHERE p."schoolId" = ${p.schoolId}::uuid AND p.manual AND p."recordedById" = ${recorderId}::uuid
             AND p."createdAt" >= ${from} AND p."createdAt" < ${to}
           GROUP BY 1, 2, 3, 4
           ORDER BY 1, 4, 3, 2`,
        tx.payment.findMany({
          where: window,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: DAY_ROW_CAP,
          select: {
            id: true, createdAt: true, paidAt: true, amountMinor: true, method: true, kind: true, status: true, reference: true, invoiceId: true,
            invoice: { select: { reference: true, currency: true, studentId: true } },
            receipts: { where: { status: "ISSUED" }, select: { number: true }, take: 1 },
          },
        }),
        tx.payment.count({ where: window }),
        tx.user.findFirst({ where: { id: recorderId }, select: { name: true } }),
        scope === "OFFICE"
          ? tx.payment.groupBy({
              by: ["recordedById"],
              where: { schoolId: p.schoolId, manual: true, createdAt: { gte: from, lt: to } },
              _count: { _all: true },
            })
          : Promise.resolve([] as Array<{ recordedById: string; _count: { _all: number } }>),
      ]);
      const ids = [...new Set([...items.map((i) => i.invoice.studentId), ...recorders.map((r) => r.recordedById)])];
      const names = new Map(
        (ids.length ? await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }) : []).map((u) => [u.id, u.name]),
      );
      return {
        date,
        timezone,
        recorderId,
        recorderName: recorderRow?.name ?? null,
        scope,
        recorders: recorders
          .map((r) => ({ id: r.recordedById, name: names.get(r.recordedById) ?? null, count: r._count._all }))
          .sort((a, b) => b.count - a.count || (a.name ?? "").localeCompare(b.name ?? "")),
        totals: totals.map((t) => ({ ...t, amountMinor: Number(t.amountMinor) })),
        payments: {
          items: items.map((x) => ({
            id: x.id,
            recordedAt: x.createdAt,
            paidAt: x.paidAt,
            amountMinor: x.amountMinor,
            currency: x.invoice.currency,
            method: x.method,
            kind: x.kind,
            status: x.status,
            reference: x.reference,
            invoiceId: x.invoiceId,
            invoiceReference: x.invoice.reference,
            studentName: names.get(x.invoice.studentId) ?? null,
            receiptNumber: x.receipts[0]?.number ?? null,
          })),
          total,
          shown: items.length,
        },
      };
    });
  }

  /** Find a pupil to take a payment for — searched in SQL, capped, with a
   *  total, so the desk never loads the whole roll into a dropdown. */
  async searchPupils(p: Principal, q: string): Promise<{ items: Array<{ id: string; name: string }>; total: number }> {
    if (!inFinanceReadScope(p.roles)) throw new NotFoundException("Not found");
    const term = q.trim();
    if (term.length < 2) return { items: [], total: 0 };
    const where = { ...ON_ROLL_STUDENT, name: { contains: likeLiteral(term), mode: "insensitive" as const } };
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const [items, total] = await Promise.all([
        tx.user.findMany({ where, orderBy: [{ name: "asc" }, { id: "asc" }], take: PUPIL_SEARCH_CAP, select: { id: true, name: true } }),
        tx.user.count({ where }),
      ]);
      return { items, total };
    });
  }
}
