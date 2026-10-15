// =============================================================================
// ParentImportService — single onboarding + bulk maker-checker + child linking
// =============================================================================

import { ParentImportService } from "../../src/parent/parent-import.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

// Bcrypt at cost factor 10 dominates this suite's runtime — that is the security
// parameter doing its job, not slow code, so the timeout moves rather than the
// cost. At the 5s default these pass alone and fail under full-suite
// parallelism, which teaches people to re-run a red suite instead of reading it.
jest.setTimeout(60_000);


function makeService(over: {
  batch?: Record<string, unknown> | null;
  existingParent?: { id: string; name: string; email?: string } | null;
  /** Accounts an address matches, with their ROLES — what `decideAccount` reads. */
  existingAccounts?: Array<{ id: string; name: string; email: string; contactEmail?: string | null; roles: string[] }>;
  profiles?: { studentId: string; admissionNumber: string }[];
  studentsByEmail?: { id: string; email: string; contactEmail?: string | null }[];
  onUserCreate?: (data: Record<string, unknown>) => void;
  studentsById?: { id: string }[];
  existingLinks?: { parentId: string; studentId: string }[];
  /** Ids that exist in the school but do NOT hold the student role — a member
   *  of staff, another guardian. Everything else the fixture describes is a
   *  pupil, which is what these fixtures are about. */
  nonPupilIds?: string[];
  updateManyCount?: number;
}) {
  const userCreate = jest.fn(({ data }: { data: { email: string; name: string } }) => {
    over.onUserCreate?.(data as unknown as Record<string, unknown>);
    return Promise.resolve({ id: `new-${data.email}`, name: data.name, email: data.email });
  });
  const userRoleCreate = jest.fn().mockResolvedValue({});
  const parentChildCreate = jest.fn().mockResolvedValue({});
  const batchCreate = jest.fn(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: "batch1", createdAt: new Date(), reviewNote: null, reviewedById: null, summary: null, ...data }),
  );
  const batchUpdate = jest.fn(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({ id: "batch1", createdAt: new Date(), rows: [], reviewNote: null, uploadedById: "uploader", status: "PENDING", ...data }),
  );
  const batchUpdateMany = jest.fn().mockResolvedValue({ count: over.updateManyCount ?? 1 });
  const links = [...(over.existingLinks ?? [])];
  const tx = {
    role: { findFirst: jest.fn().mockResolvedValue({ id: "parent-role" }) },
    // A new guardian now gets a GENERATED, school-scoped login identifier, so the
    // service resolves the school's slug for the subdomain.
    school: { findFirst: jest.fn().mockResolvedValue({ slug: "demo" }) },
    user: {
      // TWO different lookups now hit this mock, and they must not be conflated:
      //   * the GUARDIAN match, `{ OR: [{contactEmail}, {email}] }` -> may find one
      //   * the login-identifier availability probe, `{ email: candidate }`
      //     -> must report FREE, or the allocator exhausts every candidate.
      findFirst: jest.fn().mockImplementation(
        ({ where }: { where: { id?: string; email?: string; OR?: Array<Record<string, string>> } }) => {
          // A THIRD lookup: `link()` reads a name only to word a refusal.
          if (where.id) return Promise.resolve({ name: `user ${where.id}` });
          return Promise.resolve(where.OR ? (over.existingParent ?? null) : null);
        },
      ),
      findMany: jest.fn().mockImplementation(
        ({ where, select }: { where: { id?: { in: string[] }; email?: { in: string[] }; OR?: unknown[] }; select?: Record<string, unknown> }) => {
          // The GUARDIAN match selects `roles` — it must only ever return accounts
          // whose address was asked for, as the real query does.
          if (select?.roles) {
            const asked = new Set(
              ((where.OR ?? []) as Array<Record<string, { in: string[] }>>).flatMap((c) => Object.values(c)[0]?.in ?? []),
            );
            const accounts =
              over.existingAccounts ??
              (over.existingParent
                ? [{ ...over.existingParent, email: over.existingParent.email ?? "grace@demo.com", contactEmail: "grace@x.com", roles: ["parent"] }]
                : []);
            return Promise.resolve(
              accounts
                .filter((a) => asked.has(a.email.toLowerCase()) || (a.contactEmail && asked.has(a.contactEmail.toLowerCase())))
                .map((a) => ({ ...a, contactEmail: a.contactEmail ?? null, roles: a.roles.map((name) => ({ role: { name } })) })),
            );
          }
          // Child-by-email resolution uses OR:[{email},{contactEmail}]; student
          // validation and name lookups use id:{in}.
          if (where.OR || where.email) return Promise.resolve(over.studentsByEmail ?? []);
          return Promise.resolve(over.studentsById ?? []);
        },
      ),
      create: userCreate,
    },
    userRole: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: userRoleCreate,
      // `parent_child` is the family-scope access table, so both write paths now
      // ask whether the target actually holds the STUDENT role. A real TenantTx
      // always has this.
      findMany: jest.fn().mockImplementation(({ where }: { where: { userId: { in: string[] } } }) =>
        Promise.resolve(
          (where.userId?.in ?? [])
            .filter((id: string) => !(over.nonPupilIds ?? []).includes(id))
            .map((userId: string) => ({ userId })),
        ),
      ),
    },
    studentProfile: { findMany: jest.fn().mockResolvedValue(over.profiles ?? []) },
    parentChild: {
      // `link()` reads the pupil's WHOLE guardian list now: it needs the count
      // for MAX_GUARDIANS_PER_STUDENT as well as the duplicate check.
      findMany: jest.fn().mockImplementation(({ where }: { where: { studentId?: string; parentId?: { in: string[] } } }) =>
        Promise.resolve(
          where.parentId
            ? links.filter((l) => where.parentId!.in.includes(l.parentId)).map((l) => ({ ...l, student: { name: `pupil ${l.studentId}` } }))
            : links.filter((l) => l.studentId === where.studentId),
        ),
      ),
      create: jest.fn().mockImplementation(({ data }: { data: { parentId: string; studentId: string } }) => {
        links.push({ parentId: data.parentId, studentId: data.studentId });
        return parentChildCreate({ data });
      }),
    },
    parentImportBatch: {
      findFirst: jest.fn().mockResolvedValue(over.batch ?? null),
      findMany: jest.fn().mockResolvedValue([]),
      create: batchCreate,
      update: batchUpdate,
      updateMany: batchUpdateMany,
    },
  } as unknown as TenantTx;
  const db = { runAsTenant: <T,>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx) };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  return { service: new ParentImportService(db as never, audit as never), tx, userCreate, userRoleCreate, parentChildCreate, batchCreate, batchUpdateMany, batchUpdate, audit };
}

const p = (userId = "staff-1", permissions = ["parent.import", "parent.import.approve"]): Principal => ({
  schoolId: "A",
  userId,
  roles: ["school_admin"],
  permissions,
});

describe("ParentImportService — single onboarding is STAGED, never applied on the spot", () => {
  it("creates no account, no link and no password — it writes a one-row PENDING batch", async () => {
    const { service, userCreate, parentChildCreate, batchCreate } = makeService({
      existingParent: null,
      studentsById: [{ id: "stu1" }, { id: "stu2" }],
    });
    const res = await service.createSingle(p(), {
      name: "Grace", email: "grace@x.com", studentIds: ["stu1", "stu2"], relationship: "Mother",
    });
    expect(res.status).toBe("PENDING");
    expect(res.rowCount).toBe(1);
    expect(res.credentials).toBeUndefined();
    expect(userCreate).not.toHaveBeenCalled();
    expect(parentChildCreate).not.toHaveBeenCalled();
    const rows = batchCreate.mock.calls[0][0].data.rows as Array<Record<string, unknown>>;
    expect(rows).toEqual([expect.objectContaining({ contactEmail: "grace@x.com", studentIds: ["stu1", "stu2"], relationship: "Mother" })]);
  });

  it("an APPROVER then creates the account, links the chosen children, and is the one given the password", async () => {
    const rows = [{ name: "Grace", contactEmail: "grace@x.com", studentIds: ["stu1", "stu2"], relationship: "Mother" }];
    const { service, parentChildCreate } = makeService({
      batch: { id: "batch1", status: "PENDING", uploadedById: "office", rows },
      existingParent: null,
    });
    const res = await service.approve(p("principal"), "batch1");
    expect(res.summary?.created).toBe(1);
    expect(res.summary?.linked).toBe(2);
    // The GENERATED sign-in id, not the contact address.
    expect(res.credentials).toEqual([expect.objectContaining({ email: "grace@demo.com", tempPassword: expect.any(String) })]);
    expect(parentChildCreate).toHaveBeenCalledTimes(2);
  });

  it("refuses a chosen child who is not a pupil of this school, before staging", async () => {
    const { service, batchCreate } = makeService({ existingParent: null, nonPupilIds: ["ghost"] });
    await expect(
      service.createSingle(p(), { name: "Grace", email: "grace@x.com", studentIds: ["stu1", "ghost"] }),
    ).rejects.toThrow(/not pupils of this school/i);
    expect(batchCreate).not.toHaveBeenCalled();
  });
});

describe("ParentImportService — bulk maker-checker", () => {
  it("approval is blocked when the approver uploaded the batch (SoD)", async () => {
    const { service } = makeService({
      batch: { id: "batch1", status: "PENDING", uploadedById: "same", rows: [] },
    });
    await expect(service.approve(p("same"), "batch1")).rejects.toThrow(/different person/i);
  });

  it("approve creates accounts, links children by admission number, returns credentials once", async () => {
    const rows = [
      { name: "Grace", contactEmail: "grace@x.com", studentAdmissionNumbers: "ADM-001;ADM-014", studentEmails: null, relationship: "Mother" },
    ];
    const { service } = makeService({
      batch: { id: "batch1", status: "PENDING", uploadedById: "uploader", rows },
      existingParent: null,
      profiles: [
        { studentId: "stu1", admissionNumber: "ADM-001" },
        { studentId: "stu2", admissionNumber: "ADM-014" },
      ],
    });
    const res = await service.approve(p("approver"), "batch1");
    expect(res.summary?.created).toBe(1);
    expect(res.summary?.linked).toBe(2);
    expect(res.summary?.unmatchedStudents).toBe(0);
    expect(res.credentials).toHaveLength(1);
    // The login slip carries the GENERATED sign-in ID (grace -> grace@demo.com),
    // NOT the guardian\'s real address — that is stored as contactEmail. This is
    // what lets a parent with children at two schools be imported at both.
    expect(res.credentials?.[0].email).toBe("grace@demo.com");
  });

  it("links a child referenced by studentEmails — matched on the student's CONTACT email, not just the generated login", async () => {
    const { service, parentChildCreate } = makeService({
      batch: {
        id: "batch1",
        status: "PENDING",
        uploadedById: "uploader",
        // The school types the child's real (contact) address, not the generated login.
        rows: [{ name: "Grace", contactEmail: "grace@x.com", studentAdmissionNumbers: null, studentEmails: "kid@home.test", relationship: null }],
      },
      existingParent: null,
      // The student's login is generated (kid.one@demo.com); their contact is kid@home.test.
      studentsByEmail: [{ id: "stu-kid", email: "kid.one@demo.com", contactEmail: "kid@home.test" }],
    });
    const res = await service.approve(p("approver"), "batch1");
    expect(res.summary?.linked).toBe(1);
    expect(parentChildCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ studentId: "stu-kid" }) });
  });

  it("AUTO-SUFFIXES two unrelated families sharing a name — both import, distinct logins", async () => {
    const emails: string[] = [];
    const { service } = makeService({
      batch: {
        id: "batch1",
        status: "PENDING",
        uploadedById: "uploader",
        rows: [
          { name: "Blessing Okafor", contactEmail: "one@x.com", studentAdmissionNumbers: null, studentEmails: null, relationship: null },
          { name: "Blessing Okafor", contactEmail: "two@x.com", studentAdmissionNumbers: null, studentEmails: null, relationship: null },
        ],
      },
      existingParent: null,
      onUserCreate: (d) => emails.push(d.email as string),
    });
    const res = await service.approve(p("approver"), "batch1");
    expect(res.summary?.created).toBe(2);
    expect(res.summary?.errors).toBe(0);
    expect(emails).toEqual(["blessing.okafor@demo.com", "blessing.okafor2@demo.com"]);
  });

  it("stores the real address as contactEmail and GENERATES the login identifier", async () => {
    const created: Record<string, unknown>[] = [];
    const { service } = makeService({
      batch: {
        id: "batch1",
        status: "PENDING",
        uploadedById: "uploader",
        rows: [{ name: "Grace", contactEmail: "grace@x.com", studentAdmissionNumbers: null, studentEmails: null, relationship: null }],
      },
      existingParent: null,
      onUserCreate: (data) => created.push(data),
    });
    await service.approve(p("approver"), "batch1");
    expect(created[0]).toMatchObject({
      email: "grace@demo.com",
      contactEmail: "grace@x.com",
      loginEmailGenerated: true,
    });
  });

  it("counts unmatched child references without failing the row", async () => {
    const rows = [
      { name: "Grace", contactEmail: "grace@x.com", studentAdmissionNumbers: "ADM-001;ADM-999", studentEmails: null, relationship: null },
    ];
    const { service } = makeService({
      batch: { id: "batch1", status: "PENDING", uploadedById: "uploader", rows },
      existingParent: null,
      profiles: [{ studentId: "stu1", admissionNumber: "ADM-001" }], // ADM-999 missing
    });
    const res = await service.approve(p("approver"), "batch1");
    expect(res.summary?.linked).toBe(1);
    expect(res.summary?.unmatchedStudents).toBe(1);
  });

  it("a concurrent approval that already claimed the batch is refused", async () => {
    const { service } = makeService({
      batch: { id: "batch1", status: "PENDING", uploadedById: "uploader", rows: [] },
      updateManyCount: 0,
    });
    await expect(service.approve(p("approver"), "batch1")).rejects.toThrow(/already decided/i);
  });
});

// =============================================================================
// A guardian link to somebody who is not a pupil
// =============================================================================
// `parent_child` IS the family-scope access table. Four things write it; only
// LmsService.linkGuardian checked that the target holds the student role
// ("X is not a student"), and it lives in another module, which is how the
// asymmetry survived. AdmissionsService creates the pupil in the same
// transaction, so it is safe by construction. Both paths HERE checked nothing.
//
// The email branch of `resolveChildren` read `user` and matched ANYBODY in the
// school, while the admission-number branch beside it reads `studentProfile`,
// which by construction only exists for a pupil. So a staff address in the
// `studentEmails` column of a spreadsheet attached a guardian to a teacher.
// Measured live before the fix:
//   {"total":1,"errors":0,"linked":1,"created":1,"unmatchedStudents":0}
// -- reported as a clean import.
//
// `link()`'s own comment reasons about "a column mapped to the wrong field" and
// then bounds only how MANY guardians a pupil may have, not what kind of thing
// is being attached.
// =============================================================================

describe("a guardian link is only ever to a pupil", () => {
  const rows = [{ name: "Grace", contactEmail: "grace@x.com", studentEmails: "someone@school.test" }];

  it("does not attach a guardian to a member of staff", async () => {
    const { service, parentChildCreate, batchUpdate } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "other", rows, reviewedById: null, createdAt: new Date(), summary: null, reviewNote: null },
      studentsByEmail: [{ id: "staff-1", email: "someone@school.test", contactEmail: null }],
      nonPupilIds: ["staff-1"],
    });
    await service.approve(p("reviewer"), "b1");
    expect(parentChildCreate).not.toHaveBeenCalled();
    // REPORTED, not silently dropped: the office asked to attach a guardian to
    // a child and no child of that description was found. A row that reports
    // `unmatchedStudents: 0` while linking nobody is the silent-partial-success
    // shape this codebase keeps finding.
    const summary = batchUpdate.mock.calls.at(-1)?.[0].data.summary as { linked: number; unmatchedStudents: number };
    expect(summary.linked).toBe(0);
    expect(summary.unmatchedStudents).toBe(1);
  });

  it("still attaches one to a real pupil with the same address shape", async () => {
    // The half that must not be traded away: the fix is a filter, not a refusal
    // of the whole branch.
    const { service, parentChildCreate, batchUpdate } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "other", rows, reviewedById: null, createdAt: new Date(), summary: null, reviewNote: null },
      studentsByEmail: [{ id: "pupil-1", email: "someone@school.test", contactEmail: null }],
    });
    await service.approve(p("reviewer"), "b1");
    expect(parentChildCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ studentId: "pupil-1" }) }),
    );
    const summary = batchUpdate.mock.calls.at(-1)?.[0].data.summary as { linked: number; unmatchedStudents: number };
    expect(summary.linked).toBe(1);
    expect(summary.unmatchedStudents).toBe(0);
  });

  it("refuses on the SINGLE path too, where the ids come straight from the body", async () => {
    // That path validated only that each id EXISTS in the tenant -- the
    // recorded relationship-writes-trust-body-ids class. Refused at STAGE now.
    const { service, parentChildCreate, batchCreate } = makeService({
      existingParent: null,
      nonPupilIds: ["staff-1"],
    });
    await expect(
      service.createSingle(p(), { name: "Grace", email: "grace@x.com", studentIds: ["staff-1"] }),
    ).rejects.toMatchObject({ status: 400 });
    expect(parentChildCreate).not.toHaveBeenCalled();
    expect(batchCreate).not.toHaveBeenCalled();
  });

  it("and at APPROVAL, naming who it refused, for an id that stopped being a pupil while it waited", async () => {
    const { service, parentChildCreate } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "office", rows: [{ name: "Grace", contactEmail: "grace@x.com", studentIds: ["staff-1"] }] },
      existingParent: null,
      nonPupilIds: ["staff-1"],
    });
    const res = await service.approve(p("principal"), "b1");
    expect(parentChildCreate).not.toHaveBeenCalled();
    expect(res.rowErrors).toEqual([expect.stringMatching(/is not a student/)]);
  });
});

// =============================================================================
// Finding F2 (Claude Security scan 2026-10-14, HIGH): one office account could
// make ITSELF — or any account it chose — a guardian of any pupil.
// =============================================================================
// `parent_child` is an access grant to a child's records, medical included. The
// single form created links on the spot and returned the password to whoever
// typed the address; the reuse branch matched ANY account by address and ADDED
// the parent role to it. The strict process: one maker-checker path for single
// and bulk, an approver who sees each row, and reuse only of an account that is
// already a parent and nothing else, never the stager's or the approver's own.
// =============================================================================
describe("F2 — parent onboarding is a strict maker-checker", () => {
  const row = (contactEmail: string, extra: Record<string, unknown> = {}) => ({
    name: "Grace",
    contactEmail,
    studentAdmissionNumbers: "ADM-001",
    studentEmails: null,
    relationship: null,
    ...extra,
  });
  const profiles = [{ studentId: "stu1", admissionNumber: "ADM-001" }];

  it("the single form refuses the stager's OWN address", async () => {
    const { service, batchCreate } = makeService({
      existingAccounts: [{ id: "office", name: "Office Clerk", email: "clerk@demo.com", contactEmail: "clerk@x.com", roles: ["junior_admin"] }],
    });
    await expect(service.createSingle(p("office"), { name: "Clerk", email: "clerk@x.com" })).rejects.toMatchObject({ status: 409 });
    expect(batchCreate).not.toHaveBeenCalled();
  });

  it("the single form refuses a STAFF account's address rather than turning it into a guardian", async () => {
    const { service } = makeService({
      existingAccounts: [{ id: "t1", name: "A Teacher", email: "t1@demo.com", contactEmail: "teach@x.com", roles: ["teacher"] }],
    });
    await expect(service.createSingle(p("office"), { name: "A Teacher", email: "teach@x.com" })).rejects.toThrow(
      /existing teacher account/,
    );
  });

  it("approval never adds a role to an existing account, and never links a staff member", async () => {
    const { service, userRoleCreate, parentChildCreate } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "office", rows: [row("teach@x.com")] },
      existingAccounts: [{ id: "t1", name: "A Teacher", email: "t1@demo.com", contactEmail: "teach@x.com", roles: ["teacher"] }],
      profiles,
    });
    const res = await service.approve(p("principal"), "b1");
    expect(userRoleCreate).not.toHaveBeenCalled();
    expect(parentChildCreate).not.toHaveBeenCalled();
    expect(res.rowErrors).toEqual([expect.stringMatching(/existing teacher account/)]);
    expect(res.summary?.errors).toBe(1);
  });

  it("a staff member who is ALSO a parent is not reused either — a senior grants that from Roles", async () => {
    const { service, parentChildCreate } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "office", rows: [row("both@x.com")] },
      existingAccounts: [{ id: "tp", name: "T P", email: "tp@demo.com", contactEmail: "both@x.com", roles: ["parent", "teacher"] }],
      profiles,
    });
    const res = await service.approve(p("principal"), "b1");
    expect(parentChildCreate).not.toHaveBeenCalled();
    expect(res.rowErrors?.[0]).toMatch(/grant the parent role from Roles/);
  });

  it("refuses at approval a row naming the STAGER's account, however it got into the file", async () => {
    // e.g. the stager is themselves a parent at the school.
    const { service, parentChildCreate } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "office", rows: [row("me@x.com")] },
      existingAccounts: [{ id: "office", name: "Me", email: "me@demo.com", contactEmail: "me@x.com", roles: ["parent"] }],
      profiles,
    });
    const res = await service.approve(p("principal"), "b1");
    expect(parentChildCreate).not.toHaveBeenCalled();
    expect(res.rowErrors?.[0]).toMatch(/nobody may make themselves a guardian/);
  });

  it("refuses a row naming the APPROVER's own account", async () => {
    const { service, parentChildCreate } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "office", rows: [row("head@x.com")] },
      existingAccounts: [{ id: "principal", name: "Head", email: "head@demo.com", contactEmail: "head@x.com", roles: ["parent"] }],
      profiles,
    });
    const res = await service.approve(p("principal"), "b1");
    expect(parentChildCreate).not.toHaveBeenCalled();
    expect(res.rowErrors?.[0]).toMatch(/another approver must decide/);
  });

  it("reuses a parent-only account, adding no role and issuing no password", async () => {
    const { service, userRoleCreate, parentChildCreate, userCreate } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "office", rows: [row("grace@x.com")] },
      existingAccounts: [{ id: "g1", name: "Grace", email: "grace@demo.com", contactEmail: "grace@x.com", roles: ["parent"] }],
      profiles,
    });
    const res = await service.approve(p("principal"), "b1");
    expect(userCreate).not.toHaveBeenCalled();
    expect(userRoleCreate).not.toHaveBeenCalled();
    expect(parentChildCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ parentId: "g1", studentId: "stu1" }) });
    expect(res.credentials).toEqual([]);
    expect(res.summary?.reused).toBe(1);
  });

  it("refuses an address that matches SEVERAL accounts instead of picking one", async () => {
    const { service, parentChildCreate } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "office", rows: [row("shared@x.com")] },
      existingAccounts: [
        { id: "g1", name: "Grace", email: "g1@demo.com", contactEmail: "shared@x.com", roles: ["parent"] },
        { id: "g2", name: "Gina", email: "g2@demo.com", contactEmail: "shared@x.com", roles: ["parent"] },
      ],
      profiles,
    });
    const res = await service.approve(p("principal"), "b1");
    expect(parentChildCreate).not.toHaveBeenCalled();
    expect(res.rowErrors?.[0]).toMatch(/matches 2 accounts/);
  });

  it("approval needs parent.import.approve, not merely parent.import", async () => {
    const { service, batchUpdateMany } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "office", rows: [row("grace@x.com")] },
    });
    await expect(service.approve(p("hr-clerk", ["parent.import"]), "b1")).rejects.toMatchObject({ status: 403 });
    expect(batchUpdateMany).not.toHaveBeenCalled();
  });

  it("a CSV cannot smuggle children in by id", async () => {
    const { service, batchCreate } = makeService({});
    await service.stage(p("office"), [row("grace@x.com", { studentIds: ["any-pupil"] }) as never]);
    const rows = batchCreate.mock.calls[0][0].data.rows as Array<Record<string, unknown>>;
    expect(rows[0]).not.toHaveProperty("studentIds");
  });

  it("the approver SEES each row — new, reuse whom (and their children), refused why — before deciding", async () => {
    const rows = [row("new@x.com"), row("grace@x.com"), row("teach@x.com")];
    const { service } = makeService({
      batch: { id: "b1", status: "PENDING", uploadedById: "office", rows, reviewedById: null, createdAt: new Date(), summary: null, reviewNote: null },
      existingAccounts: [
        { id: "g1", name: "Grace", email: "grace@demo.com", contactEmail: "grace@x.com", roles: ["parent"] },
        { id: "t1", name: "A Teacher", email: "t1@demo.com", contactEmail: "teach@x.com", roles: ["teacher"] },
      ],
      existingLinks: [{ parentId: "g1", studentId: "stu9" }],
      profiles,
      studentsById: [{ id: "stu1", name: "Ada Pupil" } as never],
    });
    const res = await service.get(p("principal"), "b1");
    expect(res.preview?.map((r) => r.account.kind)).toEqual(["NEW", "REUSE", "REFUSED"]);
    expect(res.preview?.[1].account).toMatchObject({ name: "Grace", signInId: "grace@demo.com", currentChildren: ["pupil stu9"] });
    expect(res.preview?.[2].account).toMatchObject({ reason: expect.stringMatching(/teacher/) });
    expect(res.preview?.[0].children).toEqual([{ ref: "ADM-001", studentName: "Ada Pupil" }]);
  });

  it("whoever staged a batch may withdraw it, but not reject somebody else's", async () => {
    const own = makeService({ batch: { id: "b1", status: "PENDING", uploadedById: "office", rows: [] } });
    await expect(own.service.reject(p("office", ["parent.import"]), "b1")).resolves.toBeDefined();
    const other = makeService({ batch: { id: "b1", status: "PENDING", uploadedById: "someone-else", rows: [] } });
    await expect(other.service.reject(p("office", ["parent.import"]), "b1")).rejects.toMatchObject({ status: 403 });
  });
});
