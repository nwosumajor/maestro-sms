// =============================================================================
// PendingApprovalsService — unified approvals inbox scoping tests
// =============================================================================
// The inbox surfaces work from OTHER modules, so the two rules that must mirror
// each source exactly are tested here:
//   1. a source is queried ONLY when the caller holds that source's permission;
//   2. rows the caller requested themselves are excluded (separation of duties),
//      matching each module's requester != approver rule.
// A caller holding nothing gets an empty list and touches no table.

import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import { PendingApprovalsService } from "../../src/approvals/pending-approvals.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

const TABLES = [
  "invoiceAdjustment",
  "payment",
  "privilegeGrant",
  "salaryChangeRequest",
  "staffLoan",
  "staffExit",
  "employmentChangeRequest",
  "payrollRun",
  "admissionApplication",
  "erasureRequest",
] as const;

/** A `$queryRaw` that answers the payment source through `mock`, passing the SQL text and its parameters. */
function rawPayment(mock: jest.Mock) {
  return jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?");
    if (!/FROM payment/.test(text)) throw new Error(`unexpected raw SQL: ${text}`);
    return mock({ text, values });
  });
}

function makeService(rowsByTable: Partial<Record<(typeof TABLES)[number], unknown[]>> = {}) {
  const findMany: Record<string, jest.Mock> = {};
  const tx: Record<string, unknown> = {
    user: { findMany: jest.fn().mockResolvedValue([{ id: "other-1", name: "Bola" }]) },
  };
  for (const t of TABLES) {
    findMany[t] = jest.fn().mockResolvedValue(rowsByTable[t] ?? []);
    tx[t] = { findMany: findMany[t] };
  }
  // The payment source is RAW SQL (a literal status, for the partial index).
  // `findMany.payment` stands in for it, called with the query's text and
  // parameters, so the source-gating assertions below read the same way.
  tx.$queryRaw = rawPayment(findMany.payment);
  const db = {
    runAsTenantReadOnly: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx as unknown as TenantTx),
  };
  const service = new PendingApprovalsService(db as never);
  return { service, findMany };
}

const principal = (permissions: string[]): Principal => ({
  schoolId: "A",
  userId: "me",
  roles: [],
  permissions,
});

describe("PendingApprovalsService", () => {
  it("queries NO source when the caller holds no approval permission", async () => {
    const { service, findMany } = makeService();
    await expect(service.listPending(principal([]))).resolves.toEqual([]);
    for (const t of TABLES) expect(findMany[t]).not.toHaveBeenCalled();
  });

  it("fee.approve opens ONLY the two fee sources", async () => {
    const { service, findMany } = makeService();
    await service.listPending(principal(["fee.approve"]));
    expect(findMany.invoiceAdjustment).toHaveBeenCalled();
    expect(findMany.payment).toHaveBeenCalled();
    expect(findMany.salaryChangeRequest).not.toHaveBeenCalled();
    expect(findMany.privilegeGrant).not.toHaveBeenCalled();
    expect(findMany.payrollRun).not.toHaveBeenCalled();
  });

  it("hr.salary.approve opens the four HR sources but NOT payroll finalize", async () => {
    const { service, findMany } = makeService();
    await service.listPending(principal(["hr.salary.approve"]));
    expect(findMany.salaryChangeRequest).toHaveBeenCalled();
    expect(findMany.staffLoan).toHaveBeenCalled();
    expect(findMany.staffExit).toHaveBeenCalled();
    expect(findMany.employmentChangeRequest).toHaveBeenCalled();
    expect(findMany.payrollRun).not.toHaveBeenCalled(); // needs hr.payroll.run
  });

  it("excludes rows the caller requested themselves (separation of duties)", async () => {
    const { service, findMany } = makeService();
    await service.listPending(
      principal(["fee.approve", "security.elevation.approve", "hr.salary.approve", "hr.payroll.run", "privacy.erasure.review"]),
    );
    // Every self-requested exclusion uses that source's own requester column.
    expect(findMany.invoiceAdjustment.mock.calls[0][0].where).toMatchObject({ requestedById: { not: "me" } });
    // The payment source is raw SQL: the caller is excluded by `<>`, as a parameter.
    expect(findMany.payment.mock.calls[0][0].text).toMatch(/"recordedById" <> \?::uuid/);
    expect(findMany.payment.mock.calls[0][0].values).toContain("me");
    expect(findMany.privilegeGrant.mock.calls[0][0].where).toMatchObject({ requestedById: { not: "me" } });
    expect(findMany.staffExit.mock.calls[0][0].where).toMatchObject({ initiatedById: { not: "me" } });
    expect(findMany.payrollRun.mock.calls[0][0].where).toMatchObject({ runById: { not: "me" } });
    expect(findMany.erasureRequest.mock.calls[0][0].where).toMatchObject({ requestedById: { not: "me" } });
  });

  it("maps a pending item to a deep-linked inbox row, newest first", async () => {
    const older = new Date("2026-07-01T10:00:00Z");
    const newer = new Date("2026-07-20T10:00:00Z");
    const { service } = makeService({
      invoiceAdjustment: [
        { id: "adj1", kind: "WAIVER", amountMinor: 500000, reason: "Hardship", requestedById: "other-1", createdAt: older, invoiceId: "inv9" },
      ],
      payment: [{ id: "pay1", kind: "REFUND", amountMinor: 8500000, recordedById: "other-1", paidAt: newer, invoiceId: "inv3" }],
    });
    const res = await service.listPending(principal(["fee.approve"]));
    expect(res).toHaveLength(2);
    // Newest first.
    expect(res[0]).toMatchObject({
      source: "FEE_PAYMENT",
      label: "Refund awaiting approval",
      amountMinor: 8500000,
      href: "/fees/inv3", // the invoice page — `/fees/invoices/<id>` is not a route
      inline: false,
      detail: "requested by Bola",
    });
    expect(res[1]).toMatchObject({ source: "FEE_ADJUSTMENT", label: "Waiver — Hardship", href: "/fees/inv9" });
  });

  it("resolves requester names in ONE batched query, not per row (no N+1)", async () => {
    const d = new Date("2026-07-20T10:00:00Z");
    const rows = Array.from({ length: 25 }, (_, i) => ({
      id: `a${i}`, kind: "DISCOUNT", amountMinor: 100, reason: "r", requestedById: "other-1", createdAt: d, invoiceId: "inv1",
    }));
    const findMany: Record<string, jest.Mock> = {};
    const userFindMany = jest.fn().mockResolvedValue([{ id: "other-1", name: "Bola" }]);
    const tx: Record<string, unknown> = { user: { findMany: userFindMany } };
    for (const t of TABLES) {
      findMany[t] = jest.fn().mockResolvedValue(t === "invoiceAdjustment" ? rows : []);
      tx[t] = { findMany: findMany[t] };
    }
    tx.$queryRaw = rawPayment(findMany.payment);
    const db = { runAsTenantReadOnly: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx as unknown as TenantTx) };
    const service = new PendingApprovalsService(db as never);

    const res = await service.listPending(principal(["fee.approve"]));
    expect(res).toHaveLength(25);
    // 25 rows, ONE user lookup — and it asks for the DEDUPED id set.
    expect(userFindMany).toHaveBeenCalledTimes(1);
    expect(userFindMany.mock.calls[0][0].where.id.in).toEqual(["other-1"]);
  });

  /**
   * A FILTER ON A STATUS NOBODY WRITES ANSWERS NOTHING. The adjustment source
   * read `status: "PENDING"` while every adjustment is written
   * "PENDING_APPROVAL", so no waiting discount or waiver ever reached this
   * inbox — and the double above ignores `where`, so nothing failed. For each
   * source whose status is a plain String (an enum is checked by the
   * compiler), the pending filter must be the status the schema WRITES.
   */
  it("reads each String-status source by the status its rows are written with", async () => {
    const schemaDir = join(__dirname, "../../../../packages/db/prisma/schema");
    const schema = readdirSync(schemaDir).filter((f) => f.endsWith(".prisma")).map((f) => readFileSync(join(schemaDir, f), "utf8")).join("\n");
    const writtenAs = (model: string): string | null => {
      const body = new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`).exec(schema)?.[1] ?? "";
      return /\n\s*status\s+String\s+@default\("([A-Z_]+)"\)/.exec(body)?.[1] ?? null;
    };
    const STRING_STATUS: Array<[(typeof TABLES)[number], string]> = [
      ["invoiceAdjustment", "InvoiceAdjustment"],
      ["salaryChangeRequest", "SalaryChangeRequest"],
      ["staffLoan", "StaffLoan"],
      ["staffExit", "StaffExit"],
      ["employmentChangeRequest", "EmploymentChangeRequest"],
    ];
    const { service, findMany } = makeService();
    await service.listPending(principal(["fee.approve", "hr.salary.approve"]));
    for (const [table, model] of STRING_STATUS) {
      const expected = writtenAs(model);
      expect({ model, expected: expected !== null }).toEqual({ model, expected: true }); // the parse found it
      expect({ model, status: findMany[table].mock.calls[0][0].where.status }).toEqual({ model, status: expected });
    }
  });
});

// The payment source states its status as a LITERAL: `payment_pending_queue_idx`
// is partial on `status = 'PENDING_APPROVAL'`, and under RLS a bound status
// read every payment the school ever took on each load of /workflows (118-262
// ms at ten years). Nothing else fails if it goes back to a parameter.
it("the pending-payment source names its status as the partial index's literal", async () => {
  const { service, findMany } = makeService();
  await service.listPending(principal(["fee.approve"]));
  expect(findMany.payment.mock.calls[0][0].text).toMatch(/WHERE status = 'PENDING_APPROVAL' AND /);
  const mig = join(__dirname, "../../../../packages/db/prisma/migrations");
  const dir = readdirSync(mig).find((d) => d.endsWith("_pending_payment_queue_index"))!;
  expect(readFileSync(join(mig, dir, "migration.sql"), "utf8").replace(/--.*$/gm, "")).toMatch(
    /WHERE status = 'PENDING_APPROVAL'/,
  );
});
