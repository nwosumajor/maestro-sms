// =============================================================================
// LeaveService — request routing + the finalized-hook balance logic
// =============================================================================

import { LeaveService } from "../../src/hr/leave.service";
import type { FinalizedRequest } from "../../src/workflow/workflow-hooks.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

function makeService(over: {
  leaveType?: Record<string, unknown> | null;
  leaveTypes?: Array<Record<string, unknown>>;
  balances?: Array<Record<string, unknown>>;
  balance?: Record<string, unknown> | null;
  leaveRequest?: Record<string, unknown> | null;
  document?: Record<string, unknown> | null;
} = {}) {
  const leaveBalanceCreate = jest.fn().mockResolvedValue({});
  const leaveBalanceUpdate = jest.fn().mockResolvedValue({});
  const leaveRequestUpdate = jest.fn().mockResolvedValue({});
  const leaveRequestCreate = jest.fn(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: "lr1", ...data }));
  const tx = {
    leaveType: {
      findFirst: jest.fn().mockResolvedValue(over.leaveType ?? null),
      findMany: jest.fn().mockResolvedValue(over.leaveTypes ?? []),
    },
    leaveBalance: {
      findMany: jest.fn().mockResolvedValue(over.balances ?? []),
      findFirst: jest.fn().mockResolvedValue(over.balance ?? null),
      create: leaveBalanceCreate,
      update: leaveBalanceUpdate,
    },
    leaveRequest: {
      findFirst: jest.fn().mockResolvedValue(over.leaveRequest ?? null),
      findMany: jest.fn().mockResolvedValue([]),
      create: leaveRequestCreate,
      update: leaveRequestUpdate,
    },
    user: { findMany: jest.fn().mockResolvedValue([]) },
    document: { findFirst: jest.fn().mockResolvedValue(over.document ?? null) },
  } as unknown as TenantTx;
  // Both halves, as the real TenantDatabase has: `requestLeave` reads the
  // leave balance read-only to build the summary an APPROVER sees.
  const db = {
    runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx),
    runAsTenantReadOnly: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  // Ordered call log, so a test can assert WHEN the sick note was attached.
  const calls: string[] = [];
  const workflow = {
    createRequest: jest.fn(async () => (calls.push("create"), { id: "wf1" })),
    submit: jest.fn(async () => (calls.push("submit"), {})),
    verifyStoredFile: jest.fn(async (key: string) => (calls.push(`verify:${key}`), { contentType: "application/pdf", sizeBytes: 9, sha256: "abc" })),
    attachVerified: jest.fn(async () => (calls.push("attach"), {})),
  };
  let captured: ((tx: TenantTx, req: FinalizedRequest) => Promise<void>) | undefined;
  const hooks = { onFinalized: jest.fn((h: never) => { captured = h; }), runFinalized: jest.fn() };
  const service = new LeaveService(db as never, audit as never, workflow as never, hooks as never);
  return { service, tx, workflow, calls, audit, leaveRequestCreate, leaveRequestUpdate, leaveBalanceCreate, leaveBalanceUpdate, getHook: () => captured };
}

const p = (userId = "staff"): Principal => ({ schoolId: "A", userId, roles: [], permissions: [] });
const finalized = (state: "APPROVED" | "REJECTED"): FinalizedRequest => ({
  id: "wf1", schoolId: "A", type: "LEAVE", state, payload: {}, initiatorId: "staff",
});

describe("LeaveService", () => {
  it("requestLeave routes through the 3-stage chain and creates a PENDING leave row", async () => {
    const { service, workflow, leaveRequestCreate } = makeService({ leaveType: { id: "t1", name: "Annual" } });
    await service.requestLeave(p(), { leaveTypeId: "t1", startDate: "2026-02-01", endDate: "2026-02-03", days: 3 });
    expect(workflow.createRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ type: "LEAVE", stages: expect.arrayContaining([expect.objectContaining({ key: "HEAD" })]) }),
    );
    expect(leaveRequestCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "PENDING", workflowRequestId: "wf1" }) }),
    );
    expect(workflow.submit).toHaveBeenCalledWith(expect.anything(), "wf1");
  });

  it("requestLeave rejects an unknown leave type (404) and non-positive days (400)", async () => {
    const missing = makeService({ leaveType: null });
    await expect(
      missing.service.requestLeave(p(), { leaveTypeId: "x", startDate: "2026-02-01", endDate: "2026-02-03", days: 3 }),
    ).rejects.toThrow(/not found/i);
    const bad = makeService({ leaveType: { id: "t1", name: "Annual" } });
    await expect(
      bad.service.requestLeave(p(), { leaveTypeId: "t1", startDate: "2026-02-01", endDate: "2026-02-03", days: 0 }),
    ).rejects.toThrow(/positive/i);
  });

  it("a sick note is VERIFIED before anything is raised, and attached before the request is submitted", async () => {
    // The approvers could not open it: the Vault document was reachable only
    // from the applicant's own leave page. It now rides on the approval request.
    const { service, calls, workflow } = makeService({
      leaveType: { id: "t1", name: "Sick" },
      document: { id: "d1", storageKey: "schools/A/documents/d1/note.pdf", title: "Leave attachment — note.pdf" },
    });
    await service.requestLeave(p(), { leaveTypeId: "t1", startDate: "2026-02-01", endDate: "2026-02-03", days: 3, attachmentDocId: "11111111-1111-1111-1111-111111111111" });
    expect(calls).toEqual(["verify:schools/A/documents/d1/note.pdf", "create", "attach", "submit"]);
    expect(workflow.attachVerified).toHaveBeenCalledWith(expect.anything(), "wf1", "schools/A/documents/d1/note.pdf", "Leave attachment — note.pdf", expect.objectContaining({ sha256: "abc" }));
  });

  it("a sick note that fails verification refuses the application — nothing is raised", async () => {
    const { service, workflow } = makeService({
      leaveType: { id: "t1", name: "Sick" },
      document: { id: "d1", storageKey: "schools/A/documents/d1/note.pdf", title: "note" },
    });
    workflow.verifyStoredFile.mockRejectedValueOnce(new Error("The file has not arrived."));
    await expect(
      service.requestLeave(p(), { leaveTypeId: "t1", startDate: "2026-02-01", endDate: "2026-02-03", days: 3, attachmentDocId: "11111111-1111-1111-1111-111111111111" }),
    ).rejects.toThrow(/has not arrived/);
    expect(workflow.createRequest).not.toHaveBeenCalled();
  });

  it("requestLeave rejects an attachment the caller did not upload", async () => {
    const { service } = makeService({ leaveType: { id: "t1", name: "Annual" }, document: null });
    await expect(
      service.requestLeave(p(), { leaveTypeId: "t1", startDate: "2026-02-01", endDate: "2026-02-03", days: 3, attachmentDocId: "11111111-1111-1111-1111-111111111111" }),
    ).rejects.toThrow(/document you uploaded/i);
  });

  it("myBalances synthesises a full-entitlement row when none exists yet", async () => {
    const { service } = makeService({ leaveTypes: [{ id: "t1", name: "Annual", daysPerYear: 20 }], balances: [] });
    const res = await service.myBalances(p());
    expect(res[0]).toMatchObject({ leaveTypeName: "Annual", entitledDays: 20, usedDays: 0, remainingDays: 20 });
  });

  it("the finalized hook marks APPROVED and decrements the balance (in-tx)", async () => {
    const { service, tx, getHook, leaveRequestUpdate, leaveBalanceCreate } = makeService({
      leaveType: { id: "t1", daysPerYear: 20 },
      leaveRequest: { id: "lr1", status: "PENDING", userId: "staff", leaveTypeId: "t1", days: 3, startDate: new Date("2026-02-01") },
      balance: null,
    });
    service.onModuleInit();
    await getHook()!(tx, finalized("APPROVED"));
    expect(leaveRequestUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "APPROVED" } }));
    expect(leaveBalanceCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ usedDays: 3 }) }),
    );
  });

  it("the finalized hook is idempotent: a non-PENDING row is left untouched", async () => {
    const { service, tx, getHook, leaveRequestUpdate } = makeService({
      leaveRequest: { id: "lr1", status: "APPROVED", userId: "staff", leaveTypeId: "t1", days: 3, startDate: new Date("2026-02-01") },
    });
    service.onModuleInit();
    await getHook()!(tx, finalized("REJECTED"));
    expect(leaveRequestUpdate).not.toHaveBeenCalled();
  });
});
