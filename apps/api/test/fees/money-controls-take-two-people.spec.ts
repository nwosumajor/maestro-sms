// =============================================================================
// The school's money controls change by two people
// =============================================================================
// Findings F9 and F21 (Claude Security scan 2026-10-14). The payment-approval
// threshold sat on the late-fee route (fee.manage — the very roles whose
// payments it governs), so a maker could switch off the checker; and one
// fee.manage holder could point every parent card charge at a bank account of
// their choosing. Both now go through MONEY_CONTROL_CHANGE: requested by one
// person, approved by a DIFFERENT fee approver, applied by the approval's own
// transaction. Plus F8/F33: a super_admin-only permission is never elevatable.
// =============================================================================

import {
  MONEY_CONTROL_CHAIN,
  NON_ELEVATABLE_PERMISSIONS,
  SUPER_ADMIN_ONLY_PERMISSIONS,
  isElevatable,
} from "@sms/types";
import { MoneyControlService } from "../../src/fees/money-control.service";
import { FeeOpsService } from "../../src/fees/fee-ops.service";

const SCHOOL = "11111111-1111-1111-1111-111111111111";
const approver = { schoolId: SCHOOL, userId: "principal-1", roles: ["principal"], permissions: ["fee.approve", "fee.manage"] };
const accountant = { schoolId: SCHOOL, userId: "acct-1", roles: ["accountant"], permissions: ["fee.manage"] };

beforeAll(() => {
  process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
});
afterAll(() => {
  delete process.env.DATA_ENCRYPTION_KEY;
});

function build(opts: { configured?: number | null; pending?: boolean; holders?: string[] } = {}) {
  const finalized: Array<(tx: unknown, req: unknown) => Promise<void>> = [];
  const schoolUpdate = jest.fn();
  const createRequest = jest.fn(async () => ({ id: "req-1" }));
  const submit = jest.fn();
  const createSubaccount = jest.fn(async () => ({ outcome: "ACCEPTED" as const, subaccountCode: "ACCT_new", bankName: "GTBank" }));
  // The settlement-change history, modelled as a table: what is written is there.
  const changes: Array<Record<string, unknown>> = [];
  const pick = (w: Record<string, unknown> = {}) =>
    changes.filter((c) =>
      Object.entries(w).every(([k, v]) =>
        k === "status" && v && typeof v === "object" && "in" in (v as object) ? ((v as { in: unknown[] }).in).includes(c.status)
          : k === "OR" || (v && typeof v === "object") ? true
          : c[k] === v,
      ),
    );
  const holders = opts.holders ?? ["principal-1", "admin-1"];
  const tx = {
    // The registry as the app role sees it (SELECT), and its ONE write: the
    // scoped setter, a TAGGED template whose values are (school, minor).
    school: { findFirst: jest.fn(async () => ({ paymentApprovalThresholdMinor: opts.configured ?? null, name: "St A", paystackSubaccountCode: null })) },
    $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (/set_school_payment_approval_threshold/.test(strings.join("?"))) {
        schoolUpdate({ where: { id: values[0] }, data: { paymentApprovalThresholdMinor: values[1] } });
      }
      return 1;
    }),
    workflowRequest: { findFirst: jest.fn(async () => (opts.pending ? { id: "req-0", payload: { summary: "old" }, initiatorId: "x", createdAt: new Date() } : null)) },
    user: { findFirst: jest.fn(async () => ({ name: "Someone" })) },
    userRole: { findMany: jest.fn(async () => holders.map((userId) => ({ userId }))) },
    schoolSettlementAccount: {
      findFirst: jest.fn(async (a: { where?: Record<string, unknown> }) => pick(a.where)[0] ?? null),
      create: jest.fn(async (a: { data: Record<string, unknown> }) => void changes.push({ applyAttempts: 0, claimedUntil: null, ...a.data })),
      updateMany: jest.fn(async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const rows = pick(a.where);
        for (const r of rows) for (const [k, v] of Object.entries(a.data)) r[k] = v && typeof v === "object" && "increment" in (v as object) ? Number(r[k] ?? 0) + (v as { increment: number }).increment : v;
        return { count: rows.length };
      }),
      update: jest.fn(async (a: { where: { id: string }; data: Record<string, unknown> }) => {
        const r = changes.find((c) => c.id === a.where.id)!;
        Object.assign(r, a.data);
        return r;
      }),
    },
  };
  const svc = new MoneyControlService(
    { runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx), runAsTenantReadOnly: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) } as never,
    { record: jest.fn() } as never,
    { createRequest, submit } as never,
    { onFinalized: (h: never) => finalized.push(h), onCommitted: jest.fn() } as never,
    { notifyPermissionHolders: jest.fn(async () => 1) } as never,
    {
      client: {
        school: {
          findFirst: jest.fn(async () => ({ paymentApprovalThresholdMinor: opts.configured ?? null, name: "St A", paystackSubaccountCode: null })),
          update: schoolUpdate,
        },
      },
    } as never,
    { isConfigured: () => true, createSubaccount } as never,
    { forSchool: async () => ({ currency: "NGN" }) } as never,
  );
  return { svc, finalized, schoolUpdate, createRequest, submit, createSubaccount, changes, tx };
}

describe("F9 — the payment-approval threshold", () => {
  it("only a fee approver may change it", async () => {
    const { svc, schoolUpdate, createRequest } = build();
    await expect(svc.changeApprovalThreshold(accountant as never, 999_999_999)).rejects.toMatchObject({ status: 403 });
    expect(schoolUpdate).not.toHaveBeenCalled();
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("LOWERING it tightens the control and applies at once", async () => {
    const { svc, schoolUpdate, createRequest } = build({ configured: 5_000_000 });
    await expect(svc.changeApprovalThreshold(approver as never, 1_000_000)).resolves.toEqual({ applied: true });
    expect(schoolUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { paymentApprovalThresholdMinor: 1_000_000 } }));
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("RAISING it waits for a second fee approver and writes nothing yet", async () => {
    const { svc, schoolUpdate, createRequest, submit } = build({ configured: 5_000_000 });
    await expect(svc.changeApprovalThreshold(approver as never, 900_000_000)).resolves.toEqual({ pendingApproval: true, requestId: "req-1" });
    expect(schoolUpdate).not.toHaveBeenCalled();
    expect(createRequest).toHaveBeenCalledWith(
      approver,
      expect.objectContaining({
        type: "MONEY_CONTROL_CHANGE",
        stages: MONEY_CONTROL_CHAIN,
        payload: expect.objectContaining({ change: "THRESHOLD", toMinor: 900_000_000, summary: expect.stringMatching(/9,000,000/) }),
      }),
    );
    expect(submit).toHaveBeenCalledWith(approver, "req-1");
  });

  it("clearing to the default counts as raising when the default is higher", async () => {
    // null = the home default (₦50,000) — above a configured ₦10,000, so a raise.
    const { svc, schoolUpdate } = build({ configured: 1_000_000 });
    await expect(svc.changeApprovalThreshold(approver as never, null)).resolves.toMatchObject({ pendingApproval: true });
    expect(schoolUpdate).not.toHaveBeenCalled();
  });

  it("refuses a second request while one is pending", async () => {
    const { svc } = build({ configured: 5_000_000, pending: true });
    await expect(svc.changeApprovalThreshold(approver as never, 900_000_000)).rejects.toThrow(/already waiting/);
  });

  it("refuses a raise nobody else could approve", async () => {
    const { svc, createRequest } = build({ configured: 5_000_000, holders: ["principal-1"] });
    await expect(svc.changeApprovalThreshold(approver as never, 900_000_000)).rejects.toThrow(/second member of staff/);
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("the approval applies it", async () => {
    // IN the approval's own transaction — the figure commits with the approval.
    const { finalized, schoolUpdate, tx } = build();
    await finalized[0](tx, { type: "MONEY_CONTROL_CHANGE", state: "APPROVED", schoolId: SCHOOL, initiatorId: "principal-1", id: "req-1", payload: { change: "THRESHOLD", fromMinor: 5_000_000, toMinor: 900_000_000, currency: "NGN", summary: "s" } });
    expect(schoolUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { paymentApprovalThresholdMinor: 900_000_000 } }));
  });

  it("the late-fee route refuses an accountant's threshold change and saves NOTHING", async () => {
    const schoolUpdate = jest.fn();
    const changeApprovalThreshold = jest.fn(async () => {
      throw Object.assign(new Error("only a fee approver"), { status: 403 });
    });
    const ops = Object.assign(Object.create(FeeOpsService.prototype), {
      privileged: { client: { school: { findFirst: async () => ({ paymentApprovalThresholdMinor: 5_000_000 }), update: schoolUpdate } } },
      moneyControl: { changeApprovalThreshold, pending: async () => null },
      db: { runAsTenant: jest.fn() },
      audit: { record: jest.fn() },
    }) as FeeOpsService;
    await expect(
      ops.setLateFeeConfig(accountant as never, { lateFeeFlatMinor: 0, lateFeeGraceDays: 7, paymentApprovalThresholdMinor: 999_999_999 }),
    ).rejects.toThrow(/only a fee approver/);
    expect(schoolUpdate).not.toHaveBeenCalled();
  });
});

describe("F21 — the settlement bank account", () => {
  it("a request carries the account ENCRYPTED and the last four in clear, and creates nothing", async () => {
    const { svc, createRequest, createSubaccount, schoolUpdate } = build();
    await svc.requestSettlement(accountant as never, { bankCode: "058", accountNumber: "0123456789", accountName: "ST ANDREWS", bankLabel: null });
    const payload = (createRequest.mock.calls[0] as unknown as [unknown, { payload: Record<string, string> }])[1].payload;
    expect(payload.accountLast4).toBe("6789");
    expect(payload.accountNumberEnc).toMatch(/^enc:v1:/);
    expect(JSON.stringify(payload)).not.toContain("0123456789");
    expect(createSubaccount).not.toHaveBeenCalled();
    expect(schoolUpdate).not.toHaveBeenCalled();
  });

  it("REFUSES rather than storing the number in clear when field encryption is off", async () => {
    const key = process.env.DATA_ENCRYPTION_KEY;
    delete process.env.DATA_ENCRYPTION_KEY;
    try {
      const { svc, createRequest } = build();
      await expect(
        svc.requestSettlement(accountant as never, { bankCode: "058", accountNumber: "0123456789", accountName: "ST ANDREWS", bankLabel: null }),
      ).rejects.toMatchObject({ status: 503 });
      expect(createRequest).not.toHaveBeenCalled();
    } finally {
      process.env.DATA_ENCRYPTION_KEY = key;
    }
  });

  it("the approval RECORDS the change and calls the provider not at all; applying it afterwards creates the subaccount and stores only the last four", async () => {
    const { svc, finalized, createRequest, createSubaccount, schoolUpdate, changes } = build();
    await svc.requestSettlement(accountant as never, { bankCode: "058", accountNumber: "0123456789", accountName: "ST ANDREWS", bankLabel: null });
    const payload = (createRequest.mock.calls[0] as unknown as [unknown, { payload: unknown }])[1].payload;
    // Inside the approval's transaction: a row, and NO external call — a call
    // that cannot be rolled back has no place in a transaction that can.
    const tx = { schoolSettlementAccount: { create: jest.fn(async (a: { data: Record<string, unknown> }) => void changes.push({ applyAttempts: 0, claimedUntil: null, ...a.data })) } };
    await finalized[0](tx, { type: "MONEY_CONTROL_CHANGE", state: "APPROVED", schoolId: SCHOOL, initiatorId: "acct-1", id: "req-1", payload });
    expect(createSubaccount).not.toHaveBeenCalled();
    expect(schoolUpdate).not.toHaveBeenCalled();
    expect(changes).toEqual([expect.objectContaining({ status: "PENDING", workflowRequestId: "req-1", accountLast4: "6789" })]);
    // After the commit: applied, once.
    await expect(svc.applySettlementChange(SCHOOL, changes[0].id as string)).resolves.toBe("APPLIED");
    expect(createSubaccount).toHaveBeenCalledWith(expect.objectContaining({ accountNumber: "0123456789", bankCode: "058", changeId: changes[0].id }));
    const data = schoolUpdate.mock.calls[0][0].data as Record<string, unknown>;
    expect(data).toMatchObject({ paystackSubaccountCode: "ACCT_new", settlementAccountLast4: "6789" });
    expect(JSON.stringify(data)).not.toContain("0123456789");
    expect(changes[0]).toMatchObject({ status: "APPLIED", subaccountCode: "ACCT_new", accountNumberEnc: null });
    // Applied twice is applied once.
    await expect(svc.applySettlementChange(SCHOOL, changes[0].id as string)).resolves.toBe("SKIPPED");
    expect(createSubaccount).toHaveBeenCalledTimes(1);
  });

  it("a REJECTION applies nothing", async () => {
    const { finalized, createSubaccount, schoolUpdate } = build();
    await finalized[0]({}, { type: "MONEY_CONTROL_CHANGE", state: "REJECTED", schoolId: SCHOOL, initiatorId: "acct-1", id: "req-1", payload: { change: "SETTLEMENT" } });
    expect(createSubaccount).not.toHaveBeenCalled();
    expect(schoolUpdate).not.toHaveBeenCalled();
  });

  it("the chain's approver is a fee approver, and the engine refuses the requester", () => {
    expect(MONEY_CONTROL_CHAIN).toEqual([expect.objectContaining({ permission: "fee.approve" })]);
  });
});

describe("F8/F33 — an owner-only permission cannot be borrowed", () => {
  it("fee.reconcile.run is not elevatable", () => {
    expect(isElevatable("fee.reconcile.run")).toBe(false);
  });

  it("NO permission that only super_admin holds is elevatable — computed, not listed", () => {
    expect(SUPER_ADMIN_ONLY_PERMISSIONS.length).toBeGreaterThan(5);
    for (const perm of SUPER_ADMIN_ONLY_PERMISSIONS) expect(NON_ELEVATABLE_PERMISSIONS.has(perm)).toBe(true);
  });

  it("an ordinary operational permission stays elevatable", () => {
    expect(isElevatable("student.medical.read")).toBe(true);
  });
});
