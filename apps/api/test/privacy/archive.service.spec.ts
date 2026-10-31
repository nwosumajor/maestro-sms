// =============================================================================
// The year archive — what makes it usable in ten years, and safe today
// =============================================================================
// Its whole purpose is to answer a question nobody has asked yet, long after the
// people and the software have moved on. That imposes properties an ordinary
// export does not have:
//
//   • SALARIES ARE DECRYPTED INTO IT. Field encryption uses a key that may be
//     rotated or lost in a decade; an archive of ciphertext is unreadable
//     precisely when it is needed. The artifact is gated hard instead.
//   • IT SAYS WHEN IT IS INCOMPLETE. A capped section is named in the manifest,
//     because an archive believed to be whole is worse than one known to be partial.
//   • IT IS CHECKSUMMED. An archive someone could have altered is worth little in
//     an investigation, so the hash is recorded and handed back on retrieval.
//   • THE DOWNLOAD IS AUDITED BEFORE THE LINK EXISTS. Once a presigned URL is
//     minted the fetch can happen anywhere; the record of who asked cannot wait
//     on whether they went through with it.
// =============================================================================

import { createHash } from "node:crypto";
import { SchoolArchiveService } from "../../src/privacy/archive.service";
import { SYSTEM_ACTOR_ID } from "../../src/billing/billing.constants";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

const SCHOOL = "s-1";
const head: Principal = {
  schoolId: SCHOOL,
  userId: "u-head",
  roles: ["principal"],
  permissions: ["privacy.archive.manage"],
};

function makeService(over: { rows?: Record<string, unknown[]>; employees?: unknown[]; terms?: unknown[]; existing?: unknown[] } = {}) {
  const rows = over.rows ?? {};
  const table = (name: string) => ({
    findMany: jest.fn(async ({ skip = 0, take = 1000 }: { skip?: number; take?: number }) =>
      (rows[name] ?? []).slice(skip, skip + take),
    ),
  });
  const created: Array<Record<string, unknown>> = [];
  const tx = {
    // `windowFor` resolves, IN THE TENANT TX, the term or session the archive
    // names — that is what bounds the sections to it instead of dumping the
    // whole school under a term's label.
    term: {
      findFirst: jest.fn(async ({ where }: { where: { id: string } }) => {
        const t = ((over as { terms?: Array<Record<string, unknown>> }).terms ?? []).find((x) => x.id === where.id);
        return t ?? { name: "First Term", startDate: new Date("2025-09-01"), endDate: new Date("2026-01-01") };
      }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    academicSession: {
      findFirst: jest.fn().mockResolvedValue({
        name: "2025/26",
        startDate: new Date("2025-09-01"),
        endDate: new Date("2026-07-31"),
      }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    user: table("user"),
    studentProfile: table("studentProfile"),
    enrollment: table("enrollment"),
    // Attendance is walked BY MONTH now, not by OFFSET — the partition key
    // prunes each read to one partition instead of re-sorting the whole table
    // on every page. The stub answers the month bounds and then returns the
    // rows for the (single) month, which is what the real one does.
    attendanceRecord: {
      aggregate: jest.fn(async () => {
        const all = rows["attendanceRecord"] ?? [];
        return all.length
          ? { _min: { date: new Date("2026-01-05") }, _max: { date: new Date("2026-01-20") } }
          : { _min: { date: null }, _max: { date: null } };
      }),
      findMany: jest.fn(async ({ take = 1000 }: { take?: number }) =>
        (rows["attendanceRecord"] ?? []).slice(0, take),
      ),
    },
    // THE LOOKUPS THAT MAKE THE ARCHIVE READABLE. Every carried row is keyed on
    // opaque UUIDs; without these the school's academic record is a table of
    // scores against identifiers that resolve to nothing. A real TenantTx
    // always has them.
    subject: table("subject"),
    class: table("class"),
    attendanceSession: table("attendanceSession"),
    subjectResult: table("subjectResult"),
    invoice: table("invoice"),
    workflowRequest: table("workflowRequest"),
    auditLog: table("auditLog"),
    employee: { findMany: jest.fn(async () => over.employees ?? []) },
    payrollRun: table("payrollRun"),
    schoolArchive: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { id: "a-1", createdAt: new Date("2026-08-02"), ...data };
      }),
      findMany: jest.fn().mockResolvedValue([]),
      // Honours the WHERE: by id it is the stored archive (the download path);
      // by termId it is "is this term already archived?" — answered from
      // `existing`, so a double that always returned a row would refuse every
      // term the sweep was right to archive.
      findFirst: jest.fn(async ({ where }: { where: { id?: string; termId?: string } }) => {
        if (where.termId !== undefined) {
          const hit = ((over.existing ?? []) as Array<{ termId: string; label?: string }>).find((e) => e.termId === where.termId);
          return hit ? { label: hit.label ?? "Term 1", createdAt: new Date("2026-08-04T05:47:43Z") } : null;
        }
        return {
          id: "a-1", storageKey: "schools/s-1/archives/x.json", checksum: "abc123", label: "2025/2026",
          sizeBytes: 1234, createdAt: new Date("2026-08-04T05:47:43Z"), termId: null,
        };
      }),
    },
  } as unknown as TenantTx;

  const db = {
    runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx),
    runAsTenantReadOnly: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const uploads: Array<{ key: string; body: Buffer }> = [];
  const storage = {
    upload: jest.fn(async (a: { key: string; body: Buffer }) => void uploads.push(a)),
    presignDownload: jest.fn().mockResolvedValue({ url: "https://signed.example/x" }),
    // The body as recorded: present, and the size the row says was written.
    head: jest.fn().mockResolvedValue({ size: 1234, first: Buffer.from("{") }),
    exists: jest.fn().mockResolvedValue(true),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  /**
   * The candidate query is RAW SQL and excludes already-archived terms in the
   * DATABASE — so the double must honour the anti-join rather than answer with
   * the whole fixture. A double that always returned everything would pass
   * against a service that had stopped excluding, and a double that always
   * excluded would pass against one that never started.
   */
  const dueQueries: Array<{ sql: string; values: unknown[] }> = [];
  const runDue = (q: { strings?: string[]; values?: unknown[] }) => {
    const sql = (q?.strings ?? []).join("?");
    dueQueries.push({ sql, values: q?.values ?? [] });
    const excludes = /NOT EXISTS[\s\S]*school_archive[\s\S]*"termId"/.test(sql);
    const existing = new Set(
      ((over as { existing?: Array<{ termId: string }> }).existing ?? []).map((e) => e.termId),
    );
    const all = ((over as { terms?: Array<{ id: string }> }).terms ?? []).filter(
      (t) => !excludes || !existing.has(t.id),
    );
    return { sql, rows: all };
  };
  const privileged = {
    client: {
      $queryRaw: jest.fn(async (q: { strings?: string[]; values?: unknown[] }) => {
        const { sql, rows } = runDue(q);
        // The sweep counts what is due as well as taking a page of it, so a
        // capped run can report the work it did not reach — counted over the
        // SAME predicate the page is drawn from.
        if (/count\(\*\)/.test(sql)) return [{ n: rows.length }];
        return rows;
      }),
      term: {
        // `windowFor` resolves the term the archive NAMES, so the sections can
        // actually be bounded to it. Answers with dates, like a real term.
        findFirst: jest.fn(async ({ where }: { where: { id: string } }) => {
          const t = ((over as { terms?: Array<Record<string, unknown>> }).terms ?? []).find((x) => x.id === where.id);
          return t ?? { name: "First Term", startDate: new Date("2025-09-01"), endDate: new Date("2026-01-01") };
        }),
      },
      academicSession: {
        findFirst: jest.fn().mockResolvedValue({
          name: "2025/26",
          startDate: new Date("2025-09-01"),
          endDate: new Date("2026-07-31"),
        }),
      },
      schoolArchive: { findMany: jest.fn().mockResolvedValue((over as { existing?: unknown[] }).existing ?? []) },
    },
  };
  const svc = new SchoolArchiveService(db as never, audit as never, storage as never, privileged as never);
  return { svc, tx, audit, storage, uploads, created, privileged, dueQueries };
}

const bundleOf = (uploads: Array<{ body: Buffer }>) => JSON.parse(uploads[0].body.toString("utf8"));

describe("producing an archive", () => {
  it("stores a checksummed object and records the hash", async () => {
    const { svc, uploads, created } = makeService();
    const out = await svc.create(head, { label: "2025/2026" });
    const expected = createHash("sha256").update(uploads[0].body).digest("hex");
    expect(out.checksum).toBe(expected);
    expect(created[0].checksum).toBe(expected);
    expect(created[0].sizeBytes).toBe(uploads[0].body.length);
  });

  it("DECRYPTS staff salaries into the bundle, and drops the ciphertext", async () => {
    // Ciphertext in a ten-year archive is unreadable exactly when it is needed,
    // because the key may be long rotated. The plaintext goes in and the artifact
    // is gated instead — which is why the download is step-up'd too.
    const { svc, uploads } = makeService({
      employees: [{ id: "e-1", userId: "u-1", salaryEnc: "cipher", phoneEnc: "cipher2" }],
    });
    await svc.create(head, { label: "2025/2026" });
    const staff = bundleOf(uploads).staff[0];
    expect(Object.keys(staff)).not.toContain("salaryEnc");
    expect(Object.keys(staff)).not.toContain("phoneEnc");
    expect(staff).toHaveProperty("salary");
    expect(staff).toHaveProperty("phone");
  });

  it("renames an EMPTY encrypted field too, so the shape is consistent", async () => {
    // A null that kept its `Enc` suffix would leave two shapes for one field, and
    // a reader in ten years cannot tell "empty" from "still encrypted".
    const { svc, uploads } = makeService({
      employees: [{ id: "e-1", salaryEnc: "cipher", phoneEnc: null, addressEnc: "" }],
    });
    await svc.create(head, { label: "2025/2026" });
    const staff = bundleOf(uploads).staff[0];
    expect(Object.keys(staff).filter((k) => k.endsWith("Enc"))).toEqual([]);
    expect(staff.phone).toBeNull();
    expect(staff.address).toBeNull();
  });

  it("says so in the manifest, loudly, that it holds staff PII", async () => {
    // Whoever opens this in a decade must know what is in it BEFORE forwarding it.
    const { svc, uploads, created } = makeService();
    await svc.create(head, { label: "2025/2026" });
    expect(String(bundleOf(uploads).manifest.contains)).toMatch(/salaries/i);
    expect(created[0].containsHrPii).toBe(true);
  });

  it("NAMES a section it had to truncate", async () => {
    // An archive believed to be complete is worse than one known to be partial.
    const { svc, uploads } = makeService({
      rows: { attendanceRecord: Array.from({ length: 200_500 }, (_, i) => ({ id: i })) },
    });
    await svc.create(head, { label: "2025/2026" });
    expect(bundleOf(uploads).manifest.truncatedSections).toContain("attendance");
  });

  it("reports every section's row count, so an empty archive is visible", async () => {
    const { svc, uploads, created } = makeService({
      rows: { user: [{ id: "st-1" }, { id: "st-2" }], invoice: [{ id: "i-1" }] },
    });
    await svc.create(head, { label: "2025/2026" });
    expect(bundleOf(uploads).manifest.sectionCounts).toMatchObject({ students: 2, invoices: 1, attendance: 0 });
    expect(created[0].sections).toMatchObject({ students: 2 });
  });

  it("audits the creation with counts, never with contents", async () => {
    const { svc, audit } = makeService({
      employees: [{ id: "e-1", salaryEnc: "cipher" }],
      rows: { user: [{ id: "st-1", name: "A Pupil" }] },
    });
    await svc.create(head, { label: "2025/2026" });
    const entry = (audit.record as jest.Mock).mock.calls[0][0];
    expect(entry.action).toBe("privacy.archive.create");
    expect(JSON.stringify(entry.metadata)).not.toContain("A Pupil");
    expect(entry.metadata).toMatchObject({ label: "2025/2026" });
  });

  it("refuses a blank label — it is how a human finds this in ten years", async () => {
    const { svc } = makeService();
    await expect(svc.create(head, { label: "   " })).rejects.toThrow(/label/i);
  });
});

describe("taking one of a term already archived", () => {
  it("refuses BEFORE assembling or uploading, naming the archive that exists and the way out", async () => {
    const { svc, storage, uploads } = makeService({ existing: [{ termId: "t-1", label: "Term 1" }] });
    const err = await svc.create(head, { label: "Term 1 again", termId: "t-1" }).catch((e: unknown) => e);
    expect((err as { getStatus(): number }).getStatus()).toBe(409);
    expect((err as Error).message).toMatch(/already archived, as "Term 1" \(taken 2026-08-04\)/);
    expect((err as Error).message).toMatch(/archive the whole session/);
    expect(uploads).toHaveLength(0);
    expect(storage.upload).not.toHaveBeenCalled();
  });

  it("takes the stored body back when the row cannot be written — no archive file without a row", async () => {
    const { svc, tx, storage, uploads } = makeService();
    (tx.schoolArchive.create as jest.Mock).mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));
    await expect(svc.create(head, { label: "2025/2026" })).rejects.toThrow(/unique/);
    expect(uploads).toHaveLength(1);
    expect(storage.delete).toHaveBeenCalledWith(uploads[0].key);
  });
});

describe("retrieving one", () => {
  it("audits BEFORE minting the link", async () => {
    // Once the URL exists the download can happen anywhere and we will not see
    // it. The record of who asked cannot depend on them going through with it.
    const order: string[] = [];
    const { svc, audit, storage } = makeService();
    (audit.record as jest.Mock).mockImplementation(async () => void order.push("audit"));
    (storage.presignDownload as jest.Mock).mockImplementation(async () => {
      order.push("presign");
      return { url: "https://signed.example/x" };
    });
    await svc.download(head, "a-1");
    expect(order).toEqual(["audit", "presign"]);
  });

  it("hands back the checksum, so the bytes can be proven unaltered", async () => {
    const { svc } = makeService();
    await expect(svc.download(head, "a-1")).resolves.toMatchObject({ checksum: "abc123" });
  });

  it("410s, naming the archive and the way out, when its file is no longer in storage — and mints no link", async () => {
    const { svc, storage, audit } = makeService();
    (storage.head as jest.Mock).mockResolvedValue(null);
    (storage.exists as jest.Mock).mockResolvedValue(false);
    const err = await svc.download(head, "a-1").catch((e: unknown) => e);
    expect((err as { getStatus(): number }).getStatus()).toBe(410);
    expect((err as Error).message).toMatch(/"2025\/2026" \(taken 2026-08-04\) is no longer in storage/);
    expect((err as Error).message).toMatch(/To get a file, take a new archive of the same period/);
    expect(storage.presignDownload).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it("409s a file that is there but is not the size recorded — it is not that archive", async () => {
    const { svc, storage } = makeService();
    (storage.head as jest.Mock).mockResolvedValue({ size: 99, first: Buffer.from("{") });
    const err = await svc.download(head, "a-1").catch((e: unknown) => e);
    expect((err as { getStatus(): number }).getStatus()).toBe(409);
    expect((err as Error).message).toMatch(/99 bytes are in storage where 1234 were written/);
    expect(storage.presignDownload).not.toHaveBeenCalled();
  });

  it("503s when storage does not answer, rather than calling a reachable file lost", async () => {
    const { svc, storage } = makeService();
    (storage.head as jest.Mock).mockResolvedValue(null);
    (storage.exists as jest.Mock).mockRejectedValue(new Error("socket hang up"));
    const err = await svc.download(head, "a-1").catch((e: unknown) => e);
    expect((err as { getStatus(): number }).getStatus()).toBe(503);
    expect(storage.presignDownload).not.toHaveBeenCalled();
  });

  it("names the WHOLE SESSION as the way out for a lost TERM archive — a term cannot be archived twice", async () => {
    const { svc, tx, storage } = makeService();
    (tx.schoolArchive.findFirst as jest.Mock).mockResolvedValueOnce({
      id: "a-1", storageKey: "k", checksum: "c", label: "Term 1", sizeBytes: 1, createdAt: new Date("2026-08-04"), termId: "t-1",
    });
    (storage.head as jest.Mock).mockResolvedValue(null);
    (storage.exists as jest.Mock).mockResolvedValue(false);
    await expect(svc.download(head, "a-1")).rejects.toThrow(/To get a file, archive the whole session this term belongs to —/);
  });

  it("404s an archive that is not this school's", async () => {
    const { svc, tx } = makeService();
    (tx.schoolArchive.findFirst as jest.Mock).mockResolvedValue(null);
    await expect(svc.download(head, "someone-elses")).rejects.toThrow(/not found/i);
  });
});

describe("the term sweep — the part a school will actually rely on", () => {
  // A term now needs BOTH dates: the window is what makes the archive about
  // that term rather than about the whole school, which is what every archive
  // silently was before.
  const ended = (id: string, school = SCHOOL) => ({
    id, schoolId: school, name: "First Term", sessionId: "sess-1",
    startDate: new Date("2025-09-01"), endDate: new Date("2026-01-01"),
  });
  /** An ended term nobody gave a start date to. */
  const undated = (id: string, school = SCHOOL) => ({ ...ended(id, school), startDate: null });

  it("archives a term that has ended", async () => {
    const { svc, created } = makeService({ terms: [ended("t-1")] });
    await expect(svc.archiveEndedTerms("SCHEDULED")).resolves.toMatchObject({ scanned: 1, archived: 1 });
    expect(created[0]).toMatchObject({ termId: "t-1", sessionId: "sess-1", label: "First Term" });
  });

  it("never re-archives a term it already has — the sweep runs daily", async () => {
    // Without this every school gains a duplicate archive every single night.
    // The exclusion happens in the QUERY now, so an already-archived term is not
    // even a candidate: it is not scanned, and it does not consume one of the
    // 500 places in tonight's batch. That last part is the whole fix — spending
    // the batch on done work is how the sweep stopped advancing.
    const { svc, created } = makeService({ terms: [ended("t-1")], existing: [{ termId: "t-1" }] });
    await expect(svc.archiveEndedTerms("SCHEDULED")).resolves.toMatchObject({
      scanned: 0,
      archived: 0,
      backlog: 0,
    });
    expect(created).toHaveLength(0);
  });

  it("waits out a grace window before archiving", async () => {
    // Late marks and corrections land in the days after a term closes; archiving
    // on the final evening would strand them outside the snapshot.
    const { svc, dueQueries } = makeService({ terms: [] });
    await svc.archiveEndedTerms("SCHEDULED");
    const cutoff = dueQueries[0].values.find((v): v is Date => v instanceof Date);
    expect(cutoff).toBeDefined();
    const daysAgo = Math.round((Date.now() - cutoff!.getTime()) / 86_400_000);
    expect(daysAgo).toBeGreaterThanOrEqual(5);
  });

  it("attributes the archive to SYSTEM, not to a person", async () => {
    // Nobody clicked it. Putting a name against it would record an act they did
    // not perform, in the one artifact meant to be evidence.
    const { svc, created } = makeService({ terms: [ended("t-1")] });
    await svc.archiveEndedTerms("SCHEDULED");
    expect(created[0].createdById).toBe(SYSTEM_ACTOR_ID);
  });

  it("keeps going when ONE school fails", async () => {
    // A term left unarchived is retried tomorrow; a sweep that dies halfway
    // leaves every school after the failure permanently unarchived.
    const { svc, tx } = makeService({ terms: [ended("t-1", "s-1"), ended("t-2", "s-2")] });
    (tx.schoolArchive.create as jest.Mock)
      .mockRejectedValueOnce(new Error("storage down"))
      .mockResolvedValueOnce({ id: "a-2", createdAt: new Date() });
    // FAILED, not skipped. `skipped` two lines up in the service means "already
    // archived"; sharing the counter made a term the sweep COULD NOT do read as
    // one it had no need to, and the jobs console reads `failed` by name.
    await expect(svc.archiveEndedTerms("SCHEDULED")).resolves.toMatchObject({ scanned: 2, archived: 1, skipped: 0, failed: 1 });
  });

  it("is inert without the privileged client", async () => {
    const { svc } = makeService();
    (svc as unknown as { privileged: { client: unknown } }).privileged = { client: null };
    await expect(svc.archiveEndedTerms("SCHEDULED")).resolves.toMatchObject({ scanned: 0, archived: 0 });
  });
});

describe("a term the sweep cannot scope", () => {
  const ended = (id: string) => ({
    id, schoolId: SCHOOL, name: "Undated Term", sessionId: "sess-1",
    startDate: null, endDate: new Date("2026-01-01"),
  });

  it("is REPORTED, not retried and logged every night", async () => {
    // An archive labelled with a term and holding the whole school is the
    // defect this replaces, so it is refused. Counted separately from `skipped`
    // — a sweep that fails on the same rows for ever teaches its reader to
    // ignore it, and "0 archived" with no reason is not an answer.
    const { svc, created } = makeService({ terms: [ended("t-x")] });
    await expect(svc.archiveEndedTerms("SCHEDULED")).resolves.toMatchObject({
      scanned: 0,
      archived: 0,
      undated: 1,
    });
    expect(created).toEqual([]);
  });
});
