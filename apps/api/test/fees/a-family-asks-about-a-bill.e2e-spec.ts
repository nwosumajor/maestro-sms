// =============================================================================
// A family asks about a bill (finance stage 8c)
// =============================================================================
// Real Postgres, through FeeQueryService:
//   1. a guardian raises a numbered question about their child's bill — whose
//      money it is comes from the bill (or the payment), never from the request;
//      the people who can answer are told;
//   2. nobody raises one about somebody else's child — another family, or the
//      office on a family's behalf, gets 404;
//   3. the office's reply makes it ANSWERED and tells the family; a family reply
//      makes it OPEN again and tells whoever is handling it; a family reads "the
//      school", not a name;
//   4. the office's queue is oldest first and counts what waits on the school;
//      a family sees only their own children's questions;
//   5. an auditor can read and cannot answer;
//   6. once closed, nothing more is said — in the service and at the database —
//      and the thread can never be edited;
//   7. a family can have at most MAX_OPEN_FEE_QUERIES open at once.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "fee-query-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { MAX_OPEN_FEE_QUERIES } from "@sms/types";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { FeeQueryService } from "../../src/fees/fee-query.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a family asks about a bill (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let svc: FeeQueryService;
  const S = randomUUID();
  const MUM = randomUUID();
  const DAD = randomUUID();
  const STRANGER = randomUUID();
  const ADA = randomUUID();
  const KID2 = randomUUID();
  const BURSAR = randomUUID();
  const AUDITOR = randomUUID();
  const ROLE = randomUUID();
  const notifications = { enqueue: jest.fn(async () => ({})), enqueueMany: jest.fn(async () => ({ created: 1, failed: 0 })) };
  const mum = { schoolId: S, userId: MUM, roles: ["parent"], permissions: ["fee.read"] };
  const stranger = { schoolId: S, userId: STRANGER, roles: ["parent"], permissions: ["fee.read"] };
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read", "fee.manage"] };
  const auditor = { schoolId: S, userId: AUDITOR, roles: ["auditor"], permissions: ["fee.read"] };
  let tuition = "";
  let payment = "";
  let qid = "";

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'Queries',$2,'ACTIVE','NGN',now())`, [S, "fq-" + S.slice(0, 8)]);
    for (const [u, n] of [[MUM, "Mrs Obi"], [DAD, "Mr Obi"], [STRANGER, "Mr Eze"], [ADA, "Ada Obi"], [KID2, "Chidi Eze"], [BURSAR, "Bursar Bisi"], [AUDITOR, "Auditor"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@fq.test`, n]);
    }
    for (const [p, c] of [[MUM, ADA], [DAD, ADA], [STRANGER, KID2]]) {
      await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, p, c]);
    }
    // The office, as the database knows it: who holds fee.manage.
    const perm = ((await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),'fee.manage') ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`)).rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2)`, [ROLE, "fq-office-" + ROLE.slice(0, 8)]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [ROLE, perm]);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, BURSAR, ROLE]);
    tuition = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","updatedAt") VALUES ($1,$2,$3,'FQ-TUITION','ISSUED','NGN',50000,'2026-09-01',$4,now())`,
      [tuition, S, ADA, BURSAR],
    );
    payment = randomUUID();
    await admin.query(
      `WITH p AS (INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById",status) VALUES ($1,$2,$3,20000,'CARD',$4,'POSTED') RETURNING id)
       INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") SELECT gen_random_uuid(),$2,p.id,$3,20000,$4 FROM p`,
      [payment, S, tuition, BURSAR],
    );
    svc = new FeeQueryService(new PrismaTenantService() as never, new AuditLogService(), notifications as never);
  });

  afterAll(async () => {
    for (const t of ["audit_log", "fee_query_message", "fee_query", "document_sequence", "payment_allocation", "payment", "invoice", "parent_child", "user_role"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM role_permission WHERE "roleId" = $1`, [ROLE]);
    await admin.query(`DELETE FROM role WHERE id = $1`, [ROLE]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  it("a guardian raises a numbered question about their child's bill — whose money comes from the bill — and the office is told", async () => {
    notifications.enqueueMany.mockClear();
    // A pupil id that is NOT the bill's is ignored: the bill says whose it is.
    const q = await svc.raise(mum as never, { studentId: KID2, invoiceId: tuition, category: "WRONG_AMOUNT", message: "The tuition is 5,000 more than last term." });
    expect(q).toMatchObject({ status: "OPEN", studentId: ADA, invoiceReference: "FQ-TUITION", messageCount: 1, raisedByName: "Mrs Obi" });
    expect(q.number).toMatch(/^FQ-\d{4}-\d{6}$/);
    expect(notifications.enqueueMany).toHaveBeenCalledWith(expect.anything(), [BURSAR], expect.objectContaining({ type: "FEE_QUERY" }));
    // About a payment: the bill comes from the payment.
    const onPayment = await svc.raise(mum as never, { paymentId: payment, category: "PAID_NOT_SHOWN", message: "My card was charged and the receipt never came." });
    expect(onPayment).toMatchObject({ invoiceId: tuition, paymentId: payment, studentId: ADA });
    qid = q.id;
  });

  it("nobody raises one about somebody else's child — another family, or the office on a family's behalf", async () => {
    await expect(svc.raise(stranger as never, { invoiceId: tuition, category: "OTHER", message: "Asking about a child that is not mine." })).rejects.toMatchObject({ status: 404 });
    await expect(svc.raise(stranger as never, { paymentId: payment, category: "OTHER", message: "Asking about a payment that is not mine." })).rejects.toMatchObject({ status: 404 });
    // With a bill it is not on, too: whose it is is asked FIRST, so another
    // family's payment and an unknown one get the same answer — a 400 here told
    // a parent that payment exists.
    await expect(svc.raise(stranger as never, { paymentId: payment, invoiceId: randomUUID(), category: "OTHER", message: "Probing for a payment id." })).rejects.toMatchObject({ status: 404 });
    await expect(svc.raise(bursar as never, { invoiceId: tuition, category: "OTHER", message: "The office does not raise these." })).rejects.toMatchObject({ status: 404 });
    await expect(svc.detail(stranger as never, qid)).rejects.toMatchObject({ status: 404 });
  });

  it("an office reply makes it ANSWERED and tells the family; a family reply makes it OPEN and tells whoever has it", async () => {
    notifications.enqueueMany.mockClear();
    const answered = await svc.reply(bursar as never, qid, "The new term added the science lab fee — see line 3.");
    expect(answered).toMatchObject({ status: "ANSWERED", assignedToName: "Bursar Bisi" });
    const [, to] = notifications.enqueueMany.mock.calls[0] as unknown as [unknown, string[]];
    expect(to.sort()).toEqual([DAD, MUM].sort());
    notifications.enqueueMany.mockClear();
    const back = await svc.reply(mum as never, qid, "We were told there would be no lab fee this year.");
    expect(back.status).toBe("OPEN");
    expect(notifications.enqueueMany).toHaveBeenCalledWith(expect.anything(), [BURSAR], expect.objectContaining({ type: "FEE_QUERY" }));
    // The family reads "the school"; the office reads the name.
    const asFamily = await svc.detail(mum as never, qid);
    expect(asFamily.messages.map((m) => [m.fromFamily, m.authorName])).toEqual([[true, "Mrs Obi"], [false, null], [true, "Mrs Obi"]]);
    expect(asFamily).toMatchObject({ isFamily: true, canAnswer: false });
    expect((await svc.detail(bursar as never, qid)).messages[1].authorName).toBe("Bursar Bisi");
  });

  it("the office's queue is oldest first and counts what waits on the school; a family sees only their own", async () => {
    const office = await svc.list(bursar as never, {});
    expect(office.items[0].id).toBe(qid);
    expect(office.waitingOnSchool).toBe(2);
    expect((await svc.list(mum as never, {})).items.map((q) => q.studentId)).toEqual([ADA, ADA]);
    expect((await svc.list(stranger as never, {})).items).toEqual([]);
  });

  it("an auditor reads, and cannot answer or close — and the read leaves a trace the family's own does not", async () => {
    const reads = async () =>
      ((await admin.query(`SELECT "actorId" FROM audit_log WHERE "schoolId" = $1 AND action = 'fee.query.read' AND "entityId" = $2`, [S, qid])).rows as Array<{ actorId: string }>).map((r) => r.actorId);
    const before = await reads();
    expect((await svc.detail(auditor as never, qid)).canAnswer).toBe(false);
    await svc.detail(mum as never, qid);
    expect((await reads()).slice(before.length)).toEqual([AUDITOR]);
    await expect(svc.reply(auditor as never, qid, "Not mine to answer.")).rejects.toMatchObject({ status: 404 });
    await expect(svc.close(auditor as never, qid)).rejects.toMatchObject({ status: 404 });
  });

  it("once closed nothing more is said — in the service and at the database — and the thread is never edited", async () => {
    const closed = await svc.close(mum as never, qid);
    expect(closed.status).toBe("CLOSED");
    await expect(svc.reply(bursar as never, qid, "One more thing")).rejects.toMatchObject({ status: 409 });
    const c = await app.connect();
    try {
      for (const [sql, args, code] of [
        [`INSERT INTO fee_query_message (id,"schoolId","queryId","authorId","fromFamily",body) VALUES (gen_random_uuid(),$1,$2,$3,false,'late')`, [S, qid, BURSAR], "23514"],
        [`UPDATE fee_query_message SET body = 'edited' WHERE "queryId" = $1`, [qid], "42501"],
        [`UPDATE fee_query SET category = 'OTHER' WHERE id = $1`, [qid], "42501"],
        [`DELETE FROM fee_query WHERE id = $1`, [qid], "42501"],
      ] as const) {
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
        await expect(c.query(sql, [...args])).rejects.toMatchObject({ code });
        await c.query("ROLLBACK");
      }
    } finally {
      c.release();
    }
    const closedNow = await svc.list(bursar as never, { view: "closed" });
    expect(closedNow.items.map((q) => q.id)).toContain(qid);
    // The office's closed record is a year at a time, anchored on the latest close.
    const thisYear = new Date().getUTCFullYear();
    expect(closedNow).toMatchObject({ year: thisYear, lastYear: thisYear });
    await admin.query(`ALTER TABLE fee_query DISABLE TRIGGER fee_query_transition`);
    await admin.query(`UPDATE fee_query SET "closedAt" = $2 WHERE id = $1`, [qid, new Date(Date.UTC(thisYear - 1, 5, 1))]);
    await admin.query(`ALTER TABLE fee_query ENABLE TRIGGER fee_query_transition`);
    // Not in THIS year's page…
    expect((await svc.list(bursar as never, { view: "closed", year: thisYear })).items.map((q) => q.id)).not.toContain(qid);
    expect((await svc.list(bursar as never, { view: "closed", year: thisYear - 1 })).items.map((q) => q.id)).toEqual([qid]);
    // …and with no year asked, the page opens on the year of the LATEST close
    // (now last year), never on an empty "this year".
    expect(await svc.list(bursar as never, { view: "closed" })).toMatchObject({ year: thisYear - 1, firstYear: thisYear - 1, lastYear: thisYear - 1, total: 1 });
    // A family's own questions are read whole, whatever year they closed in.
    expect((await svc.list(mum as never, { view: "closed" })).items.map((q) => q.id)).toContain(qid);
  });

  it(`a family can have at most ${MAX_OPEN_FEE_QUERIES} questions open at once`, async () => {
    const dad = { schoolId: S, userId: DAD, roles: ["parent"], permissions: ["fee.read"] };
    for (let i = 0; i < MAX_OPEN_FEE_QUERIES; i++) await svc.raise(dad as never, { studentId: ADA, category: "OTHER", message: `Question number ${i + 1} about the account.` });
    await expect(svc.raise(dad as never, { studentId: ADA, category: "OTHER", message: "One question too many." })).rejects.toMatchObject({ status: 409 });
  });
});
