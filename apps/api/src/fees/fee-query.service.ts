// =============================================================================
// A family's question about a bill or a payment (finance stage 8c)
// =============================================================================
// "Report a problem". A guardian or the pupil raises a question about one of
// their bills or payments (or their account in general); the finance office
// answers; either side replies; either side closes it, the thread kept.
//
//   WHO   a family member about their OWN child's money (the guardian link, or
//         the pupil themself), and the finance office about anybody's. Anybody
//         else: 404, the same answer an unknown id gets.
//   STATE OPEN = waiting on the school, ANSWERED = waiting on the family — so the
//         office's queue shows what is waiting on IT, not every conversation.
//   TOLD  a new question reaches the people who can answer it (still here, with
//         fee.manage); a school reply reaches the family; a family reply
//         reaches whoever is handling it. Best-effort, after the write commits.
// =============================================================================

import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import {
  FEES_PERMISSIONS,
  FEE_QUERY_CATEGORIES,
  FEE_QUERY_CATEGORY_LABELS,
  FEE_QUERY_MESSAGE_MAX,
  MAX_OPEN_FEE_QUERIES,
  inFinanceReadScope,
  type FeeQueryCategory,
  type FeeQueryDetailDto,
  type FeeQueryDto,
  type FeeQueryPageDto,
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
import { NotificationService } from "../notifications/notification.service";
import { holdersOf } from "../common/approvers";
import { reserveDocumentNumbers } from "./invoice-number";
import { closedYearWindow, type ClosedYearWindow } from "./closed-year";

const PAGE_SIZE = 50;
const OPEN = ["OPEN", "ANSWERED"];
const DAY_MS = 86_400_000;
/** A thread longer than this is shown from its most recent messages. */
const THREAD_MAX = 300;

type QueryRow = {
  id: string;
  number: string;
  category: string;
  status: string;
  studentId: string;
  invoiceId: string | null;
  paymentId: string | null;
  raisedById: string;
  assignedToId: string | null;
  lastMessageAt: Date;
  closedAt: Date | null;
  createdAt: Date;
};

@Injectable()
export class FeeQueryService {
  private readonly logger = new Logger("FeeQuery");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly notifications: NotificationService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /** The finance office, answering as the school. */
  private canAnswer(p: Principal): boolean {
    return inFinanceReadScope(p.roles) && p.permissions.includes(FEES_PERMISSIONS.FEE_MANAGE);
  }

  /** The pupils whose money this caller may ask about: their children, and themself if a pupil. */
  private async familyOf(tx: TenantTx, p: Principal): Promise<string[]> {
    const links = await tx.parentChild.findMany({ where: { parentId: p.userId }, select: { studentId: true } });
    return [...new Set([...links.map((l) => l.studentId), ...(p.roles.includes("student") ? [p.userId] : [])])];
  }

  /** SECURITY: the question, if the caller may read it — 404 otherwise, the same as an unknown id. */
  private async readable(tx: TenantTx, p: Principal, id: string): Promise<{ row: QueryRow; isFamily: boolean }> {
    const row = await tx.feeQuery.findFirst({ where: { id } });
    if (!row) throw new NotFoundException("Question not found");
    const family = (await this.familyOf(tx, p)).includes(row.studentId);
    if (!family && !inFinanceReadScope(p.roles)) throw new NotFoundException("Question not found");
    return { row, isFamily: family };
  }

  // ---------------------------------------------------------------------------
  // Raise
  // ---------------------------------------------------------------------------

  async raise(
    p: Principal,
    input: { studentId?: string; invoiceId?: string; paymentId?: string; category: string; message: string },
  ): Promise<FeeQueryDto> {
    if (!(FEE_QUERY_CATEGORIES as readonly string[]).includes(input.category)) {
      throw new BadRequestException(`category must be one of ${FEE_QUERY_CATEGORIES.join(", ")}`);
    }
    const body = (input.message ?? "").trim();
    if (body.length < 5) throw new BadRequestException("Say what the problem is.");
    if (body.length > FEE_QUERY_MESSAGE_MAX) throw new BadRequestException(`Keep it under ${FEE_QUERY_MESSAGE_MAX} characters.`);
    const created = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      // WHAT it is about, and WHOSE money that is — from the bill or payment
      // itself, never from a pupil id the caller sent alongside it.
      let studentId = input.studentId ?? null;
      let invoiceId = input.invoiceId ?? null;
      const paymentId = input.paymentId ?? null;
      const family = await this.familyOf(tx, p);
      if (paymentId) {
        const pay = await tx.payment.findFirst({ where: { id: paymentId }, select: { invoiceId: true, invoice: { select: { studentId: true } } } });
        // Whose it is BEFORE whether it matches the bill: answered the other way
        // round, another family's payment got a 400 and an unknown id a 404 —
        // which told a parent that payment exists. One refusal for both.
        if (!pay || !family.includes(pay.invoice.studentId)) throw new NotFoundException("Not found");
        if (invoiceId && invoiceId !== pay.invoiceId) throw new BadRequestException("That payment is not on that bill.");
        invoiceId = pay.invoiceId;
        studentId = pay.invoice.studentId;
      } else if (invoiceId) {
        const inv = await tx.invoice.findFirst({ where: { id: invoiceId }, select: { studentId: true } });
        if (!inv) throw new NotFoundException("Not found");
        studentId = inv.studentId;
      }
      if (!studentId) throw new BadRequestException("Say which child, bill or payment this is about.");
      // A family member about their OWN child's money. The office answers
      // questions; it does not raise them on a family's behalf.
      if (!family.includes(studentId)) throw new NotFoundException("Not found");
      const open = await tx.feeQuery.count({ where: { raisedById: p.userId, status: { in: OPEN } } });
      if (open >= MAX_OPEN_FEE_QUERIES) {
        throw new ConflictException(`You have ${open} questions still open — add to one of those, or close one the school has answered.`);
      }
      const [number] = await reserveDocumentNumbers(tx, p.schoolId, "FEE_QUERY", 1);
      const now = new Date();
      const row = await tx.feeQuery.create({
        data: { schoolId: p.schoolId, number, category: input.category, studentId, invoiceId, paymentId, raisedById: p.userId, lastMessageAt: now, createdAt: now },
      });
      await tx.feeQueryMessage.create({ data: { schoolId: p.schoolId, queryId: row.id, authorId: p.userId, fromFamily: true, body, createdAt: now } });
      await this.audit.record(
        { actorId: p.userId, action: "fee.query.raised", entity: "fee_query", entityId: row.id, schoolId: p.schoolId, metadata: { number, category: input.category, studentId, invoiceId, paymentId } },
        tx,
      );
      const answerers = await holdersOf(tx, FEES_PERMISSIONS.FEE_MANAGE);
      return { dto: (await this.toDtos(tx, [row]))[0], answerers };
    });
    await this.tell(p, created.answerers.filter((id) => id !== p.userId), {
      title: `Question ${created.dto.number} from a family`,
      // The inbox carries no links — the message says where to go.
      body: `${FEE_QUERY_CATEGORY_LABELS[input.category as FeeQueryCategory]}${created.dto.invoiceReference ? ` — ${created.dto.invoiceReference}` : ""}: "${body.slice(0, 160)}" Answer it under Fees → Family questions.`,
      queryId: created.dto.id,
    });
    return created.dto;
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /**
   * The office: every question, open ones OLDEST first (the oldest has waited
   * longest), closed ones newest closed first. A family: their own children's,
   * most recent conversation first. Paged and counted in SQL.
   */
  async list(p: Principal, opts: { view?: "open" | "closed"; page?: number; year?: number }): Promise<FeeQueryPageDto> {
    const view = opts.view ?? "open";
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const office = inFinanceReadScope(p.roles);
      const family = office ? null : await this.familyOf(tx, p);
      const none = { view, items: [], total: 0, page, pageSize: PAGE_SIZE, waitingOnSchool: null, year: null, firstYear: null, lastYear: null };
      if (family && family.length === 0) return none;
      // The OFFICE's closed record grows with the school's age — read a year
      // at a time (79 ms and growing as one count at ten years). A family's own
      // questions are a handful and are read whole.
      let window: ClosedYearWindow | null = null;
      if (office && view === "closed") {
        const [newest, oldest] = await Promise.all([
          tx.feeQuery.findFirst({ where: { status: "CLOSED" }, orderBy: [{ closedAt: "desc" }, { id: "desc" }], select: { closedAt: true } }),
          tx.feeQuery.findFirst({ where: { status: "CLOSED" }, orderBy: [{ closedAt: "asc" }, { id: "asc" }], select: { closedAt: true } }),
        ]);
        window = await closedYearWindow(tx, p.schoolId, newest?.closedAt, oldest?.closedAt, opts.year);
        if (!window) return { ...none, waitingOnSchool: await tx.feeQuery.count({ where: { status: "OPEN" } }) };
      }
      const where: Prisma.FeeQueryWhereInput = {
        status: view === "open" ? { in: OPEN } : "CLOSED",
        ...(family ? { studentId: { in: family } } : {}),
        ...(window ? { closedAt: { gte: window.from, lt: window.to } } : {}),
      };
      const orderBy: Prisma.FeeQueryOrderByWithRelationInput[] = family
        ? [{ lastMessageAt: "desc" }, { id: "desc" }]
        : view === "open"
          ? [{ createdAt: "asc" }, { id: "asc" }]
          : [{ closedAt: "desc" }, { id: "desc" }];
      const [rows, total, waiting] = await Promise.all([
        tx.feeQuery.findMany({ where, orderBy, skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE }),
        tx.feeQuery.count({ where }),
        office ? tx.feeQuery.count({ where: { status: "OPEN" } }) : Promise.resolve(null),
      ]);
      return {
        view,
        items: await this.toDtos(tx, rows),
        total,
        page,
        pageSize: PAGE_SIZE,
        waitingOnSchool: waiting,
        year: window?.year ?? null,
        firstYear: window?.firstYear ?? null,
        lastYear: window?.lastYear ?? null,
      };
    });
  }

  async detail(p: Principal, id: string): Promise<FeeQueryDetailDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const { row, isFamily } = await this.readable(tx, p, id);
      // A family's question about a minor's money, read by somebody other than
      // that family — the office, the auditor, the board — leaves a trace, as
      // the statement beside it does. The family reading their own does not.
      if (!isFamily) {
        await this.audit.record(
          { actorId: p.userId, action: "fee.query.read", entity: "fee_query", entityId: id, schoolId: p.schoolId, metadata: { number: row.number, studentId: row.studentId } },
          tx,
        );
      }
      // The most recent THREAD_MAX, shown oldest first.
      const recent = await tx.feeQueryMessage.findMany({ where: { queryId: id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: THREAD_MAX });
      const messages = recent.reverse();
      const names = await tx.user.findMany({ where: { id: { in: [...new Set(messages.map((m) => m.authorId))] } }, select: { id: true, name: true } });
      const nameOf = new Map(names.map((u) => [u.id, u.name]));
      return {
        query: (await this.toDtos(tx, [row]))[0],
        messages: messages.map((m) => ({
          id: m.id,
          body: m.body,
          fromFamily: m.fromFamily,
          // A family reads "the school", not a member of staff by name — the
          // office answers as one.
          authorName: m.fromFamily || !isFamily ? (nameOf.get(m.authorId) ?? null) : null,
          createdAt: m.createdAt,
        })),
        canAnswer: this.canAnswer(p),
        isFamily,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Reply and close
  // ---------------------------------------------------------------------------

  async reply(p: Principal, id: string, message: string): Promise<FeeQueryDto> {
    const body = (message ?? "").trim();
    if (body.length < 1) throw new BadRequestException("Write a reply.");
    if (body.length > FEE_QUERY_MESSAGE_MAX) throw new BadRequestException(`Keep it under ${FEE_QUERY_MESSAGE_MAX} characters.`);
    const out = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await tx.$executeRaw`SELECT id FROM fee_query WHERE id = ${id}::uuid FOR UPDATE`;
      const { row, isFamily } = await this.readable(tx, p, id);
      const asSchool = !isFamily && this.canAnswer(p);
      if (!isFamily && !asSchool) throw new NotFoundException("Question not found");
      if (row.status === "CLOSED") throw new ConflictException(`${row.number} is closed — raise a new question.`);
      const now = new Date();
      await tx.feeQueryMessage.create({ data: { schoolId: p.schoolId, queryId: id, authorId: p.userId, fromFamily: isFamily, body, createdAt: now } });
      const after = await tx.feeQuery.update({
        where: { id },
        data: {
          // Whose turn it is now.
          status: isFamily ? "OPEN" : "ANSWERED",
          lastMessageAt: now,
          // The first member of staff to answer is the one handling it.
          ...(asSchool && !row.assignedToId ? { assignedToId: p.userId } : {}),
        },
      });
      await this.audit.record(
        { actorId: p.userId, action: "fee.query.replied", entity: "fee_query", entityId: id, schoolId: p.schoolId, metadata: { number: row.number, asSchool } },
        tx,
      );
      // WHO hears: the family for a school reply (whoever raised it and the
      // pupil's guardians); for a family reply, whoever is handling it if still
      // here, else everybody who can answer.
      let to: string[];
      if (asSchool) {
        const guardians = await tx.parentChild.findMany({ where: { studentId: row.studentId }, select: { parentId: true } });
        to = [...new Set([row.raisedById, ...guardians.map((g) => g.parentId)])];
      } else {
        const answerers = await holdersOf(tx, FEES_PERMISSIONS.FEE_MANAGE);
        to = row.assignedToId && answerers.includes(row.assignedToId) ? [row.assignedToId] : answerers;
      }
      return { dto: (await this.toDtos(tx, [after]))[0], to: to.filter((u) => u !== p.userId), asSchool };
    });
    await this.tell(p, out.to, {
      title: out.asSchool ? `The school answered ${out.dto.number}` : `${out.dto.number}: the family replied`,
      body: `"${body.slice(0, 160)}" ${out.asSchool ? "Read and reply under Fees → Your questions about fees." : "Open it under Fees → Family questions."}`,
      queryId: id,
    });
    return out.dto;
  }

  async close(p: Principal, id: string): Promise<FeeQueryDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await tx.$executeRaw`SELECT id FROM fee_query WHERE id = ${id}::uuid FOR UPDATE`;
      const { row, isFamily } = await this.readable(tx, p, id);
      if (!isFamily && !this.canAnswer(p)) throw new NotFoundException("Question not found");
      if (row.status === "CLOSED") return (await this.toDtos(tx, [row]))[0];
      const after = await tx.feeQuery.update({ where: { id }, data: { status: "CLOSED", closedAt: new Date(), closedById: p.userId } });
      await this.audit.record(
        { actorId: p.userId, action: "fee.query.closed", entity: "fee_query", entityId: id, schoolId: p.schoolId, metadata: { number: row.number, byFamily: isFamily } },
        tx,
      );
      return (await this.toDtos(tx, [after]))[0];
    });
  }

  // ---------------------------------------------------------------------------

  private async tell(p: Principal, to: string[], m: { title: string; body: string; queryId: string }): Promise<void> {
    if (to.length === 0) return;
    try {
      await this.notifications.enqueueMany(this.ctx(p), to, { type: "FEE_QUERY", title: m.title, body: m.body, data: { feeQueryId: m.queryId } });
    } catch (err) {
      // Best-effort: a notification failure never undoes what was said.
      this.logger.error(`fee question notification failed: ${String(err)}`);
    }
  }

  /** A page of questions in a few batched reads — never a query per row. */
  private async toDtos(tx: TenantTx, rows: QueryRow[]): Promise<FeeQueryDto[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const invoiceIds = rows.map((r) => r.invoiceId).filter((x): x is string => Boolean(x));
    const [counts, firsts, invoices] = await Promise.all([
      tx.feeQueryMessage.groupBy({ by: ["queryId"], where: { queryId: { in: ids } }, _count: { _all: true } }),
      // Each question's FIRST message, for the list — one row per question.
      tx.$queryRaw<Array<{ queryId: string; body: string }>>`
        SELECT DISTINCT ON ("queryId") "queryId", body FROM fee_query_message
         WHERE "queryId" = ANY(${ids}::uuid[]) ORDER BY "queryId", "createdAt", id`,
      invoiceIds.length ? tx.invoice.findMany({ where: { id: { in: invoiceIds } }, select: { id: true, reference: true } }) : Promise.resolve([]),
    ]);
    const people = [...new Set(rows.flatMap((r) => [r.studentId, r.raisedById, r.assignedToId]).filter((x): x is string => Boolean(x)))];
    const users = await tx.user.findMany({ where: { id: { in: people } }, select: { id: true, name: true } });
    const nameOf = new Map(users.map((u) => [u.id, u.name]));
    const countOf = new Map(counts.map((c) => [c.queryId, c._count._all]));
    const firstOf = new Map(firsts.map((f) => [f.queryId, f.body]));
    const refOf = new Map(invoices.map((i) => [i.id, i.reference]));
    const now = Date.now();
    return rows.map((r) => ({
      id: r.id,
      number: r.number,
      category: r.category,
      status: r.status,
      studentId: r.studentId,
      studentName: nameOf.get(r.studentId) ?? null,
      invoiceId: r.invoiceId,
      invoiceReference: r.invoiceId ? (refOf.get(r.invoiceId) ?? null) : null,
      paymentId: r.paymentId,
      raisedByName: nameOf.get(r.raisedById) ?? null,
      assignedToName: r.assignedToId ? (nameOf.get(r.assignedToId) ?? null) : null,
      preview: (firstOf.get(r.id) ?? "").slice(0, 200),
      messageCount: countOf.get(r.id) ?? 0,
      lastMessageAt: r.lastMessageAt,
      ageDays: Math.max(0, Math.floor(((r.closedAt?.getTime() ?? now) - r.createdAt.getTime()) / DAY_MS)),
      createdAt: r.createdAt,
      closedAt: r.closedAt,
    }));
  }
}
