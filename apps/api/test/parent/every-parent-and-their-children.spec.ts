// =============================================================================
// The guardian directory: every parent and the children linked to each
// =============================================================================
// Onboarding created the links and nothing showed them afterwards. Pinned:
//   * search reaches a CHILD's name and admission number, so "who are Ada's
//     guardians?" is answerable from the search box, over the whole roll;
//   * it pages in SQL on a TOTAL order and reports a total, plus two counts
//     no filter narrows;
//   * a page costs a fixed number of reads — one for every child's class, not
//     one per parent;
//   * a generated sign-in ID is never presented as somebody's email;
//   * the read is audited, with the search that produced it (minors' data).
// =============================================================================

import { guardianDirectoryWhere, GuardianDirectoryService, GUARDIAN_DIRECTORY_PAGE_SIZE } from "../../src/parent/guardian-directory.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

const p = { userId: "head", schoolId: "A", roles: ["principal"], permissions: [] } as unknown as Principal;

describe("what the directory searches", () => {
  it("only ever lists PARENT accounts", () => {
    expect(JSON.stringify(guardianDirectoryWhere({}))).toContain('"name":"parent"');
  });

  it("finds a guardian by their child's name or admission number", () => {
    const where = guardianDirectoryWhere({ q: "  ADM/0042 " });
    const or = (where.AND as Array<Record<string, unknown>>).find((c) => "OR" in c)!.OR as Array<Record<string, unknown>>;
    const child = or.find((c) => "parentLinks" in c) as { parentLinks: { some: { student: { OR: unknown[] } } } };
    expect(child.parentLinks.some.student.OR).toEqual([
      { name: { contains: "ADM/0042", mode: "insensitive" } },
      { studentProfile: { admissionNumber: { contains: "ADM/0042", mode: "insensitive" } } },
    ]);
  });

  it("treats a typed % or _ as text, not a wildcard that matches everyone", () => {
    const or = (guardianDirectoryWhere({ q: "100%_" }).AND as Array<Record<string, unknown>>).find((c) => "OR" in c)!
      .OR as Array<{ name?: { contains: string } }>;
    expect(or[0].name?.contains).toBe("100\\%\\_");
  });

  it("filters to parents with no child linked", () => {
    expect(guardianDirectoryWhere({ view: "UNLINKED" }).AND).toContainEqual({ parentLinks: { none: {} } });
  });

  it("lists CURRENT families by default, so ten years of leavers do not bury them", () => {
    // Measured on a school ten years in: 14,000 of 20,000 pupils had left.
    const current = { parentLinks: { some: { student: { status: "ACTIVE" } } } };
    expect(guardianDirectoryWhere({}).AND).toContainEqual(current);
    expect(guardianDirectoryWhere({ view: "ALL" }).AND).not.toContainEqual(current);
    // A search stays inside the view rather than escaping it.
    expect(guardianDirectoryWhere({ q: "obi" }).AND).toContainEqual(current);
  });
});

function harness() {
  const parents = [
    {
      id: "p1", name: "Ada Obi", email: "ada.obi@maestro.com", contactEmail: "ada@gmail.com",
      loginEmailGenerated: true, phone: "0803", status: "ACTIVE",
      parentLinks: [
        { relationship: "Mother", student: { id: "s1", name: "Chidi Obi", status: "ACTIVE", studentProfile: { admissionNumber: "A1" } } },
        { relationship: null, student: { id: "s2", name: "Ngozi Obi", status: "EXITED", studentProfile: null } },
      ],
    },
    {
      id: "p2", name: "Bola Ade", email: "bola.ade@maestro.com", contactEmail: null,
      loginEmailGenerated: true, phone: null, status: "ACTIVE", parentLinks: [],
    },
  ];
  // all, current, unlinked, then (only when searching) this search's total.
  const userCount = jest.fn().mockResolvedValueOnce(240).mockResolvedValueOnce(201).mockResolvedValueOnce(17).mockResolvedValueOnce(2);
  const userFindMany = jest.fn().mockResolvedValue(parents);
  const enrollmentFindMany = jest.fn().mockResolvedValue([{ studentId: "s1", class: { name: "JSS2 A" } }]);
  const tx = { user: { count: userCount, findMany: userFindMany }, enrollment: { findMany: enrollmentFindMany } };
  const db = { runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx as unknown as TenantTx) };
  const audit: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
  const svc = new GuardianDirectoryService(db as never, { record: async (e: (typeof audit)[number]) => { audit.push(e); } } as never);
  return { svc, userFindMany, userCount, enrollmentFindMany, audit };
}

describe("a page of the directory", () => {
  it("lists each parent with their children, class and admission number", async () => {
    const h = harness();
    const out = await h.svc.list(p, { q: "obi", page: 1 });
    expect(out).toMatchObject({ total: 2, allParents: 240, currentParents: 201, unlinkedParents: 17, page: 1, view: "CURRENT" });
    expect(out.items[0].children).toEqual([
      { id: "s1", name: "Chidi Obi", relationship: "Mother", admissionNumber: "A1", className: "JSS2 A", status: "ACTIVE" },
      { id: "s2", name: "Ngozi Obi", relationship: null, admissionNumber: null, className: null, status: "EXITED" },
    ]);
    expect(out.items[1].children).toEqual([]);
  });

  it("does not pay for the same count twice when nobody is searching", async () => {
    // Measured ten years in, the current-families count is the dearest query
    // on the page; with no search, the page total IS that count.
    const h = harness();
    const out = await h.svc.list(p, {});
    expect(h.userCount).toHaveBeenCalledTimes(3);
    expect(out.total).toBe(201);
  });

  it("never shows a generated sign-in ID as an email", async () => {
    const h = harness();
    const out = await h.svc.list(p, {});
    expect(out.items[0]).toMatchObject({ signInId: "ada.obi@maestro.com", email: "ada@gmail.com" });
    expect(out.items[1]).toMatchObject({ signInId: "bola.ade@maestro.com", email: null });
  });

  it("pages in SQL on a total order, and reads every child's class in ONE query", async () => {
    const h = harness();
    await h.svc.list(p, { page: 3 });
    expect(h.userFindMany.mock.calls[0][0]).toMatchObject({
      orderBy: [{ name: "asc" }, { id: "asc" }],
      skip: 2 * GUARDIAN_DIRECTORY_PAGE_SIZE,
      take: GUARDIAN_DIRECTORY_PAGE_SIZE,
    });
    expect(h.enrollmentFindMany).toHaveBeenCalledTimes(1);
    expect(h.enrollmentFindMany.mock.calls[0][0].where).toEqual({ studentId: { in: ["s1", "s2"] }, status: "ACTIVE" });
  });

  it("audits the read with the search that produced it", async () => {
    const h = harness();
    await h.svc.list(p, { q: " obi ", view: "ALL", page: 1 });
    expect(h.audit).toEqual([
      expect.objectContaining({
        action: "guardian.directory.read",
        metadata: { q: "obi", view: "ALL", page: 1, parentsShown: 2, childrenShown: 2 },
      }),
    ]);
  });
});
