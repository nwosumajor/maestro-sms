// =============================================================================
// A pupil's statement that agrees with the ledger (finance stage 6d)
// =============================================================================
// Built from the same records as every other figure — invoice LINES for what
// was charged, payment ALLOCATIONS for where money went — so it cannot
// disagree with them. Real Postgres, a Lagos school, one pupil's history:
//   1. a bill issued is ONE entry; a late fee and a credit note added later are
//      their OWN dated entries; a draft never appears; a cancelled bill is a
//      credit entry when cancelled;
//   2. a payment is dated when PAID, with its receipt; a move between this
//      pupil's bills is an entry of 0; money moved into credit is shown going
//      off the bill, and the credit held is shown, not netted;
//   3. the running balance and the closing one are exact; a later period opens
//      with everything before it;
//   4. each currency is its own account — dollars never added to naira;
//   5. a payment awaiting approval is listed, not in the balance;
//   6. the period is the SCHOOL's day: 23:30 UTC on 31 March is 1 April in Lagos;
//   7. the pupil, their guardian and the office see it; another parent 404s;
//   8. the PDF carries the same closing figure.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "statement-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { StatementService } from "../../src/fees/statement.service";
import { StatementVerifyService } from "../../src/fees/statement-verify.service";
import { pdfLines } from "../support/pdf-text";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a pupil's statement agrees with the ledger (real Postgres)", () => {
  let admin: Pool;
  let svc: StatementService;
  const S = randomUUID();
  const STAFF = randomUUID();
  const PARENT = randomUUID();
  const OTHER_PARENT = randomUUID();
  const ADA = randomUUID();
  const INV_A = randomUUID();
  const INV_B = randomUUID();
  const INV_C = randomUUID();
  const INV_D = randomUUID();
  const INV_USD = randomUUID();
  const INV_OLD = randomUUID();
  const staff = { schoolId: S, userId: STAFF, roles: ["bursar"], permissions: ["fee.read", "fee.manage"] };
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read"] };
  const otherParent = { schoolId: S, userId: OTHER_PARENT, roles: ["parent"], permissions: ["fee.read"] };
  const pupil = { schoolId: S, userId: ADA, roles: ["student"], permissions: ["fee.read"] };
  const range = { from: "2026-01-01", to: "2026-03-31" };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,currency,timezone,"updatedAt") VALUES ($1,'Statements',$2,'ACTIVE','NGN','Africa/Lagos',now())`, [S, "st-" + S.slice(0, 8)]);
    for (const [u, n] of [[STAFF, "Bursar"], [PARENT, "Mrs Obi"], [OTHER_PARENT, "Mr Bello"], [ADA, "Ada Obi"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@st.test`, n]);
    }
    const role = ((await admin.query(`INSERT INTO role (id,name) VALUES (gen_random_uuid(),'student') ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id`)).rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, ADA, role]);
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, PARENT, ADA]);

    // The history, written as the app writes it (FKs and the allocation
    // trigger skipped for the fixture — this tests the READER).
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL session_replication_role = replica");
      const inv = (id: string, ref: string, cur: string, status: string, issued: string | null, cancelled: string | null = null) =>
        c.query(
          `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","cancelledAt","createdAt","updatedAt")
           VALUES ($1,$2,$3,$4,$5::"InvoiceStatus",$6,0,'2026-06-01'::date,$7,$8::timestamp,$9::timestamp,COALESCE($8::timestamp, now()),now())`,
          [id, S, ADA, ref, status, cur, STAFF, issued, cancelled],
        );
      const line = (invoice: string, desc: string, amount: number, at: string) =>
        c.query(`INSERT INTO invoice_line_item (id,"schoolId","invoiceId",description,"amountMinor","createdAt") VALUES ($1,$2,$3,$4,$5,$6::timestamp)`, [randomUUID(), S, invoice, desc, amount, at]);
      const pay = async (o: { invoice: string; amount: number; kind: string; method: string; status?: string; paidAt: string; ref?: string; allocs?: Array<[string, number, string, string | null]> }) => {
        const id = randomUUID();
        await c.query(
          `INSERT INTO payment (id,"schoolId","invoiceId","amountMinor",method,kind,status,reference,"recordedById","paidAt","createdAt")
           VALUES ($1,$2,$3,$4,$5::"PaymentMethod",$6::"PaymentKind",$7::"PaymentStatus",$8,$9,$10::timestamp,$10::timestamp)`,
          [id, S, o.invoice, o.amount, o.method, o.kind, o.status ?? "POSTED", o.ref ?? null, STAFF, o.paidAt],
        );
        for (const [invoice, amount, at, reason] of o.allocs ?? []) {
          await c.query(
            `INSERT INTO payment_allocation (id,"schoolId","paymentId","invoiceId","amountMinor","allocatedById",reason,"createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamp)`,
            [randomUUID(), S, id, invoice, amount, STAFF, reason, at],
          );
        }
        return id;
      };
      await inv(INV_A, "ST-A", "NGN", "PARTIALLY_PAID", "2026-01-10 10:00:00");
      await line(INV_A, "Tuition", 80_000, "2026-01-10 10:00:00");
      await line(INV_A, "Books", 20_000, "2026-01-10 10:00:00");
      await line(INV_A, "Late fee", 5_000, "2026-02-15 09:00:00");
      await line(INV_A, "Credit note CN-2026-000001", -10_000, "2026-03-01 12:00:00");
      await inv(INV_B, "ST-B", "NGN", "PARTIALLY_PAID", "2026-02-01 08:00:00");
      await line(INV_B, "Boarding", 50_000, "2026-02-01 08:00:00");
      await inv(INV_C, "ST-C", "NGN", "CANCELLED", "2026-03-05 08:00:00", "2026-03-06 08:00:00");
      await line(INV_C, "Trip", 30_000, "2026-03-05 08:00:00");
      await inv(INV_D, "ST-D", "NGN", "DRAFT", null);
      await line(INV_D, "Draft charge", 99_000, "2026-03-07 08:00:00");
      // Cancelled before cancelledAt existed, holding 2,000 paid (pre-F-1).
      await inv(INV_OLD, "ST-OLD", "NGN", "CANCELLED", "2025-06-01 08:00:00");
      await line(INV_OLD, "Old trip", 8_000, "2025-06-01 08:00:00");
      await c.query(`UPDATE invoice SET "updatedAt" = '2025-07-01 08:00:00' WHERE id = $1`, [INV_OLD]);
      await pay({ invoice: INV_OLD, amount: 2_000, kind: "PAYMENT", method: "CASH", paidAt: "2025-06-10 08:00:00", allocs: [[INV_OLD, 2_000, "2025-06-10 08:00:00", null]] });
      await inv(INV_USD, "ST-USD", "USD", "ISSUED", "2026-01-15 08:00:00");
      await line(INV_USD, "Exam fee", 300, "2026-01-15 08:00:00");
      // Cash 60,000 PAID on 20 Jan, applied to A — then 10,000 of it moved to B on 25 Feb.
      const cash = await pay({ invoice: INV_A, amount: 60_000, kind: "PAYMENT", method: "CASH", paidAt: "2026-01-20 11:00:00", ref: "SLIP-1",
        allocs: [[INV_A, 60_000, "2026-01-20 11:05:00", null], [INV_A, -10_000, "2026-02-25 10:00:00", null], [INV_B, 10_000, "2026-02-25 10:00:00", null]] });
      await c.query(`INSERT INTO receipt (id,"schoolId","paymentId",number,"issuedById","verificationCode") VALUES ($1,$2,$3,'RCT-2026-000001',$4,$5)`, [randomUUID(), S, cash, STAFF, "STMT" + S.slice(0, 8).toUpperCase()]);
      // 4,000 of B's money moved into credit on 10 March.
      await pay({ invoice: INV_B, amount: 4_000, kind: "REFUND", method: "OTHER", paidAt: "2026-03-10 09:00:00", allocs: [[INV_B, -4_000, "2026-03-10 09:00:00", "moved to credit"]] });
      await c.query(`INSERT INTO student_credit_entry (id,"schoolId","studentId","deltaMinor",reason,currency) VALUES ($1,$2,$3,4000,'OVERPAYMENT','NGN')`, [randomUUID(), S, ADA]);
      // A payment late on 31 March by UTC — 1 April in Lagos: out of a March statement.
      await pay({ invoice: INV_B, amount: 1_000, kind: "PAYMENT", method: "CASH", paidAt: "2026-03-31 23:30:00", allocs: [[INV_B, 1_000, "2026-03-31 23:30:00", null]] });
      // Awaiting a second signature: listed, not in the balance.
      await pay({ invoice: INV_B, amount: 7_000, kind: "PAYMENT", method: "BANK_TRANSFER", status: "PENDING_APPROVAL", paidAt: "2026-03-20 09:00:00" });
      await c.query("COMMIT");
    } finally {
      c.release();
    }
    svc = new StatementService(new PrismaTenantService() as never, new AuditLogService());
  });

  afterAll(async () => {
    for (const t of ["audit_log", "statement_issue", "receipt", "payment_allocation", "student_credit_entry", "payment", "invoice_line_item", "invoice", "parent_child", "user_role"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  const naira = async (who = staff, r = range) => (await svc.statement(who as never, ADA, r)).currencies.find((c) => c.currency === "NGN")!;

  it("lists bills, later charges and credits, payments, moves and a cancellation — each once, in order, with a running balance", async () => {
    const n = await naira();
    expect(n.lines.map((l) => [l.kind, l.description.replace(/ — .*/, ""), l.amountMinor, l.balanceMinor])).toEqual([
      ["INVOICE", "Invoice ST-A", 100_000, 98_000],
      ["PAYMENT", "Payment received", -60_000, 38_000],
      ["INVOICE", "Invoice ST-B", 50_000, 88_000],
      ["CHARGE", "Late fee", 5_000, 93_000],
      ["MOVED", "Payment moved", 0, 93_000],
      ["CREDIT", "Credit note CN-2026-000001", -10_000, 83_000],
      ["INVOICE", "Invoice ST-C", 30_000, 113_000],
      ["CANCELLED", "Invoice ST-C cancelled", -30_000, 83_000],
      ["MOVED", "Moved from ST-B into credit", 4_000, 87_000],
    ]);
    // Opening: the pre-F-1 bill — 8,000 charged, 2,000 paid, cancelled — leaves
    // -2,000: the family's money on no live bill, owed back to them.
    expect(n).toMatchObject({ openingMinor: -2_000, closingMinor: 87_000 });
    // The two legs (debits charged, credits paid) and the balance agree:
    // opening + debits − credits = closing, and each leg is the sum of its side.
    expect(n.openingMinor + n.debitsMinor - n.creditsMinor).toBe(n.closingMinor);
    expect(n.debitsMinor).toBe(n.lines.filter((l) => l.amountMinor > 0).reduce((t, l) => t + l.amountMinor, 0));
    expect(n.creditsMinor).toBe(n.lines.filter((l) => l.amountMinor < 0).reduce((t, l) => t - l.amountMinor, 0));
    expect(n.creditsMinor).toBeGreaterThan(0);
  });

  it("shows a bill cancelled before cancelledAt existed, dated by its last change, and says money was left on it", async () => {
    const old = await naira(staff, { from: "2025-01-01", to: "2025-12-31" });
    expect(old.lines.map((l) => [l.kind, l.amountMinor, l.balanceMinor])).toEqual([
      ["INVOICE", 8_000, 8_000],
      ["PAYMENT", -2_000, 6_000],
      ["CANCELLED", -8_000, -2_000],
    ]);
    const cancel = old.lines[2];
    expect(new Date(cancel.at).toISOString()).toBe("2025-07-01T08:00:00.000Z");
    expect(cancel.description).toMatch(/left there; refund it or move it to credit/);
    // A cancellation that held nothing says nothing of the kind.
    expect((await naira()).lines.find((l) => l.kind === "CANCELLED")!.description).toBe("Invoice ST-C cancelled");
  });

  it("dates a payment when it was PAID and names its receipt", async () => {
    const p = (await naira()).lines.find((l) => l.kind === "PAYMENT")!;
    expect(new Date(p.at).toISOString()).toBe("2026-01-20T11:00:00.000Z");
    expect(p).toMatchObject({ receiptNumber: "RCT-2026-000001", description: expect.stringMatching(/Cash · ref SLIP-1/) });
  });

  it("never shows a draft, keeps a pending payment out of the balance, and shows credit held without netting it", async () => {
    const n = await naira();
    expect(n.lines.some((l) => /ST-D|Draft/.test(l.description))).toBe(false);
    expect(n).toMatchObject({ awaitingApprovalMinor: 7_000, creditMinor: 4_000 });
  });

  it("closes on the SCHOOL's day — 23:30 UTC on 31 March is 1 April in Lagos — and the next period opens with it all", async () => {
    expect((await naira()).lines.some((l) => l.amountMinor === -1_000)).toBe(false);
    const april = await naira(staff, { from: "2026-04-01", to: "2026-04-30" });
    expect(april).toMatchObject({ openingMinor: 87_000, closingMinor: 86_000 });
    expect(april.lines.map((l) => l.amountMinor)).toEqual([-1_000]);
    const feb = await naira(staff, { from: "2026-02-01", to: "2026-02-28" });
    expect(feb.openingMinor).toBe(38_000);
  });

  it("keeps each currency its own account", async () => {
    const st = await svc.statement(staff as never, ADA, range);
    expect(st.currencies.map((c) => c.currency)).toEqual(["NGN", "USD"]);
    expect(st.currencies[1]).toMatchObject({ closingMinor: 300, lines: [expect.objectContaining({ kind: "INVOICE", amountMinor: 300 })] });
  });

  it("is for the office, the pupil and their guardian — another parent gets 404; a bad period is a 400", async () => {
    for (const who of [staff, parent, pupil]) expect((await naira(who as never)).closingMinor).toBe(87_000);
    await expect(svc.statement(otherParent as never, ADA, range)).rejects.toMatchObject({ status: 404 });
    await expect(svc.statement(staff as never, ADA, { from: "2026-02-30" })).rejects.toMatchObject({ status: 400 });
    await expect(svc.statement(staff as never, ADA, { from: "2026-03-01", to: "2026-02-01" })).rejects.toMatchObject({ status: 400 });
  });

  // WHAT EACH ENTRY WAS FOR — the bill's purpose, the same words as the bill,
  // its emails and PDFs (fees/bill-facts.ts), in the column after Entry.
  it("says what each entry was FOR: the bill's purpose, on the bill and on the payment against it", async () => {
    const n = await naira();
    const bill = n.lines.find((l) => l.kind === "INVOICE" && l.invoiceReference === "ST-A");
    expect(bill?.purpose).toMatch(/Tuition/);
    const paid = n.lines.find((l) => l.kind === "PAYMENT" && (l.invoiceReference ?? "").includes("ST-A"));
    if (paid) expect(paid.purpose).toMatch(/Tuition/);
  });

  // THE QR: one issue per DISTINCT statement, and the public check answers with
  // the figures it printed — under the issuing school only.
  it("issues ONE verification code per distinct statement, and the public check answers with the printed figures", async () => {
    const first = pdfLines((await svc.statementPdf(parent as never, ADA, range)).buffer);
    const again = pdfLines((await svc.statementPdf(parent as never, ADA, range)).buffer);
    const codeOf = (t: string) => (/Verification code ([0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4})/.exec(t) ?? [])[1];
    expect(codeOf(first)).toBeTruthy();
    expect(codeOf(again)).toBe(codeOf(first)); // same statement, same code — downloads do not multiply
    const issued = await admin.query(`SELECT count(*)::int AS n FROM statement_issue WHERE "schoolId" = $1`, [S]);
    expect((issued.rows[0] as { n: number }).n).toBe(1);

    const verify = new StatementVerifyService(new PrismaTenantService() as never, new AuditLogService(), { forSchool: async () => ({ locale: "en-NG", timezone: "Africa/Lagos", currency: "NGN" }) } as never);
    const slug = ((await admin.query(`SELECT slug FROM school WHERE id = $1`, [S])).rows[0] as { slug: string }).slug;
    const out = await verify.verify(slug, codeOf(first)!);
    const n = await naira();
    expect(out).toMatchObject({ studentName: "Ada Obi", from: range.from, to: range.to });
    expect(out.currencies.find((c) => c.currency === "NGN")).toMatchObject({ openingMinor: n.openingMinor, closingMinor: n.closingMinor });
    // Another slug, or a code that is not one, is the same miss.
    await expect(verify.verify("not-a-school", codeOf(first)!)).rejects.toMatchObject({ status: 404 });
    await expect(verify.verify(slug, "AAAA-AAAA-AAAA")).rejects.toMatchObject({ status: 404 });
  });

  it("prints the same closing figure in the PDF", async () => {
    const { buffer, filename } = await svc.statementPdf(parent as never, ADA, range);
    expect(filename).toBe("statement-Ada-Obi-2026-01-01-to-2026-03-31.pdf");
    const text = pdfLines(buffer);
    expect(text).toMatch(/STATEMENT OF ACCOUNT/);
    // (The reader drops pdfkit's CP1252 em dash, so match the words.)
    expect(text).toMatch(/Closing balance.{1,3}owed/);
    // Minor units: 87,000 kobo is NGN 870.00 — the same figure as the JSON.
    expect(text).toMatch(/NGN 870\.00/);
    expect(text).toMatch(/awaiting approval/);
    // The letterhead, the Purpose column and the verification block.
    expect(text).toMatch(/Statements/);
    expect(text).toMatch(/Purpose/);
    expect(text).toMatch(/Verification code/);
  });
});
