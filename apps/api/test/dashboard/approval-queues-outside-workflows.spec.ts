// =============================================================================
// The approval queues the workflow engine does not hold reach the dashboard
// =============================================================================
// Parent onboarding, student import and class promotion each keep their own
// batch table. The dashboard's "Approvals" figure is a count of
// workflow_request, so a principal read "Approvals 0" while a file of parents
// waited on /admin/parents for somebody to happen to open it.
//
// Pinned: each queue appears ONLY for a reader holding its approve permission,
// counts only PENDING batches raised by somebody ELSE (the maker cannot approve
// their own), and is an aggregate — never a list of rows.
// =============================================================================

import { DashboardService } from "../../src/dashboard/dashboard.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

type Where = { status?: string; uploadedById?: { not: string }; initiatedById?: { not: string } };
type Batch = { status: string; maker: string; createdAt: Date };

/** An aggregate double that honours the WHERE — one that ignored it would
 *  pass against a service that stopped excluding the reader's own batches. */
function aggregateOver(rows: Batch[], makerField: "uploadedById" | "initiatedById") {
  return jest.fn(async ({ where }: { where: Where }) => {
    const notMaker = where[makerField]?.not;
    const hit = rows.filter((r) => (!where.status || r.status === where.status) && (notMaker === undefined || r.maker !== notMaker));
    const oldest = hit.reduce<Date | null>((m, r) => (m === null || r.createdAt < m ? r.createdAt : m), null);
    return { _count: { _all: hit.length }, _min: { createdAt: oldest } };
  });
}

const d = (s: string) => new Date(`${s}T09:00:00.000Z`);

function harness() {
  const parents = aggregateOver(
    [
      { status: "PENDING", maker: "clerk", createdAt: d("2026-12-01") },
      { status: "PENDING", maker: "clerk", createdAt: d("2026-12-08") },
      { status: "PENDING", maker: "head", createdAt: d("2026-11-20") }, // the reader's own
      { status: "APPROVED", maker: "clerk", createdAt: d("2026-10-01") },
    ],
    "uploadedById",
  );
  const students = aggregateOver([{ status: "PENDING", maker: "clerk", createdAt: d("2026-12-05") }], "uploadedById");
  const promotions = aggregateOver([{ status: "PENDING", maker: "teacher", createdAt: d("2026-12-09") }], "initiatedById");
  const findManys = [jest.fn(), jest.fn(), jest.fn()];
  const tx = {
    workflowRequest: { count: jest.fn().mockResolvedValue(0) },
    class: { count: jest.fn().mockResolvedValue(3), findMany: jest.fn().mockResolvedValue([]) },
    notification: { count: jest.fn().mockResolvedValue(0) },
    parentImportBatch: { aggregate: parents, findMany: findManys[0] },
    studentImportBatch: { aggregate: students, findMany: findManys[1] },
    promotionBatch: { aggregate: promotions, findMany: findManys[2] },
  };
  const db = { runAsTenantReadOnly: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx as unknown as TenantTx) };
  return { svc: new DashboardService(db as never), parents, students, promotions, findManys };
}

const reader = (permissions: string[]): Principal =>
  ({ userId: "head", schoolId: "A", roles: ["principal"], permissions }) as Principal;

describe("the dashboard's review queues", () => {
  it("shows parent onboarding waiting on a principal, excluding their own request", async () => {
    const h = harness();
    const out = await h.svc.summary(reader(["parent.import.approve"]));
    expect(out.pendingReviews).toEqual([{ kind: "PARENT_ONBOARDING", count: 2, oldestAt: d("2026-12-01") }]);
    for (const f of h.findManys) expect(f).not.toHaveBeenCalled();
  });

  it("covers every queue the reader may approve, each with its own maker column", async () => {
    const h = harness();
    const out = await h.svc.summary(reader(["parent.import.approve", "student.import", "class.promote.approve"]));
    expect(out.pendingReviews.map((r) => [r.kind, r.count])).toEqual([
      ["PARENT_ONBOARDING", 2],
      ["STUDENT_IMPORT", 1],
      ["CLASS_PROMOTION", 1],
    ]);
    expect(h.promotions.mock.calls[0][0].where).toMatchObject({ status: "PENDING", initiatedById: { not: "head" } });
  });

  it("asks nothing of a queue the reader cannot approve", async () => {
    const h = harness();
    const out = await h.svc.summary(reader(["parent.import"])); // may STAGE, not approve
    expect(out.pendingReviews).toEqual([]);
    expect(h.parents).not.toHaveBeenCalled();
    expect(h.students).not.toHaveBeenCalled();
    expect(h.promotions).not.toHaveBeenCalled();
  });
});
