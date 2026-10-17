// =============================================================================
// The finance tier: bursar, cashier, auditor — and the one definition of who
// sees all billing (finance stage 1, docs/plans/INVOICE-PAYMENT-EXTENSION.md)
// =============================================================================

import { ForbiddenException } from "@nestjs/common";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  FINANCE_OFFICE_ROLES,
  FINANCE_READ_ROLES,
  ROLE_PERMISSIONS,
  isElevatable,
  permissionsForRoles,
} from "@sms/types";
import { stripComments } from "../support/strip-comments";
import { FeesService } from "../../src/fees/fees.service";
import { apiRoutes } from "../support/api-routes";
import { WorkflowService } from "../../src/workflow/workflow.service";

describe("what each finance role may do", () => {
  const perms = (role: string) => permissionsForRoles([role]);

  it("the bursar is the finance office's approver: accountant + fee.approve", () => {
    for (const p of permissionsForRoles(["accountant"])) expect([p, perms("bursar").includes(p)]).toEqual([p, true]);
    expect(perms("bursar")).toContain("fee.approve");
  });

  it("the cashier records payments and nothing that changes money otherwise", () => {
    const c = perms("cashier");
    expect(c).toContain("fee.payment.record");
    for (const p of ["fee.manage", "fee.approve", "fee.reconcile.run", "billing.manage", "rbac.manage"]) {
      expect([p, c.includes(p)]).toEqual([p, false]);
    }
  });

  it("the auditor mutates nothing and cannot ask to", () => {
    const a = perms("auditor");
    expect(a).toEqual(expect.arrayContaining(["fee.read", "security.audit.read"]));
    // No write, approve, record, run or manage permission of any kind — and no
    // route to borrowing one.
    const mutating = a.filter((p) => /\.(manage|write|approve|record|run|request|create|import)\b|\.payment\./.test(p));
    expect(mutating).toEqual([]);
    expect(a).not.toContain("security.elevation.request");
  });

  it("approving money stays non-elevatable, so the cashier cannot borrow the second signature", () => {
    expect(isElevatable("fee.approve")).toBe(false);
  });

  it("both scopes name only roles that exist", () => {
    for (const r of [...FINANCE_READ_ROLES, ...FINANCE_OFFICE_ROLES]) expect([r, r in ROLE_PERMISSIONS]).toEqual([r, true]);
    // The office is inside the read scope — told about money, and able to see it.
    for (const r of FINANCE_OFFICE_ROLES) expect((FINANCE_READ_ROLES as readonly string[]).includes(r)).toBe(true);
    // And never the platform roles: no standing scope over a school's data.
    expect([...FINANCE_READ_ROLES]).not.toContain("super_admin");
  });
});

describe("a cashier's payment always waits for a second person", () => {
  const build = (permissions: string[]) => {
    const created: Array<{ data: Record<string, unknown> }> = [];
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      invoice: { findFirst: async () => ({ id: "inv", status: "ISSUED", totalMinor: 10_000_000, currency: "NGN", studentId: "s1", reference: "INV-1" }) },
      payment: {
        aggregate: async () => ({ _sum: { amountMinor: 0 } }),
        findMany: async () => [],
        create: async (a: { data: Record<string, unknown> }) => (created.push(a), { id: "pay-1", ...a.data }),
      },
      // A tiny payment, far below any threshold the school could have set.
      school: { findFirst: async () => ({ paymentApprovalThresholdMinor: 100_000_000, currency: "NGN" }) },
    };
    const svc = Object.assign(Object.create(FeesService.prototype), {
      db: { runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) },
      log: jest.fn(),
      paidMinor: async () => 0,
      pendingMinor: async () => 0,
      notifyPaymentReceipt: jest.fn(),
      notifyGuardians: jest.fn(),
      refreshInvoiceStatus: jest.fn(),
    }) as FeesService;
    return { svc, created };
  };
  const P = (permissions: string[]) => ({ schoolId: "s", userId: "u", roles: [], permissions }) as never;

  it("records a small payment as PENDING_APPROVAL for a record-only holder", async () => {
    const { svc, created } = build(["fee.read", "fee.payment.record"]);
    await svc.recordPayment(P(["fee.read", "fee.payment.record"]), "inv", { amountMinor: 1_000, method: "CASH" }).catch(() => undefined);
    expect(created[0]?.data.status).toBe("PENDING_APPROVAL");
  });

  it("the same payment by a fee.manage holder posts as before (below the threshold)", async () => {
    const { svc, created } = build(["fee.read", "fee.manage"]);
    await svc.recordPayment(P(["fee.read", "fee.manage"]), "inv", { amountMinor: 1_000, method: "CASH" }).catch(() => undefined);
    expect(created[0]?.data.status).toBe("POSTED");
  });

  it("refuses a cashier's refund outright", async () => {
    const { svc, created } = build(["fee.read", "fee.payment.record"]);
    await expect(
      svc.recordPayment(P(["fee.read", "fee.payment.record"]), "inv", { amountMinor: 1_000, method: "CASH", kind: "REFUND" }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(created).toHaveLength(0);
  });

  it("the route opens for either permission", () => {
    const r = apiRoutes().find((x) => x.method === "POST" && x.path === "/invoices/:id/payments");
    expect(r?.permissions).toEqual(expect.arrayContaining(["FEES_PERMISSIONS.FEE_MANAGE", "FEES_PERMISSIONS.FEE_PAYMENT_RECORD"]));
  });
});

describe("the finance role sets are written once", () => {
  // They were written TEN times, in two meanings, and had drifted (search left
  // out junior_admin, receipts left out board, two notify lists left out the
  // principal, five inline copies still listed super_admin). Every finance
  // service now reads the shared constants; this fails on an eleventh copy.
  const SRC = join(__dirname, "../../src");
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((f) => {
      const p = join(d, f);
      return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") && !p.endsWith(".spec.ts") ? [p] : [];
    });
  const files = [...walk(join(SRC, "fees")), ...walk(join(SRC, "payments")), join(SRC, "search/search.service.ts")];

  it("scans the finance sources", () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it("no finance source lists a finance role set by hand", () => {
    const offenders = files.filter((f) => {
      const s = stripComments(readFileSync(f, "utf8"));
      // An array or Set literal naming the accountant beside another staff
      // role is a hand-kept copy of one of the two shared scopes.
      return /\[\s*"accountant"\s*,\s*"(school_admin|principal|bursar)"/.test(s);
    });
    expect(offenders.map((f) => f.replace(SRC, "src"))).toEqual([]);
  });
});

describe("the bursar opens money-control stages — and nothing else in the inbox", () => {
  it("the review route admits fee.approve beside workflow.review", () => {
    const r = apiRoutes().find((x) => x.method === "POST" && x.path === "/workflows/:id/review");
    expect(r?.permissions).toEqual(expect.arrayContaining(["WORKFLOW_PERMISSIONS.REVIEW", "FEES_PERMISSIONS.FEE_APPROVE"]));
  });

  it("…so the ENGINE refuses a single-stage decision to anyone without workflow.review", async () => {
    // Without this, widening the route would let a bursar approve any unstaged
    // request — an admin appointment among them. Driven through the engine.
    const request = { id: "w1", type: "ADMIN_APPOINTMENT", state: "PENDING_REVIEW", initiatorId: "maker", payload: {}, stages: [], currentStage: 0, approvals: [] };
    const make = () => {
      const tx = {
        workflowAttachment: { findMany: async () => [], groupBy: async () => [], count: async () => 0 },
        workflowRequest: {
          findFirst: jest.fn().mockResolvedValue(request),
          findMany: jest.fn().mockResolvedValue([]),
          update: jest.fn().mockResolvedValue({}),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        workflowAuditLog: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
        user: { findFirst: jest.fn().mockResolvedValue({ id: "x", name: "X", status: "ACTIVE" }) },
      };
      const db = { runAsTenant: (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) };
      const hooks = { runFinalized: jest.fn(), runCommitted: jest.fn() };
      const svc = new WorkflowService(db as never, hooks as never, { enqueueMany: jest.fn() } as never, {} as never, { record: async () => undefined } as never);
      return { svc, tx };
    };
    const bursar = { schoolId: "A", userId: "bursar", roles: ["bursar"], permissions: ["fee.approve", "workflow.read"] };
    const { svc, tx } = make();
    await expect(svc.review(bursar as never, "w1", "APPROVE")).rejects.toThrow(/not a reviewer/);
    expect(tx.workflowRequest.updateMany).not.toHaveBeenCalled();
    // A real reviewer still gets past this check (whatever the engine then decides).
    const reviewer = { schoolId: "A", userId: "head", roles: ["school_admin"], permissions: ["workflow.review"] };
    const second = make();
    const err = await second.svc.review(reviewer as never, "w1", "APPROVE").catch((e: Error) => e);
    expect(String((err as Error | undefined)?.message ?? "")).not.toMatch(/not a reviewer/);
  });
});
