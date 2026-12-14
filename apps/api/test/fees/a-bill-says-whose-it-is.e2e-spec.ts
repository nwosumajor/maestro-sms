// =============================================================================
// A bill in the list says whose it is and what it is for
// =============================================================================
// Real Postgres, through FeesService.listInvoices — the list every fees page
// shows:
//   1. each row names the pupil, their admission number and current class, the
//      purpose (the schedule that raised it, or its lines) and the balance;
//   2. the balance is total less what reached the bill (allocations);
//   3. a search finds a bill by its number, the pupil's name or admission number
//      — and a family's search never widens past their own children.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "invoice-identity-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { FeesService } from "../../src/fees/fees.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a bill says whose it is (real Postgres)", () => {
  let admin: Pool;
  let fees: FeesService;
  const S = randomUUID();
  const BURSAR = randomUUID();
  const ADA = randomUUID();
  const ZED = randomUUID();
  const MUM = randomUUID();
  const CLASS = randomUUID();
  const SESSION = randomUUID();
  const SCHEDULE = randomUUID();
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: ["fee.read", "fee.manage"] };
  const mum = { schoolId: S, userId: MUM, roles: ["parent"], permissions: ["fee.read"] };
  const bills: Record<string, string> = {};

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,"updatedAt") VALUES ($1,'Identity',$2,'ACTIVE','NGN',now())`, [S, "bi-" + S.slice(0, 8)]);
    for (const [u, n] of [[BURSAR, "Bursar"], [ADA, "Ada Okafor"], [ZED, "Zed Bello"], [MUM, "Mrs Okafor"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@bi.test`, n]);
    }
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, MUM, ADA]);
    await admin.query(`INSERT INTO student_profile (id,"schoolId","studentId","admissionNumber","updatedAt") VALUES ($1,$2,$3,'ADM-0042',now())`, [randomUUID(), S, ADA]);
    await admin.query(`INSERT INTO class (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'SS 2 Science',now())`, [CLASS, S]);
    await admin.query(`INSERT INTO enrollment (id,"schoolId","classId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, CLASS, ADA]);
    await admin.query(`INSERT INTO academic_session (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'2026/2027',now())`, [SESSION, S]);
    await admin.query(`INSERT INTO fee_schedule (id,"schoolId",name,"sessionId",currency,"dueDate","lineageId","createdById","updatedAt") VALUES ($1,$2,'First term fees',$3,'NGN','2026-10-01',$1,$4,now())`, [SCHEDULE, S, SESSION, BURSAR]);
    const bill = async (ref: string, student: string, total: number, lines: string[], scheduleId: string | null = null) => {
      const id = randomUUID();
      bills[ref] = id;
      await admin.query(
        `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","scheduleId","updatedAt") VALUES ($1,$2,$3,$4,'ISSUED','NGN',$5,'2026-10-01',$6,$7,now())`,
        [id, S, student, ref, total, BURSAR, scheduleId],
      );
      // Each line a second apart, in the order given. Inserted back to back they
      // could share a millisecond, and the tie then fell to the random id — so
      // "the first line" was October in one run and November in the next.
      for (const [i, l] of lines.entries()) {
        await admin.query(
          `INSERT INTO invoice_line_item (id,"schoolId","invoiceId",description,"amountMinor","createdAt") VALUES ($1,$2,$3,$4,1000, now() + ($5 || ' seconds')::interval)`,
          [randomUUID(), S, id, l, String(i)],
        );
      }
    };
    await bill("BI-TERM", ADA, 50_000, ["Tuition", "Lab"], SCHEDULE);
    await bill("BI-BUS", ADA, 8_000, ["School bus — October", "School bus — November", "Bus pass card"]);
    await bill("BI-ZED", ZED, 5_000, ["Uniform"]);
    // 20,000 paid against the term bill through ONE payment spread over two bills.
    const pay = randomUUID();
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query(`INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,"recordedById",status) VALUES ($1,$2,$3,23000,'CASH',$4,'POSTED')`, [pay, S, bills["BI-BUS"], BURSAR]);
      await c.query(`INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById") VALUES ($1,$2,$3,$4,20000,$5),($6,$2,$3,$7,3000,$5)`, [randomUUID(), S, pay, bills["BI-TERM"], BURSAR, randomUUID(), bills["BI-BUS"]]);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) };
    const quiet = { enqueue: async () => ({}), enqueueMany: async () => ({ created: 0, failed: 0 }) };
    fees = new FeesService(new PrismaTenantService() as never, new AuditLogService(), quiet as never, { isConfigured: () => false } as never, region as never, {} as never);
  });

  afterAll(async () => {
    for (const t of ["audit_log", "payment_allocation", "receipt", "payment", "invoice_line_item", "invoice", "fee_schedule", "academic_session", "enrollment", "class", "student_profile", "parent_child"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  type Row = { reference: string; studentName: string | null; admissionNumber: string | null; className: string | null; purpose: string; paidMinor: number; balanceMinor: number };
  const list = async (who: unknown, q?: string) => ((await fees.listInvoices(who as never, { q })).items as Row[]);

  it("names the pupil, their admission number and class, what the bill is for, and its balance", async () => {
    const rows = Object.fromEntries((await list(bursar)).map((r) => [r.reference, r]));
    expect(rows["BI-TERM"]).toMatchObject({ studentName: "Ada Okafor", admissionNumber: "ADM-0042", className: "SS 2 Science", purpose: "First term fees", paidMinor: 20_000, balanceMinor: 30_000 });
    expect(rows["BI-BUS"]).toMatchObject({ purpose: "School bus — October, School bus — November, Bus pass card" /* one definition: fees/bill-facts.ts purposeOf */, paidMinor: 3_000, balanceMinor: 5_000 });
    expect(rows["BI-ZED"]).toMatchObject({ studentName: "Zed Bello", admissionNumber: null, className: null, purpose: "Uniform", balanceMinor: 5_000 });
  });

  it("finds a bill by its number, the pupil's name or the admission number", async () => {
    expect((await list(bursar, "BI-ZED")).map((r) => r.reference)).toEqual(["BI-ZED"]);
    expect((await list(bursar, "okafor")).map((r) => r.reference).sort()).toEqual(["BI-BUS", "BI-TERM"]);
    expect((await list(bursar, "ADM-0042")).map((r) => r.reference).sort()).toEqual(["BI-BUS", "BI-TERM"]);
    // A PREFIX of any word of the name — the surname as well as the first name.
    expect((await list(bursar, "oka")).map((r) => r.reference).sort()).toEqual(["BI-BUS", "BI-TERM"]);
    expect((await list(bursar, "ada oka")).map((r) => r.reference).sort()).toEqual(["BI-BUS", "BI-TERM"]);
    expect((await list(bursar, "ada bello")).map((r) => r.reference)).toEqual([]);
    // A bill number, typed in lower case, as a prefix.
    expect((await list(bursar, "bi-t")).map((r) => r.reference)).toEqual(["BI-TERM"]);
    // …or by its END, the way a bill number is read off a parent's copy.
    expect((await list(bursar, "-zed")).map((r) => r.reference)).toEqual(["BI-ZED"]);
    expect((await list(bursar, "us")).map((r) => r.reference)).toEqual(["BI-BUS"]);
    // A LIKE wildcard typed in a search is a character, not "everything".
    expect(await list(bursar, "%")).toEqual([]);
    expect(await list(bursar, "_")).toEqual([]);
    // A renamed pupil is found by the NEW name and not the old one — the
    // trigger on "user" keeps the name's words true, whoever renames them.
    await admin.query(`UPDATE "user" SET name = 'Zed Adeyemi' WHERE id = $1`, [ZED]);
    expect((await list(bursar, "adey")).map((r) => r.reference)).toEqual(["BI-ZED"]);
    expect(await list(bursar, "bello")).toEqual([]);
  });

  it("a search pages like the list does — every match once, newest first, then nothing", async () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 5; i++) {
      const page = await fees.listInvoices(bursar as never, { q: "oka", limit: 1, cursor });
      seen.push(...(page.items as Row[]).map((r) => r.reference));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen.sort()).toEqual(["BI-BUS", "BI-TERM"]);
  });

  it("a family's search never widens past their own children", async () => {
    expect((await list(mum, "Zed")).map((r) => r.reference)).toEqual([]);
    expect((await list(mum, "BI-ZED")).map((r) => r.reference)).toEqual([]);
    expect((await list(mum)).map((r) => r.reference).sort()).toEqual(["BI-BUS", "BI-TERM"]);
  });
});
