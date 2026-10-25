/**
 * An approved settlement account is applied to the provider ONCE — after the
 * approval commits, retried until it lands, and never as a second subaccount.
 *
 * It used to be created INSIDE the approval's transaction, with the school's
 * code written through a connection that commits on its own: a failure after
 * the provider call left the school on the new account with the approval
 * "pending", and approving again made a second subaccount. Every change also
 * made a NEW subaccount and forgot the old code. Driven against real Postgres,
 * with the provider modelled on its contract: an answer can be lost after the
 * provider acted.
 */
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma, PrismaClient } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { MoneyControlService } from "../../src/fees/money-control.service";
import { encryptField } from "../../src/foundation/field-crypto";
import { ensureSystemActor } from "../support/system-actor";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a settlement account is applied once (real Postgres)", () => {
  let admin: Pool;
  let privileged: PrismaClient;
  let svc: MoneyControlService;
  const S = randomUUID();
  // The provider: what it has made, by code, and the metadata it was given.
  const made = new Map<string, { bank: string; account: string; changeId: string }>();
  let next = 0;
  let script: "OK" | "LOST_AFTER_CREATE" | "REFUSE" = "OK";
  const paystack = {
    isConfigured: () => true,
    createSubaccount: jest.fn(async (i: { bankCode: string; accountNumber: string; changeId: string }) => {
      if (script === "REFUSE") return { outcome: "REJECTED" as const, error: "Paystack refused it: Account details are invalid" };
      const code = `ACCT_${++next}`;
      made.set(code, { bank: i.bankCode, account: i.accountNumber, changeId: i.changeId });
      if (script === "LOST_AFTER_CREATE") return { outcome: "UNKNOWN" as const, error: "no answer from Paystack (timeout)" };
      return { outcome: "ACCEPTED" as const, subaccountCode: code, bankName: "GTBank" };
    }),
    updateSubaccount: jest.fn(async (code: string, i: { bankCode: string; accountNumber: string; changeId: string }) => {
      made.set(code, { bank: i.bankCode, account: i.accountNumber, changeId: i.changeId });
      return { outcome: "ACCEPTED" as const, subaccountCode: code, bankName: "Access Bank" };
    }),
    findSubaccountByChange: jest.fn(async (changeId: string) => {
      for (const [code, v] of made) if (v.changeId === changeId) return { subaccountCode: code, bankName: "GTBank" };
      return "NONE" as const;
    }),
  };
  const change = async (last4: string, account: string, status = "PENDING", updatedAgo = 0) => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO school_settlement_account (id,"schoolId","workflowRequestId",status,"bankCode","accountLast4","accountName","accountNumberEnc","updatedAt")
       VALUES ($1,$2,$3,$4,'058',$5,'ST A',$6, now() - ($7 || ' minutes')::interval)`,
      [id, S, randomUUID(), status, last4, encryptField(account, S), String(updatedAgo)],
    );
    return id;
  };
  const rows = async () =>
    (await admin.query(`SELECT id, status, "subaccountCode", "accountNumberEnc" IS NULL AS cleared, "lastError" FROM school_settlement_account WHERE "schoolId" = $1 ORDER BY "createdAt"`, [S])).rows as Array<{
      id: string; status: string; subaccountCode: string | null; cleared: boolean; lastError: string | null;
    }>;
  const school = async () => (await admin.query(`SELECT "paystackSubaccountCode" AS code, "settlementAccountLast4" AS l4 FROM school WHERE id = $1`, [S])).rows[0] as { code: string | null; l4: string | null };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await ensureSystemActor(admin);
    await admin.query(`INSERT INTO school (id,name,slug,status,"updatedAt") VALUES ($1,'Applied once',$2,'ACTIVE',now())`, [S, "ao-" + S.slice(0, 8)]);
    privileged = new PrismaClient({ datasourceUrl: ADMIN_URL });
    const hooks = { onFinalized: () => undefined, onCommitted: () => undefined };
    svc = new MoneyControlService(
      new PrismaTenantService() as never,
      new AuditLogService(),
      {} as never,
      hooks as never,
      { notifyPermissionHolders: jest.fn(async () => 0) } as never,
      { client: privileged } as never,
      paystack as never,
      {} as never,
    );
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM audit_log WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school_settlement_account WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await privileged.$disconnect();
    await prisma.$disconnect();
  });

  it("an answer lost AFTER the provider created it is retried by FINDING that subaccount — never a second", async () => {
    const id = await change("6789", "0123456789");
    script = "LOST_AFTER_CREATE";
    await expect(svc.applySettlementChange(S, id)).resolves.toBe("FAILED");
    expect((await rows())[0]).toMatchObject({ status: "FAILED", cleared: false, lastError: expect.stringMatching(/no answer/) });
    expect(await school()).toEqual({ code: null, l4: null }); // nothing switched yet
    script = "OK";
    await expect(svc.applySettlementChange(S, id)).resolves.toBe("APPLIED");
    expect(paystack.createSubaccount).toHaveBeenCalledTimes(1); // found, not made again
    expect(made.size).toBe(1);
    expect(await school()).toEqual({ code: "ACCT_1", l4: "6789" });
    expect((await rows())[0]).toMatchObject({ status: "APPLIED", subaccountCode: "ACCT_1", cleared: true });
    // Applied twice is applied once.
    await expect(svc.applySettlementChange(S, id)).resolves.toBe("SKIPPED");
  });

  it("a later change UPDATES the same subaccount in place — the code, and everything keyed on it, stays", async () => {
    const id = await change("4321", "9876544321");
    await expect(svc.applySettlementChange(S, id)).resolves.toBe("APPLIED");
    expect(paystack.updateSubaccount).toHaveBeenCalledWith("ACCT_1", expect.objectContaining({ accountNumber: "9876544321" }));
    expect(paystack.createSubaccount).toHaveBeenCalledTimes(1);
    expect(await school()).toEqual({ code: "ACCT_1", l4: "4321" });
    expect((await rows()).map((r) => r.status)).toEqual(["SUPERSEDED", "APPLIED"]);
  });

  it("a definite NO is terminal: nothing changes, the number is not kept, and the school may ask again", async () => {
    // A school with no subaccount yet, so the path is a CREATE the provider refuses.
    await admin.query(`UPDATE school SET "paystackSubaccountCode" = NULL WHERE id = $1`, [S]);
    script = "REFUSE";
    const id = await change("1111", "1111111111");
    await expect(svc.applySettlementChange(S, id)).resolves.toBe("REJECTED");
    expect((await rows()).at(-1)).toMatchObject({ status: "REJECTED", cleared: true, lastError: expect.stringMatching(/Account details are invalid/) });
    // Terminal: the sweep leaves it alone, and the one-change-at-a-time rule does not count it.
    await expect(svc.applySettlementChange(S, id)).resolves.toBe("SKIPPED");
    await expect(change("2222", "2222222222")).resolves.toBeTruthy();
    script = "OK";
    await admin.query(`UPDATE school SET "paystackSubaccountCode" = 'ACCT_1' WHERE id = $1`, [S]);
  });

  it("one change at a time — the database refuses a second while one is still being applied", async () => {
    // The previous test left one PENDING (····2222).
    await expect(change("3333", "3333333333")).rejects.toMatchObject({ code: "23505" });
  });

  it("the sweep applies what did not land, and reports it", async () => {
    await admin.query(`UPDATE school_settlement_account SET "updatedAt" = now() - interval '10 minutes' WHERE "schoolId" = $1 AND status = 'PENDING'`, [S]);
    const r = await svc.recoverSettlementChanges("MANUAL");
    expect(r).toMatchObject({ failed: 0 });
    expect(r.applied).toBeGreaterThanOrEqual(1);
    expect(await school()).toEqual({ code: "ACCT_1", l4: "2222" });
  });
});
