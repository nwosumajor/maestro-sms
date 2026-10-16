// =============================================================================
// Nobody decides their own pay, their own employment, or their own exit
// =============================================================================
// Findings F70 and F11 (Claude Security scan 2026-10-14), plus siblings.
//   F70  the salary checker was compared with the REQUESTER only, never with
//        the employee whose salary moves — a salary approver could approve
//        their own raise. Employment changes and exits had the same gap.
//   F11  one hr.write holder could add an unlimited recurring ALLOWANCE (their
//        own included) that every payroll paid, with no second person.
// =============================================================================

import { SalaryService } from "../../src/hr/salary.service";
import { EmploymentService } from "../../src/hr/employment.service";
import { ExitService } from "../../src/hr/exit.service";
import { CompensationService } from "../../src/hr/compensation.service";

const SCHOOL = "11111111-1111-1111-1111-111111111111";
const P = (userId: string) => ({ schoolId: SCHOOL, userId, roles: ["hr_manager"], permissions: ["hr.write", "hr.salary.approve"] });
const run = (tx: unknown) => ({ runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) });
const notifications = { notifyPermissionHolders: jest.fn(async () => 1) };
const holders = (ids: string[]) => ({ findMany: jest.fn(async () => ids.map((userId) => ({ userId }))) });

beforeAll(() => {
  process.env.DATA_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");
});
afterAll(() => {
  delete process.env.DATA_ENCRYPTION_KEY;
});

describe("F70 — salary", () => {
  const tx = (subject: string) => ({
    employee: { findFirst: jest.fn(async () => ({ id: "emp-1", userId: subject, salaryEnc: null })), update: jest.fn() },
    salaryChangeRequest: {
      create: jest.fn(),
      findFirst: jest.fn(async () => ({ id: "r1", status: "PENDING", requestedById: "requester", employeeId: "emp-1", effectiveDate: null })),
      update: jest.fn(),
    },
    userRole: holders(["requester", "boss", "subject"]),
  });
  const svc = (t: unknown) => new SalaryService(run(t) as never, { record: jest.fn() } as never, notifications as never, { todayInTx: async () => new Date() } as never);

  it("nobody REQUESTS a change to their own salary", async () => {
    const t = tx("me");
    await expect(svc(t).requestChange(P("me") as never, "emp-1", { newSalaryMinor: 1 })).rejects.toMatchObject({ status: 403 });
    expect(t.salaryChangeRequest.create).not.toHaveBeenCalled();
  });

  it("nobody APPROVES a change to their own salary, even raised by someone else", async () => {
    const t = tx("subject");
    await expect(svc(t).decide(P("subject") as never, "r1", true)).rejects.toThrow(/your own salary/);
    expect(t.employee.update).not.toHaveBeenCalled();
  });

  it("a different approver still can", async () => {
    const t = tx("subject");
    await expect(svc(t).decide(P("boss") as never, "r1", true)).resolves.toBeDefined();
  });
});

describe("F70 siblings — employment changes and exits", () => {
  it("nobody requests their own promotion", async () => {
    const t = { employee: { findFirst: jest.fn(async () => ({ id: "e", userId: "me", confirmationStatus: "CONFIRMED" })) }, employmentChangeRequest: { create: jest.fn(), findFirst: jest.fn(async () => null) }, userRole: holders(["a", "b"]) };
    const svc = new EmploymentService(run(t) as never, { record: jest.fn() } as never, notifications as never);
    await expect(svc.request(P("me") as never, { userId: "me", type: "PROMOTION", newJobTitle: "Head" })).rejects.toMatchObject({ status: 403 });
    expect(t.employmentChangeRequest.create).not.toHaveBeenCalled();
  });

  it("nobody decides their own employment change", async () => {
    const t = { employmentChangeRequest: { findFirst: jest.fn(async () => ({ id: "c", status: "PENDING", requestedById: "x", userId: "me", type: "PROMOTION" })), update: jest.fn() }, employee: { findFirst: jest.fn(), update: jest.fn() } };
    const svc = new EmploymentService(run(t) as never, { record: jest.fn() } as never, notifications as never);
    await expect(svc.decide(P("me") as never, "c", true)).rejects.toThrow(/your own employment/);
    expect(t.employee.update).not.toHaveBeenCalled();
  });

  it("nobody decides their own exit (it settles their own final pay)", async () => {
    const t = { staffExit: { findFirst: jest.fn(async () => ({ id: "x", status: "PENDING", initiatedById: "hr", userId: "me" })), updateMany: jest.fn() } };
    const svc = new ExitService(run(t) as never, { record: jest.fn() } as never, {} as never, {} as never, notifications as never, {} as never);
    await expect(svc.decide(P("me") as never, "x", true)).rejects.toThrow(/your own exit/);
    expect(t.staffExit.updateMany).not.toHaveBeenCalled();
  });
});

describe("F11 — pay components are requested, then decided by somebody else", () => {
  const build = (row: Record<string, unknown> | null = null) => {
    const rows: Record<string, unknown>[] = row ? [row] : [];
    const t = {
      employee: { findFirst: jest.fn(async () => ({ id: "e" })) },
      userRole: holders(["clerk", "boss", "subject"]),
      payComponent: {
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          const r = { id: "c1", createdAt: new Date(), removalRequestedById: null, ...data };
          rows.push(r);
          return r;
        }),
        findFirst: jest.fn(async () => rows[0] ?? null),
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(rows[0], data)),
        updateMany: jest.fn(async ({ where, data }: { where: { status: string }; data: Record<string, unknown> }) => {
          if (rows[0]?.status !== where.status) return { count: 0 };
          Object.assign(rows[0], data);
          return { count: 1 };
        }),
      },
    };
    const svc = new CompensationService(run(t) as never, { record: jest.fn() } as never, notifications as never);
    return { svc, t, rows };
  };
  const active = { id: "c1", userId: "subject", kind: "ALLOWANCE", name: "Housing", amountMinor: 100_000, active: true, status: "ACTIVE", createdById: "clerk", removalRequestedById: null, createdAt: new Date() };

  it("never on your own pay", async () => {
    const { svc, t } = build();
    await expect(svc.addComponent(P("me") as never, "me", { kind: "ALLOWANCE", name: "x", amountMinor: 1 })).rejects.toMatchObject({ status: 403 });
    expect(t.payComponent.create).not.toHaveBeenCalled();
  });

  it("an addition is NOT paid until approved", async () => {
    const { svc, rows } = build();
    const dto = await svc.addComponent(P("clerk") as never, "subject", { kind: "ALLOWANCE", name: "Housing", amountMinor: 100_000 });
    expect(dto).toMatchObject({ status: "PENDING_ADD", active: false });
    expect(rows[0]).toMatchObject({ active: false, status: "PENDING_ADD" });
  });

  it("the requester cannot approve it, nor the employee; somebody else can", async () => {
    const { svc, rows } = build();
    await svc.addComponent(P("clerk") as never, "subject", { kind: "ALLOWANCE", name: "Housing", amountMinor: 100_000 });
    await expect(svc.decideComponent(P("clerk") as never, "c1", true)).rejects.toMatchObject({ status: 403 });
    await expect(svc.decideComponent(P("subject") as never, "c1", true)).rejects.toMatchObject({ status: 403 });
    await expect(svc.decideComponent(P("boss") as never, "c1", true)).resolves.toMatchObject({ status: "ACTIVE", active: true });
    expect(rows[0]).toMatchObject({ decidedById: "boss" });
  });

  it("a removal keeps it PAID until approved, then stops it — the row is kept", async () => {
    const { svc, rows, t } = build({ ...active });
    await expect(svc.removeComponent(P("clerk") as never, "c1")).resolves.toMatchObject({ status: "PENDING_REMOVAL", active: true });
    await expect(svc.decideComponent(P("boss") as never, "c1", true)).resolves.toMatchObject({ status: "REMOVED", active: false });
    expect(rows).toHaveLength(1);
    expect((t.payComponent as Record<string, unknown>).delete).toBeUndefined();
  });

  it("two approvers pressing at once decide it once", async () => {
    const { svc } = build({ ...active, status: "PENDING_ADD", active: false });
    await svc.decideComponent(P("boss") as never, "c1", true);
    await expect(svc.decideComponent(P("other") as never, "c1", true)).rejects.toThrow(/no change awaiting|already been decided/);
  });
});
