// =============================================================================
// A mismatch becomes a case (finance stage 7d)
// =============================================================================
// Real Postgres, settlements imported through SettlementImportService and cases
// worked through ReconciliationCaseService:
//   1. every exception line of an imported settlement opens ONE numbered case;
//      a matched line, or ours-but-not-a-bill, opens none;
//   2. a re-match closes the case of a line the ledger now explains, and a line
//      with a DIFFERENT problem gets a new case (the old one superseded);
//   3. a card payment no settlement covers can be opened as a case once, and a
//      settlement that covers it closes it;
//   4. a case goes only to somebody still here who can work it; the owner is told;
//   5. a person closes it saying what it was, and a closed case never changes —
//      in the service and at the database;
//   6. a write-off is decided by a DIFFERENT fee approver; while it waits the
//      case cannot be resolved; a rejection returns it to work; an approval of a
//      case closed meanwhile is refused;
//   7. the dashboard ages every open case, per currency, and the list's filter
//      does not narrow it;
//   8. another school's case and a parent both get 404; the figures cannot be
//      edited and nothing can be deleted.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "recon-case-e2e-secret-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { WorkflowService } from "../../src/workflow/workflow.service";
import { WorkflowHooksService } from "../../src/workflow/workflow-hooks.service";
import { FeesService } from "../../src/fees/fees.service";
import { AllocationService } from "../../src/fees/allocation.service";
import { SettlementImportService } from "../../src/fees/settlement-import.service";
import { ReconciliationCaseService } from "../../src/fees/reconciliation-case.service";
import { ensureSystemActor } from "../support/system-actor";

jest.setTimeout(240_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a mismatch becomes a case (real Postgres)", () => {
  let admin: Pool;
  let app: Pool;
  let fees: FeesService;
  let settlements: SettlementImportService;
  let cases: ReconciliationCaseService;
  let workflow: WorkflowService;
  const S = randomUUID();
  const OTHER = randomUUID();
  const BURSAR = randomUUID();
  const CLERK = randomUUID();
  const HEAD = randomUUID();
  const LEFT = randomUUID();
  const TEACHER = randomUUID();
  const ADA = randomUUID();
  const PARENT = randomUUID();
  const OTHER_STAFF = randomUUID();
  const MANAGE_ROLE = randomUUID();
  const APPROVE_ROLE = randomUUID();
  const tag = S.slice(0, 6);
  const notifications = { enqueue: jest.fn(async () => ({})), enqueueMany: jest.fn(async () => ({ created: 1, failed: 0 })), notifyPermissionHolders: jest.fn(async () => 0) };
  const MANAGE = ["fee.read", "fee.manage", "fee.reconcile.read", "fee.reconcile.manage", "workflow.create", "workflow.read"];
  const bursar = { schoolId: S, userId: BURSAR, roles: ["bursar"], permissions: MANAGE };
  const clerk = { schoolId: S, userId: CLERK, roles: ["accountant"], permissions: MANAGE };
  const head = { schoolId: S, userId: HEAD, roles: ["principal"], permissions: [...MANAGE, "fee.approve", "workflow.review"] };
  const parent = { schoolId: S, userId: PARENT, roles: ["parent"], permissions: ["fee.read", "fee.reconcile.read"] };
  const otherStaff = { schoolId: OTHER, userId: OTHER_STAFF, roles: ["bursar"], permissions: MANAGE };
  const ref = (s: string) => `${s}-${tag}`;
  let seq = 0;

  const bill = async (school: string, creator: string, total: number) => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO invoice (id,"schoolId","studentId",reference,status,currency,"totalMinor","dueDate","createdById","issuedAt","updatedAt")
       VALUES ($1,$2,$3,$4,'ISSUED','NGN',$5,'2027-01-10'::date,$6,now(),now())`,
      [id, school, school === S ? ADA : creator, `RC-${id.slice(0, 6)}`, total, creator],
    );
    return id;
  };
  const csv = (rows: Array<[string, string, string]>) =>
    ["settlement_id,settled_on,currency,reference,amount,fee", ...rows.map(([sid, r, amount]) => `${sid},2026-10-15,NGN,${r},${amount},0`)].join("\n");
  /** One settlement per file: STL-1, STL-2, … in the order files are imported. */
  const fileOf = (rows: Array<[string, string]>) => {
    const sid = `STL-${++seq}-${tag}`;
    return csv(rows.map(([r, a]) => [sid, r, a]));
  };
  const importFile = (rows: Array<[string, string]>) => settlements.importCsv(bursar as never, { provider: "PAYSTACK", content: fileOf(rows) });
  const casesOf = async (reference: string) =>
    (await admin.query(`SELECT id, number, type, status, resolution, "differenceMinor", "expectedMinor", "actualMinor" FROM reconciliation_case WHERE "schoolId" = $1 AND reference = $2 ORDER BY "createdAt", number`, [S, reference])).rows as Array<{
      id: string; number: string; type: string; status: string; resolution: string | null; differenceMinor: number; expectedMinor: number | null; actualMinor: number;
    }>;
  const settlementOf = async (providerSettlementPrefix: string) =>
    ((await admin.query(`SELECT id FROM settlement WHERE "schoolId" = $1 AND "providerSettlementId" = $2`, [S, providerSettlementPrefix])).rows[0] as { id: string }).id;

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    app = new Pool({ connectionString: APP_URL });
    for (const [id, slug] of [[S, "rc-"], [OTHER, "rco-"]]) {
      await admin.query(`INSERT INTO school (id,name,slug,status,currency,"paymentApprovalThresholdMinor","updatedAt") VALUES ($1,'Recon',$2,'ACTIVE','NGN',1000000000,now())`, [id, slug + id.slice(0, 8)]);
    }
    for (const [u, sch, n, status] of [
      [BURSAR, S, "Bursar Bisi", "ACTIVE"], [CLERK, S, "Clerk Chidi", "ACTIVE"], [HEAD, S, "Head Hauwa", "ACTIVE"], [LEFT, S, "Left Lola", "EXITED"],
      [TEACHER, S, "Teacher Tunde", "ACTIVE"], [ADA, S, "Ada Obi", "ACTIVE"], [PARENT, S, "Mrs Obi", "ACTIVE"], [OTHER_STAFF, OTHER, "Other", "ACTIVE"],
    ]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash",status,"updatedAt") VALUES ($1,$2,$3,$4,'x',$5,now())`, [u, sch, `${u}@rc.test`, n, status]);
    }
    // Who can work a case, and who can approve a write-off, as the database knows it.
    const perm = async (key: string) =>
      ((await admin.query(`INSERT INTO permission (id,key) VALUES (gen_random_uuid(),$1) ON CONFLICT (key) DO UPDATE SET key=EXCLUDED.key RETURNING id`, [key])).rows[0] as { id: string }).id;
    await admin.query(`INSERT INTO role (id,name) VALUES ($1,$2), ($3,$4)`, [MANAGE_ROLE, "rc-manage-" + tag, APPROVE_ROLE, "rc-approve-" + tag]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [MANAGE_ROLE, await perm("fee.reconcile.manage")]);
    await admin.query(`INSERT INTO role_permission ("roleId","permissionId") VALUES ($1,$2)`, [APPROVE_ROLE, await perm("fee.approve")]);
    for (const [u, r] of [[BURSAR, MANAGE_ROLE], [CLERK, MANAGE_ROLE], [HEAD, MANAGE_ROLE], [LEFT, MANAGE_ROLE], [HEAD, APPROVE_ROLE]]) {
      await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, u, r]);
    }
    await ensureSystemActor(admin);

    const tenant = new PrismaTenantService();
    const audit = new AuditLogService();
    const hooks = new WorkflowHooksService();
    workflow = new WorkflowService(tenant as never, hooks, notifications as never, {} as never, audit);
    const allocation = new AllocationService(tenant as never, audit, workflow, hooks, notifications as never);
    const region = { forSchool: async () => ({ currency: "NGN", timezone: "Africa/Lagos", locale: "en-NG" }) };
    fees = new FeesService(tenant as never, audit, notifications as never, { isConfigured: () => false } as never, region as never, allocation);
    cases = new ReconciliationCaseService(tenant as never, audit, workflow, hooks, notifications as never);
    settlements = new SettlementImportService(tenant as never, audit, cases);

    // The ledger.
    await fees.recordPayment(bursar as never, await bill(S, BURSAR, 1_500_000), { amountMinor: 1_500_000, method: "CARD", reference: ref("OK") });
    await fees.recordPayment(bursar as never, await bill(S, BURSAR, 900_000), { amountMinor: 900_000, method: "CARD", reference: ref("SHORT") });
    await admin.query(`INSERT INTO student_credit_entry (id,"schoolId","studentId","deltaMinor",reason,currency,reference) VALUES ($1,$2,$3,50000,'PREPAY','NGN',$4)`, [randomUUID(), S, ADA, ref("CREDIT")]);
    // Held for approval: recorded, not posted — then posted later.
    await admin.query(`UPDATE school SET "paymentApprovalThresholdMinor" = 1 WHERE id = $1`, [S]);
    await fees.recordPayment(bursar as never, await bill(S, BURSAR, 300_000), { amountMinor: 300_000, method: "BANK_TRANSFER", reference: ref("HELD") });
    await admin.query(`UPDATE school SET "paymentApprovalThresholdMinor" = 1000000000 WHERE id = $1`, [S]);
    // A card payment no settlement covers — online, not keyed at the desk.
    const waiting = (await fees.recordPayment(bursar as never, await bill(S, BURSAR, 400_000), { amountMinor: 400_000, method: "CARD", reference: ref("WAIT") })) as { id: string };
    await admin.query(`UPDATE payment SET manual = false WHERE id = $1`, [waiting.id]);
    // Another school's case, for the 404.
    await admin.query(`INSERT INTO settlement (id,"schoolId",provider,"providerSettlementId","settledOn",currency,"grossMinor","feeMinor","netMinor",source,"lineCount") VALUES ($1,$2,'PAYSTACK',$3,'2026-10-15','NGN',100,0,100,'CSV',1)`, [OTHER, OTHER, "O-" + tag]);
    const otherLine = randomUUID();
    await admin.query(`INSERT INTO settlement_transaction (id,"schoolId","settlementId","providerReference",currency,"amountMinor","feeMinor","netMinor","matchStatus") VALUES ($1,$2,$3,$4,'NGN',100,0,100,'UNMATCHED')`, [otherLine, OTHER, OTHER, "O-REF-" + tag]);
    await admin.query(`INSERT INTO reconciliation_case (id,"schoolId",number,type,"settlementTransactionId",currency,"actualMinor","differenceMinor",reason,"updatedAt") VALUES ($1,$2,'RC-OTHER','UNMATCHED',$3,'NGN',100,100,'other school',now())`, [OTHER_CASE, OTHER, otherLine]);
  });
  const OTHER_CASE = randomUUID();

  afterAll(async () => {
    for (const sch of [S, OTHER]) {
      for (const t of ["notification", "audit_log", "workflow_audit_log", "workflow_request", "reconciliation_case", "settlement_transaction", "settlement", "settlement_import", "student_credit_entry", "receipt", "payment_allocation", "payment", "invoice", "document_sequence", "user_role"]) {
        await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [sch]);
      }
    }
    await admin.query(`DELETE FROM role_permission WHERE "roleId" = ANY($1)`, [[MANAGE_ROLE, APPROVE_ROLE]]);
    await admin.query(`DELETE FROM role WHERE id = ANY($1)`, [[MANAGE_ROLE, APPROVE_ROLE]]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = ANY($1) AND id <> '00000000-0000-0000-0000-000000000000'`, [[S, OTHER]]);
    await admin.query(`DELETE FROM school WHERE id = ANY($1)`, [[S, OTHER]]);
    await app.end();
    await admin.end();
    await prisma.$disconnect();
  });

  it("opens ONE numbered case per exception line — none for a match, or ours-but-not-a-bill", async () => {
    const file = fileOf([[ref("OK"), "15000.00"], [ref("SHORT"), "8500.00"], [ref("HELD"), "3000.00"], [ref("CREDIT"), "500.00"], [ref("NOBODY"), "2000.00"]]);
    const r = await settlements.importCsv(bursar as never, { provider: "PAYSTACK", content: file });
    expect(r.casesOpened).toBe(3);
    expect(await casesOf(ref("OK"))).toEqual([]);
    expect(await casesOf(ref("CREDIT"))).toEqual([]);
    const [short] = await casesOf(ref("SHORT"));
    // Short by 4,000: charged 9,000, settled 8,500 — the figure never negative.
    expect(short).toMatchObject({ type: "AMOUNT_MISMATCH", status: "OPEN", expectedMinor: 900_000, actualMinor: 850_000, differenceMinor: 50_000 });
    expect(short.number).toMatch(/^RC-\d{4}-\d{6}$/);
    expect(await casesOf(ref("NOBODY"))).toMatchObject([{ type: "UNMATCHED", differenceMinor: 200_000 }]);
    expect(await casesOf(ref("HELD"))).toMatchObject([{ type: "NOT_POSTED", status: "OPEN" }]);
    // The same file again is the first import: no second case.
    const again = await settlements.importCsv(bursar as never, { provider: "PAYSTACK", content: file });
    expect(again).toMatchObject({ alreadyImported: true, casesOpened: 3 });
    expect(await casesOf(ref("SHORT"))).toHaveLength(1);
  });

  it("re-matching closes a case the ledger now explains — and names a NEW problem in a new case", async () => {
    // The held payment is approved: the line is now matched.
    const held = (await admin.query(`SELECT id FROM payment WHERE "schoolId" = $1 AND reference = $2`, [S, ref("HELD")])).rows[0] as { id: string };
    await fees.approvePayment(head as never, held.id);
    const sid = await settlementOf(`STL-1-${tag}`);
    const r = await settlements.rematch(bursar as never, sid);
    expect(r).toMatchObject({ casesClosed: 1, casesOpened: 0 });
    expect(await casesOf(ref("HELD"))).toMatchObject([{ status: "RESOLVED", resolution: "MATCHED" }]);
    // A re-match with nothing new changes nothing.
    expect(await settlements.rematch(bursar as never, sid)).toMatchObject({ changed: 0, casesClosed: 0, casesOpened: 0 });

    // A line whose problem CHANGES: settled as nobody's, then a payment with
    // that reference is posted for a different amount.
    await importFile([[ref("MORPH"), "1000.00"]]);
    expect(await casesOf(ref("MORPH"))).toMatchObject([{ type: "UNMATCHED", status: "OPEN" }]);
    await fees.recordPayment(bursar as never, await bill(S, BURSAR, 120_000), { amountMinor: 120_000, method: "CARD", reference: ref("MORPH") });
    const r2 = await settlements.rematch(bursar as never, await settlementOf(`STL-${seq}-${tag}`));
    expect(r2).toMatchObject({ casesClosed: 1, casesOpened: 1 });
    expect(await casesOf(ref("MORPH"))).toMatchObject([
      { type: "UNMATCHED", status: "RESOLVED", resolution: "SUPERSEDED" },
      { type: "AMOUNT_MISMATCH", status: "OPEN", expectedMinor: 120_000, actualMinor: 100_000, differenceMinor: 20_000 },
    ]);
  });

  it("opens a 'not yet settled' case once — and the settlement that covers it closes it", async () => {
    const pay = (await admin.query(`SELECT id FROM payment WHERE "schoolId" = $1 AND reference = $2`, [S, ref("WAIT")])).rows[0] as { id: string };
    const first = await cases.openForUnsettledPayment(bursar as never, pay.id);
    expect(first).toMatchObject({ type: "UNSETTLED", status: "OPEN", expectedMinor: 400_000, actualMinor: 0, differenceMinor: 400_000 });
    expect((await cases.openForUnsettledPayment(clerk as never, pay.id)).id).toBe(first.id);
    // A payment that is not a card payment taken online is refused, naming why.
    const ok = (await admin.query(`SELECT id FROM payment WHERE "schoolId" = $1 AND reference = $2`, [S, ref("OK")])).rows[0] as { id: string };
    await expect(cases.openForUnsettledPayment(bursar as never, ok.id)).rejects.toMatchObject({ status: 400 });
    // A FILE one person imported does not close it on its own word — a forged
    // line would hide money that never arrived. It waits for a second fee approver.
    await importFile([[ref("WAIT"), "4000.00"]]);
    const [held] = await casesOf(ref("WAIT"));
    expect(held).toMatchObject({ type: "UNSETTLED", status: "OPEN" });
    const reqId = ((await admin.query(`SELECT "writeOffRequestId" FROM reconciliation_case WHERE id = $1`, [held.id])).rows[0] as { writeOffRequestId: string }).writeOffRequestId;
    expect(reqId).toBeTruthy();
    expect((await cases.detail(bursar as never, held.id)).case.writeOffPending).toBe(true);
    // The importer cannot confirm their own file; a different fee approver can.
    await expect(workflow.review({ ...bursar, permissions: [...MANAGE, "fee.approve", "workflow.review"] } as never, reqId, "APPROVE")).rejects.toBeTruthy();
    await workflow.review(head as never, reqId, "APPROVE");
    expect(await casesOf(ref("WAIT"))).toMatchObject([{ type: "UNSETTLED", status: "RESOLVED", resolution: "MATCHED" }]);
    expect((await cases.detail(bursar as never, held.id)).case).toMatchObject({ resolvedByName: "Head Hauwa", writeOffPending: false });
  });

  it("a settlement file the approver REJECTS leaves its cases open, unlinked, and workable", async () => {
    const late = (await fees.recordPayment(bursar as never, await bill(S, BURSAR, 300_000), { amountMinor: 300_000, method: "CARD", reference: ref("LATE") })) as { id: string };
    await admin.query(`UPDATE payment SET manual = false WHERE id = $1`, [late.id]);
    const c = await cases.openForUnsettledPayment(bursar as never, late.id);
    await importFile([[ref("LATE"), "3000.00"]]);
    const reqId = ((await admin.query(`SELECT "writeOffRequestId" FROM reconciliation_case WHERE id = $1`, [c.id])).rows[0] as { writeOffRequestId: string }).writeOffRequestId;
    expect(reqId).toBeTruthy();
    // While the file waits, nobody closes the case round the approver.
    await expect(cases.requestWriteOff(clerk as never, c.id, "Too late to chase.", "PROVIDER_CORRECTED")).rejects.toMatchObject({ status: 409 });
    await workflow.review(head as never, reqId, "REJECT");
    expect((await cases.detail(bursar as never, c.id)).case).toMatchObject({ status: "OPEN", writeOffPending: false });
  });

  it("gives a case only to somebody still here who can work it — and tells them", async () => {
    const [short] = await casesOf(ref("SHORT"));
    await expect(cases.assign(bursar as never, short.id, LEFT)).rejects.toMatchObject({ status: 400 });
    await expect(cases.assign(bursar as never, short.id, TEACHER)).rejects.toMatchObject({ status: 400 });
    await expect(cases.assign(bursar as never, short.id, OTHER_STAFF)).rejects.toMatchObject({ status: 404 });
    notifications.enqueueMany.mockClear();
    const assigned = await cases.assign(bursar as never, short.id, CLERK);
    expect(assigned).toMatchObject({ status: "ASSIGNED", assignedToId: CLERK, assignedToName: "Clerk Chidi" });
    expect(notifications.enqueueMany).toHaveBeenCalledWith(expect.anything(), [CLERK], expect.objectContaining({ type: "FINANCE_EXCEPTION" }));
    // Taking it yourself tells nobody.
    notifications.enqueueMany.mockClear();
    const [nobody] = await casesOf(ref("NOBODY"));
    await cases.assign(bursar as never, nobody.id, BURSAR);
    expect(notifications.enqueueMany).not.toHaveBeenCalled();
    expect((await cases.assign(bursar as never, nobody.id, null)).status).toBe("OPEN");
    expect((await cases.assignees(bursar as never)).map((a) => a.id).sort()).toEqual([BURSAR, CLERK, HEAD].sort());
  });

  it("closes only with a note saying what it was — and a closed case never changes", async () => {
    const [nobody] = await casesOf(ref("NOBODY"));
    await expect(cases.resolve(bursar as never, nobody.id, "EXPLAINED", "ok")).rejects.toMatchObject({ status: 400 });
    await expect(cases.resolve(bursar as never, nobody.id, "MATCHED", "the system's word, not mine")).rejects.toMatchObject({ status: 400 });
    const done = await cases.resolve(bursar as never, nobody.id, "PROVIDER_CORRECTED", "Paystack reversed the stray credit on 18 Oct.");
    expect(done).toMatchObject({ status: "RESOLVED", resolution: "PROVIDER_CORRECTED", resolvedByName: "Bursar Bisi" });
    await expect(cases.assign(bursar as never, nobody.id, CLERK)).rejects.toMatchObject({ status: 409 });
    await expect(cases.resolve(bursar as never, nobody.id, "EXPLAINED", "changing my mind")).rejects.toMatchObject({ status: 409 });
    // And at the database, whoever asks.
    await expect(admin.query(`UPDATE reconciliation_case SET status = 'OPEN' WHERE id = $1`, [nobody.id])).rejects.toMatchObject({ code: "23514" });
  });

  it("writes off only with a DIFFERENT fee approver — and refuses an approval the case no longer needs", async () => {
    const [short] = await casesOf(ref("SHORT"));
    const w = await cases.requestWriteOff(clerk as never, short.id, "The bank's charge on a foreign card; not recoverable.");
    await expect(cases.requestWriteOff(clerk as never, short.id, "again, please")).rejects.toMatchObject({ status: 409 });
    // While it waits, nobody resolves it round the approver.
    await expect(cases.resolve(clerk as never, short.id, "EXPLAINED", "never mind the write-off")).rejects.toMatchObject({ status: 409 });
    expect((await cases.detail(bursar as never, short.id)).case.writeOffPending).toBe(true);
    // The requester cannot approve their own.
    await expect(workflow.review({ ...clerk, permissions: [...MANAGE, "fee.approve", "workflow.review"] } as never, w.requestId, "APPROVE")).rejects.toBeTruthy();
    await workflow.review(head as never, w.requestId, "APPROVE");
    expect(await cases.detail(bursar as never, short.id)).toMatchObject({ case: { status: "WRITTEN_OFF", resolution: "WRITTEN_OFF", resolvedByName: "Head Hauwa", writeOffPending: false } });

    // A rejection returns it to work.
    const [morph] = (await casesOf(ref("MORPH"))).filter((c) => c.status === "OPEN");
    const w2 = await cases.requestWriteOff(clerk as never, morph.id, "Too small to chase with the provider.");
    await workflow.review(head as never, w2.requestId, "REJECT");
    expect((await cases.detail(bursar as never, morph.id)).case).toMatchObject({ status: "OPEN", writeOffPending: false });

    // Closed by the ledger while a write-off waits: the approval is refused.
    const w3 = await cases.requestWriteOff(clerk as never, morph.id, "Second try, still too small.");
    // The ledger is corrected (a fixture shortcut: the payment and its
    // allocation together, as the deferred allocation check requires).
    const fix = await admin.connect();
    try {
      await fix.query("BEGIN");
      await fix.query(`UPDATE payment SET "amountMinor" = 100000 WHERE "schoolId" = $1 AND reference = $2`, [S, ref("MORPH")]);
      await fix.query(`UPDATE payment_allocation SET "amountMinor" = 100000 WHERE "paymentId" = (SELECT id FROM payment WHERE "schoolId" = $1 AND reference = $2)`, [S, ref("MORPH")]);
      await fix.query("COMMIT");
    } finally {
      fix.release();
    }
    await settlements.rematch(bursar as never, await settlementOf(`STL-2-${tag}`));
    expect((await casesOf(ref("MORPH"))).at(-1)).toMatchObject({ status: "RESOLVED", resolution: "MATCHED" });
    await expect(workflow.review(head as never, w3.requestId, "APPROVE")).rejects.toMatchObject({ status: 400 });
  });

  it("money the school never received is closed only by a DIFFERENT fee approver — however it ended", async () => {
    // One person could take a card payment that never settled and close the
    // trail with a note, while the write-off beside it needed two.
    const gone = (await fees.recordPayment(bursar as never, await bill(S, BURSAR, 250_000), { amountMinor: 250_000, method: "CARD", reference: ref("GONE") })) as { id: string };
    await admin.query(`UPDATE payment SET manual = false WHERE id = $1`, [gone.id]); // taken online, as WAIT is
    const c = await cases.openForUnsettledPayment(bursar as never, gone.id);
    expect(c).toMatchObject({ type: "UNSETTLED", differenceMinor: 250_000, closeNeedsApprover: true });
    await expect(cases.resolve(clerk as never, c.id, "EXPLAINED", "Checked with Paystack, all fine.")).rejects.toThrow(
      /has not received, so closing it is decided by a different fee approver/,
    );
    const req = await cases.requestWriteOff(clerk as never, c.id, "Settled late into the platform account; moved on 20 Oct.", "PROVIDER_CORRECTED");
    expect((await cases.detail(bursar as never, c.id)).case.writeOffPending).toBe(true);
    await expect(workflow.review({ ...clerk, permissions: [...MANAGE, "fee.approve", "workflow.review"] } as never, req.requestId, "APPROVE")).rejects.toBeTruthy();
    await workflow.review(head as never, req.requestId, "APPROVE");
    expect((await cases.detail(bursar as never, c.id)).case).toMatchObject({ status: "RESOLVED", resolution: "PROVIDER_CORRECTED", resolvedByName: "Head Hauwa", writeOffPending: false });
    // Money the provider paid that we do not explain is not missing: one person closes it.
    const [nobody] = await casesOf(ref("NOBODY"));
    expect((await cases.detail(bursar as never, nobody.id)).case.closeNeedsApprover).toBe(false);
  });

  it("ages every open case on the dashboard, per currency — and the list's filter does not narrow it", async () => {
    const before = await cases.summary(bursar as never);
    // Two cases a month and a quarter old.
    await importFile([[ref("OLD1"), "700.00"], [ref("OLD2"), "300.00"]]);
    const [o1] = await casesOf(ref("OLD1"));
    const [o2] = await casesOf(ref("OLD2"));
    await admin.query(`UPDATE reconciliation_case SET "createdAt" = now() - interval '40 days' WHERE id = $1`, [o1.id]);
    await admin.query(`UPDATE reconciliation_case SET "createdAt" = now() - interval '120 days' WHERE id = $1`, [o2.id]);
    await cases.assign(bursar as never, o1.id, BURSAR);
    const s = await cases.summary(bursar as never);
    expect(s.open).toBe(before.open + 2);
    expect(s.mine).toBe(before.mine + 1);
    const bucket = (k: string) => s.ageing.find((b) => b.bucket === k)!;
    expect(bucket("D31_90")).toMatchObject({ count: 1, amounts: [{ currency: "NGN", minor: 70_000 }] });
    expect(bucket("D90_PLUS")).toMatchObject({ count: 1, amounts: [{ currency: "NGN", minor: 30_000 }] });
    expect(s.ageing.reduce((n, b) => n + b.count, 0)).toBe(s.open);
    expect(new Date(s.oldestOpenAt!).getTime()).toBeLessThan(Date.now() - 100 * 86_400_000);
    // The queue: oldest first; filtered in SQL; counted.
    const q = await cases.list(bursar as never, {});
    expect(q.items[0].id).toBe(o2.id);
    expect(q.total).toBe(s.open);
    const mine = await cases.list(bursar as never, { assignee: "me" });
    expect(mine.items.map((c) => c.id)).toEqual([o1.id]);
    expect((await cases.list(bursar as never, { type: "UNMATCHED" })).items.every((c) => c.type === "UNMATCHED")).toBe(true);
    const closed = await cases.list(bursar as never, { view: "closed" });
    expect(closed.items.every((c) => c.status === "RESOLVED" || c.status === "WRITTEN_OFF")).toBe(true);
    // The closed record is a year at a time, anchored on the latest close.
    const thisYear = new Date().getUTCFullYear();
    expect(closed).toMatchObject({ year: thisYear, lastYear: thisYear });
    expect(closed.total).toBe(closed.items.length);
    // A case closed in an earlier year is in THAT year's page, not this one's.
    const [explained] = await casesOf(ref("NOBODY"));
    // A FIXTURE back-dating a closed case, as the superuser: the transition
    // trigger rightly refuses any change to a closed case, the date included.
    await admin.query(`ALTER TABLE reconciliation_case DISABLE TRIGGER reconciliation_case_transition`);
    await admin.query(`UPDATE reconciliation_case SET "resolvedAt" = $2 WHERE id = $1`, [explained.id, new Date(Date.UTC(thisYear - 2, 5, 1))]);
    await admin.query(`ALTER TABLE reconciliation_case ENABLE TRIGGER reconciliation_case_transition`);
    expect((await cases.list(bursar as never, { view: "closed" })).items.map((c) => c.id)).not.toContain(explained.id);
    const back = await cases.list(bursar as never, { view: "closed", year: thisYear - 2 });
    expect(back).toMatchObject({ year: thisYear - 2, firstYear: thisYear - 2, total: 1 });
    expect(back.items.map((c) => c.id)).toEqual([explained.id]);
    expect(s.writtenOffLast30).toBe(1);
    await expect(cases.list(bursar as never, { view: "open", status: "RESOLVED" })).rejects.toMatchObject({ status: 400 });
  });

  it("is 404 to another school and to a parent; the figures cannot be edited, nothing deleted", async () => {
    await expect(cases.detail(bursar as never, OTHER_CASE)).rejects.toMatchObject({ status: 404 });
    await expect(cases.assign(bursar as never, OTHER_CASE, CLERK)).rejects.toMatchObject({ status: 404 });
    await expect(cases.detail(otherStaff as never, (await casesOf(ref("OLD1")))[0].id)).rejects.toMatchObject({ status: 404 });
    await expect(cases.summary(parent as never)).rejects.toMatchObject({ status: 404 });
    const c = await app.connect();
    try {
      for (const [sql, code] of [
        [`UPDATE reconciliation_case SET "differenceMinor" = 0 WHERE "schoolId" = $1`, "42501"],
        [`UPDATE reconciliation_case SET reason = 'fine' WHERE "schoolId" = $1`, "42501"],
        [`DELETE FROM reconciliation_case WHERE "schoolId" = $1`, "42501"],
      ] as const) {
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
        await expect(c.query(sql, [S])).rejects.toMatchObject({ code });
        await c.query("ROLLBACK");
      }
    } finally {
      c.release();
    }
  });
});
