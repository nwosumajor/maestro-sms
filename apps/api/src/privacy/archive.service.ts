// =============================================================================
// SchoolArchiveService — the artifact that answers a question asked in ten years
// =============================================================================
// A school needs to produce, once a year, something it can still read in a
// decade when an investigator or a regulator asks about 2026.
//
// WHY NOT A BACKUP. A backup is disaster recovery. Answering one question about
// one pupil by restoring a ten-year-old database means provisioning spare
// infrastructure and a multi-hour operation, and the off-site archives only
// reach 365 days anyway. This produces a retrieval artifact instead: one object,
// downloadable through the vault's ordinary audited path.
//
// WHY IT MATTERS MORE NOW. The retention sweeps deliberately DELETE telemetry on
// a schedule. Whatever is not archived is genuinely, permanently gone.
//
// TWO THINGS THAT SHAPE THE DESIGN
//
//   1. IT CONTAINS DECRYPTED SALARIES. Field encryption uses a key that may be
//      rotated or lost in ten years, so an archive full of ciphertext would be
//      worthless — exactly when you need it, you could not read it. The figures
//      are decrypted at archive time and the ARTIFACT is gated instead: its own
//      permission, step-up on both creation and retrieval, every access audited.
//   2. IT MUST BE BOUNDED. A year of attendance and audit rows for a large
//      school does not fit comfortably in memory. Every unbounded section is
//      read in pages and the caps are RECORDED in the manifest, so a truncated
//      archive says so rather than looking complete.
// =============================================================================

import {
  BadRequestException,
  ConflictException,
  GoneException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type TenantDatabase,
  type TenantContext,
  type TenantTx,
  type Principal,
} from "../integrity/integrity.foundation";
import { STORAGE_PROVIDER, type StorageProvider } from "../documents/storage.provider";
import { decryptField } from "../foundation/field-crypto";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { Prisma } from "@sms/db";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
/** Days after a term ends before it is archived, so late marks and corrections
 *  entered in the final week are inside the snapshot rather than outside it. */
const TERM_ARCHIVE_GRACE_DAYS = Number(process.env.TERM_ARCHIVE_GRACE_DAYS ?? 7);
export const TERM_ARCHIVE_QUEUE = "term-archive";
export const TERM_ARCHIVE_JOB = "term-archive";
export const TERM_ARCHIVE_SCHEDULER_ID = "term-archive-scheduler";
/** Daily. It does nothing on almost every day; the cost of checking is a query. */
export const DEFAULT_TERM_ARCHIVE_CRON = "40 2 * * *";

/** Rows read per page from the large sections. */
const PAGE = 1_000;
/** Hard ceiling per section. A truncated archive is recorded as truncated. */
const SECTION_CAP = 200_000;

/** A whole-school export is not a page load. Long enough for fifteen years of a
 *  large school, short enough that a runaway read still ends — and it is a
 *  scheduled, once-a-term operation, so the open snapshot costs little. */
const ARCHIVE_TIMEOUT_MS = 120_000;

export interface ArchiveSummary {
  id: string;
  label: string;
  sizeBytes: number;
  checksum: string;
  sections: Record<string, number>;
  containsHrPii: boolean;
  createdAt: Date;
  /**
   * WHETHER THIS ARCHIVE IS BOUNDED, and to what.
   *
   * The manifest inside the file has carried `coversFrom`/`coversTo` since the
   * scoping fix, but `list()` returned only the label — so on screen a bounded
   * archive and a whole-school dump wearing one year's name looked exactly
   * alike. Every school that archived before that fix holds some of each, and
   * somebody will one day send "Term 1" to a lawyer believing it is one term.
   *
   * `null` means genuinely unbounded (a deliberate whole-school export, or one
   * taken before scoping existed) — a fact the screen states rather than a gap
   * it hides.
   */
  scope: { kind: "session" | "term"; from: Date; to: Date } | null;
}

/**
 * Categories deliberately NOT carried by a school archive.
 *
 * Declared as DATA so the manifest and this list cannot drift, and so adding a
 * section is visibly a decision: something either moves into the archive or
 * gains an entry here.
 *
 * // THE MEDICAL ONE IS THE LOAD-BEARING DECISION. `medical_record` is
 * field-encrypted per tenant (Golden Rule #5) and its columns are NOT
 * `Enc`-suffixed, so the staff decryption pass — which keys on that suffix —
 * would not have reached them even if the section existed: the archive would
 * have carried a child's allergies as unreadable ciphertext while looking
 * complete. Widening what leaves the building for minors' medical data is a
 * policy decision with Golden Rule #5 weight and is NOT taken here; what is
 * taken here is saying so.
 */
const EXCLUDED_SECTIONS: ReadonlyArray<{ section: string; reason: string }> = [
  {
    section: "medicalRecords",
    reason:
      "Minors' medical data is field-encrypted per tenant and every read is audited. " +
      "Ask the school's data controller for a medical extract; a pupil's own record is " +
      "also in their NDPR export bundle.",
  },
  {
    section: "emergencyContacts",
    reason: "Contact details for named third parties. Ask the data controller.",
  },
  {
    section: "guardians",
    reason:
      "The parent-child links are personal data about the ADULT, not the pupil. " +
      "A pupil's own guardian links are in their NDPR export bundle.",
  },
  {
    section: "documents",
    reason:
      "Report cards, receipts and certificates live in object storage; this file " +
      "carries no bytes. Download them from the Document Vault.",
  },
  {
    section: "teachingMaterial",
    reason:
      "Lesson content, materials, quizzes, syllabi and CBT question banks are the school's OWN authored material and can be substantial. They are not in this file. Ask the school's data controller for an export before the account closes — this platform's rule elsewhere is that a question bank outlives the teacher who wrote it, and the same reasoning makes it the school's to take away.",
  },
  {
    section: "libraryAndAssets",
    reason:
      "The book catalogue and borrowing history are held by the library module. Ask the data controller.",
  },
  {
    section: "boardingAndTransport",
    reason:
      "Hostel allocations and roll calls, bus routes and daily boarding scans are held by the boarding house and the transport office. Ask the data controller.",
  },
  {
    section: "communications",
    reason:
      "Message threads, announcements and calendar events are conversations and notices rather than the institutional record. A pupil's own threads are in their NDPR export bundle; ask the data controller for the rest.",
  },
  {
    section: "hrBeyondEmployment",
    reason:
      "Leave, appraisals, staff documents, training and disciplinary files sit behind HR permissions. The employment records and payroll runs this file DOES carry are listed in `snapshotSections`; ask the data controller for the rest.",
  },
  {
    section: "examLogistics",
    reason:
      "Exam sittings, seat allocations and invigilator rosters are operational scheduling records. The RESULTS are in `subjectResults`.",
  },
  {
    section: "feeConfiguration",
    reason:
      "The fee catalogue, adjustments, instalment plans and credit ledgers are configuration and workings behind the invoices. The INVOICES themselves, with their line items and payments, are carried in full.",
  },
  {
    section: "disciplineAndRemarks",
    reason:
      "Discipline records, class-teacher remarks and character ratings are OPINION " +
      "data about a child. Ask the data controller; a pupil's own are in their " +
      "NDPR export bundle.",
  },
];

@Injectable()
export class SchoolArchiveService {
  private readonly logger = new Logger("SchoolArchive");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    private readonly privileged: PrivilegedDatabaseService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  /**
   * Read a whole table for this school in pages.
   *
   * Returns the rows AND whether it stopped early, because a section that hit
   * the cap must be reported as capped — an archive that silently contains half
   * a year's attendance is worse than one that admits it does.
   */
  private async page<T>(
    read: (skip: number, take: number) => Promise<T[]>,
  ): Promise<{ rows: T[]; truncated: boolean }> {
    const rows: T[] = [];
    for (let skip = 0; skip < SECTION_CAP; skip += PAGE) {
      const batch = await read(skip, PAGE);
      rows.push(...batch);
      if (batch.length < PAGE) return { rows, truncated: false };
      if (rows.length >= SECTION_CAP) break;
    }
    return { rows, truncated: true };
  }


  /**
   * Read a partitioned month at a time, so nothing is sorted or skipped.
   *
   * OFFSET paging over a large table costs O(pages x rows) when the ordering
   * column is unindexed, and every page pays it again. Walking the partition
   * key instead prunes each read to a single partition. The cap is still
   * honoured and still REPORTED — an archive that quietly holds half a year's
   * attendance is worse than one that admits it.
   */
  private async byMonth(
    tx: TenantTx,
    section: string,
    sections: Record<string, number>,
    truncated: string[],
    window: { from: Date; to: Date } | null,
  ): Promise<Array<Record<string, unknown>>> {
    // A scoped archive walks only its own months — which, on a table
    // partitioned by `date`, means it touches only its own partitions.
    const bounds = window
      ? { _min: { date: window.from }, _max: { date: window.to } }
      : ((await tx.attendanceRecord.aggregate({
          _min: { date: true },
          _max: { date: true },
        })) as { _min: { date: Date | null }; _max: { date: Date | null } });
    const first = bounds._min.date;
    const last = bounds._max.date;
    const rows: Array<Record<string, unknown>> = [];
    if (!first || !last) {
      sections[section] = 0;
      return rows;
    }
    let cursor = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), 1));
    const end = new Date(Date.UTC(last.getUTCFullYear(), last.getUTCMonth() + 1, 1));
    while (cursor < end) {
      const next = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
      const batch = (await tx.attendanceRecord.findMany({
        where: {
          date: {
            gte: window && window.from > cursor ? window.from : cursor,
            ...(window && window.to < next ? { lte: window.to } : { lt: next }),
          },
        },
        orderBy: { date: "asc" },
        take: SECTION_CAP - rows.length,
      })) as Array<Record<string, unknown>>;
      // NOT `push(...batch)`. A month can be tens of thousands of rows and the
      // spread passes every one as an argument — `RangeError: Maximum call
      // stack size exceeded`. The old helper only escaped it because its pages
      // were a thousand rows; this reads a whole month at once.
      for (const row of batch) rows.push(row);
      if (rows.length >= SECTION_CAP) {
        truncated.push(section);
        break;
      }
      cursor = next;
    }
    sections[section] = rows.length;
    return rows;
  }

  /**
   * Build and store the archive.
   *
   * Assembled under the ordinary tenant path, so RLS bounds every read to this
   * school — the archive cannot accidentally contain another school's rows even
   * if a query forgot its filter.
   */
  async create(p: Principal, input: { label: string; sessionId?: string; termId?: string }): Promise<ArchiveSummary> {
    const label = input.label.trim();
    if (!label) throw new BadRequestException("An archive needs a label, e.g. 2025/2026.");

    // A TERM IS ARCHIVED ONCE (UNIQUE schoolId, termId) — asked BEFORE the
    // school is assembled and uploaded, not discovered by the insert after it.
    // Discovered late, a re-take built the whole archive (measured: 17 MB, staff
    // salaries included), wrote it to storage, then died on the index with a
    // generic "already exists" — leaving a file no row names and nothing would
    // ever delete. The index stays the real guard; this is the early, honest
    // answer, and the cleanup below covers the race it cannot.
    if (input.termId) {
      const prior = (await this.db.runAsTenantReadOnly(this.ctx(p), (tx) =>
        tx.schoolArchive.findFirst({ where: { termId: input.termId }, select: { label: true, createdAt: true } }),
      )) as { label: string; createdAt: Date } | null;
      if (prior) {
        throw new ConflictException(
          `This term is already archived, as "${prior.label}" (taken ${prior.createdAt.toISOString().slice(0, 10)}). ` +
            "A term is archived once, so the record of what was held at its end is never replaced. Download that archive — or, if its file is missing, archive the whole session the term belongs to.",
        );
      }
    }

    // A WHOLE SCHOOL, not a screen. The default 5-second interactive cap is
    // right for a page load and wrong for this: measured live at 173,701
    // attendance rows it failed at 5,033 ms with "Transaction already closed",
    // so no school big enough to want an archive could produce one.
    const { bundle, sections, window } = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) =>
      this.assemble(tx, p.schoolId, { sessionId: input.sessionId, termId: input.termId }),
      { timeoutMs: ARCHIVE_TIMEOUT_MS },
    );

    // // GOTCHA: `JSON.stringify` THROWS on a BigInt, and this bundle carries
    // several — `payroll_run.totalGrossMinor` and `totalNetMinor` are int8,
    // deliberately, because "int4 can overflow a lifetime kobo total" (the same
    // note the analytics aggregates carry). So any school that had ever run
    // payroll could not produce an archive at all: measured live, the whole
    // export completed and then died on "Do not know how to serialize a
    // BigInt".
    //
    // Rendered as a decimal STRING, not a number: a JS number cannot hold what
    // an int8 can, and silently rounding a payroll total inside the artifact a
    // school keeps for fifteen years is worse than failing loudly. A reader in
    // ten years gets exact digits.
    const body = Buffer.from(
      JSON.stringify(bundle, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 1),
      "utf8",
    );
    const checksum = createHash("sha256").update(body).digest("hex");
    const storageKey = `schools/${p.schoolId}/archives/${Date.now()}-${label.replace(/[^\w.-]+/g, "-")}.json`;
    await this.storage.upload({ key: storageKey, body, contentType: "application/json" });

    // The bytes are stored before the row exists, so a failed insert must take
    // them back: an archive file is a whole school's record, salaries included,
    // and one no row names is invisible to every screen and every purge.
    const row = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const created = (await tx.schoolArchive.create({
        data: {
          schoolId: p.schoolId,
          sessionId: input.sessionId ?? null,
          termId: input.termId ?? null,
          label,
          storageKey,
          checksum,
          sizeBytes: body.length,
          sections,
          containsHrPii: true,
          createdById: p.userId,
        },
      })) as { id: string; createdAt: Date };
      await this.audit.record(
        {
          actorId: p.userId,
          action: "privacy.archive.create",
          entity: "school_archive",
          entityId: created.id,
          schoolId: p.schoolId,
          // Counts and checksum, never the contents.
          metadata: { label, checksum, sizeBytes: body.length, sections },
        },
        tx,
      );
      return created;
    }).catch(async (err: unknown) => {
      await this.storage.delete(storageKey).catch((e: unknown) =>
        this.logger.error(`archive insert failed AND its body could not be removed key=${storageKey}: ${String(e)}`),
      );
      throw err;
    });

    this.logger.log(`archive ${label} for school=${p.schoolId} ${body.length} bytes sha256=${checksum.slice(0, 12)}`);
    return {
      id: row.id,
      label,
      sizeBytes: body.length,
      checksum,
      sections: sections as Record<string, number>,
      containsHrPii: true,
      createdAt: row.createdAt,
      // Same shape the list returns, so the row the panel prepends after a
      // create is not a differently-shaped twin of the ones it reloads.
      scope: window ? { kind: input.termId ? ("term" as const) : ("session" as const), from: window.from, to: window.to } : null,
    };
  }

  /** Everything the institution did, as at now. */
  /**
   * The window an archive covers, resolved from the term or session it names.
   *
   * // GOTCHA: `sessionId` was accepted, stored on the row, written into the
   * manifest — and FILTERED NOTHING. Every archive was a whole-school dump
   * whatever it was labelled. The tell was sitting in the data: three stored
   * archives named "Term 1", "Second Term" and "Third Term" measured 1422,
   * 1422 and 1423 KB — near-identical, because they were the same export three
   * times.
   *
   * Two costs, and the second is worse. The daily sweep archives EVERY ENDED
   * TERM, so fifteen years is 45 copies of the school's entire history, each
   * larger than the last — at today's 90 MB and growing, hundreds of gigabytes
   * of near-duplicate. And a reader opening "Third Term 2026" in ten years got
   * a document that misrepresented itself: the whole school, including years
   * either side of the one on the label.
   */
  private async windowFor(
    tx: TenantTx,
    scope: { sessionId?: string; termId?: string },
  ): Promise<{ from: Date; to: Date; label: string } | null> {
    if (scope.termId) {
      const t = (await tx.term.findFirst({
        where: { id: scope.termId },
        select: { name: true, startDate: true, endDate: true },
      })) as { name: string; startDate: Date | null; endDate: Date | null } | null;
      if (!t) throw new NotFoundException("Term not found");
      if (!t.startDate || !t.endDate) {
        // Refused, not silently widened. An archive that claims to be a term
        // and holds everything is the defect this replaces.
        throw new BadRequestException(
          `Term "${t.name}" has no start or end date, so an archive cannot be scoped to it. Set the dates, or archive without naming a term.`,
        );
      }
      return { from: t.startDate, to: t.endDate, label: t.name };
    }
    if (scope.sessionId) {
      const sess = (await tx.academicSession.findFirst({
        where: { id: scope.sessionId },
        select: { name: true, startDate: true, endDate: true },
      })) as { name: string; startDate: Date | null; endDate: Date | null } | null;
      if (!sess) throw new NotFoundException("Session not found");
      if (!sess.startDate || !sess.endDate) {
        throw new BadRequestException(
          `Session "${sess.name}" has no start or end date, so an archive cannot be scoped to it. Set the dates, or archive without naming a session.`,
        );
      }
      return { from: sess.startDate, to: sess.endDate, label: sess.name };
    }
    // Neither named: a deliberate WHOLE-SCHOOL export, which is what a school
    // leaving or backing up everything actually wants.
    return null;
  }

  private async assemble(tx: TenantTx, schoolId: string, scope: { sessionId?: string; termId?: string }) {
    const sections: Record<string, number> = {};
    const truncated: string[] = [];
    const window = await this.windowFor(tx, scope);
    /** Sections bounded by the window; the rest are point-in-time snapshots. */
    const inWindow = window ? { gte: window.from, lte: window.to } : undefined;
    const take = async <T>(name: string, read: (skip: number, take: number) => Promise<T[]>) => {
      const { rows, truncated: cut } = await this.page(read);
      sections[name] = rows.length;
      if (cut) truncated.push(name);
      return rows;
    };

    const students = await take("students", (skip, n) =>
      tx.user.findMany({
        where: { roles: { some: { role: { name: "student" } } } },
        select: { id: true, name: true, email: true, uniqueId: true, status: true, createdAt: true },
        skip, take: n, orderBy: { createdAt: "asc" },
      }),
    );
    const profiles = await take("studentProfiles", (skip, n) =>
      tx.studentProfile.findMany({ skip, take: n, orderBy: { createdAt: "asc" } }),
    );
    const enrollments = await take("enrollments", (skip, n) =>
      tx.enrollment.findMany({
        where: inWindow ? { enrolledAt: inWindow } : {},
        skip, take: n, orderBy: { enrolledAt: "asc" },
      }),
    );
    // ATTENDANCE IS WALKED BY MONTH, not by OFFSET.
    //
    // `skip`/`take` with `ORDER BY createdAt` re-sorted the WHOLE table on
    // every page — `createdAt` has never carried an index — so a school with a
    // real register paid a 173,701-row external merge sort 174 times over and
    // the archive blew the 5-second interactive-transaction cap: measured
    // live, `POST /privacy/archives` answered 500 after 5,033 ms with
    // "Transaction already closed". The artifact that exists SO A SCHOOL CAN
    // KEEP ITS RECORD could not be produced by any school large enough to need
    // it, and the section counts on the three archives already stored read
    // `attendance: 0`.
    //
    // The table is now RANGE-partitioned by month on `date`, so asking for one
    // month prunes to one partition and reads it whole — no sort, no offset,
    // and the cost is O(rows) instead of O(pages x rows).
    const attendance = await this.byMonth(tx, "attendance", sections, truncated, window);
    // THE ARCHIVE HAS TO BE READABLE ON ITS OWN.
    //
    // Every row this file carries is keyed on opaque UUIDs — a `subject_result`
    // names a `classId`, a `subjectId`, a `termId` and a `sessionId` and not one
    // of them resolved to anything inside the archive. So the school's academic
    // record, the thing it most needs to keep, was a table of scores against
    // identifiers with no lookup: you could not tell Mathematics from History,
    // or which class or year a mark belonged to.
    //
    // These are REFERENCE data, bounded by the school's STRUCTURE rather than
    // its lifetime, and they are tiny beside what they explain — 11 subjects,
    // 31 classes, 2 sessions and 4 terms against 24,302 results in the demo
    // school. A snapshot, never scoped: bounding the subject list to one term
    // would leave marks in the archive that its own lookup could not name.
    const subjects = await take("subjects", (skip, n) =>
      tx.subject.findMany({ skip, take: n, orderBy: { name: "asc" } }),
    );
    const classes = await take("classes", (skip, n) =>
      tx.class.findMany({ skip, take: n, orderBy: { name: "asc" } }),
    );
    const academicSessions = await take("academicSessions", (skip, n) =>
      tx.academicSession.findMany({ skip, take: n, orderBy: { startDate: "asc" } }),
    );
    const terms = await take("terms", (skip, n) =>
      tx.term.findMany({ skip, take: n, orderBy: { startDate: "asc" } }),
    );
    // The register's own header: which CLASS a day's attendance belongs to.
    // `attendance_record` carries a denormalised `date`, so the day already
    // resolves; without this the class does not. Scoped like the records it
    // explains — 5,791 rows against 173,701.
    const attendanceSessions = await take("attendanceSessions", (skip, n) =>
      tx.attendanceSession.findMany({
        where: window ? { date: { gte: window.from, lte: window.to } } : {},
        skip, take: n, orderBy: { date: "asc" },
      }),
    );
    // Scoped on its OWN columns, not on a date window: a result carries the
    // term and session it belongs to, so this is exact rather than inferred
    // from when somebody happened to enter the mark.
    const results = await take("subjectResults", (skip, n) =>
      tx.subjectResult.findMany({
        where: scope.termId ? { termId: scope.termId } : scope.sessionId ? { sessionId: scope.sessionId } : {},
        skip, take: n, orderBy: { gradedAt: "asc" },
      }),
    );
    const invoices = await take("invoices", (skip, n) =>
      tx.invoice.findMany({
        where: inWindow ? { createdAt: inWindow } : {},
        include: { lineItems: true, payments: true },
        skip, take: n, orderBy: { createdAt: "asc" },
      }),
    );
    const workflows = await take("workflowRequests", (skip, n) =>
      tx.workflowRequest.findMany({
        where: inWindow ? { createdAt: inWindow } : {},
        // The files each decision was made on — named and fingerprinted (the
        // hash a stage approval records), never the storage key or the bytes.
        include: {
          attachments: {
            select: { fileName: true, contentType: true, sizeBytes: true, sha256: true, uploadedById: true, createdAt: true },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          },
        },
        skip, take: n, orderBy: { createdAt: "asc" },
      }),
    );
    // Prunes to the months in the window — audit_log is partitioned on
    // createdAt, so a term's archive reads a term's partitions.
    const auditLog = await take("auditLog", (skip, n) =>
      tx.auditLog.findMany({
        where: inWindow ? { createdAt: inWindow } : {},
        skip, take: n, orderBy: { createdAt: "asc" },
      }),
    );

    // STAFF — employment records with the encrypted fields RESOLVED. See the file
    // header: ciphertext in a ten-year archive is unreadable exactly when needed.
    const rawStaff = await take("staff", (skip, n) =>
      tx.employee.findMany({ skip, take: n, orderBy: { createdAt: "asc" } }),
    );
    const staff = (rawStaff as Array<Record<string, unknown>>).map((e) => {
      const out: Record<string, unknown> = { ...e };
      for (const [k, v] of Object.entries(e)) {
        if (!k.endsWith("Enc")) continue;
        // Renamed whether or not there was a value. A null that kept its `Enc`
        // suffix would leave the archive with two different shapes for the same
        // field, and the person reading this in ten years has no way to know the
        // suffix meant "empty" rather than "still encrypted, good luck".
        out[k.slice(0, -3)] = typeof v === "string" && v ? decryptField(v, schoolId) ?? null : null;
        delete out[k];
      }
      return out;
    });
    const payroll = await take("payrollRuns", (skip, n) =>
      tx.payrollRun.findMany({ skip, take: n, orderBy: { createdAt: "asc" } }),
    );

    return {
      sections,
      // Handed back so `create` can report the covered window without resolving
      // it a second time — and so the two can never disagree.
      window,
      bundle: {
        manifest: {
          schoolId,
          sessionId: scope.sessionId ?? null,
          termId: scope.termId ?? null,
          producedAt: new Date().toISOString(),
          formatVersion: 2,
          /**
           * WHAT THIS ARCHIVE ACTUALLY COVERS.
           *
           * Absent means the WHOLE school — a deliberate full export, which is
           * what a school leaving or backing everything up wants. Present means
           * the sections below were bounded to it.
           */
          coversFrom: window ? window.from.toISOString().slice(0, 10) : null,
          coversTo: window ? window.to.toISOString().slice(0, 10) : null,
          coversLabel: window ? window.label : "whole school",
          /** Bounded to the window above. */
          scopedSections: window
            ? ["enrollments", "attendance", "attendanceSessions", "subjectResults", "invoices", "workflowRequests", "auditLog"]
            : [],
          /**
           * NOT bounded — a point-in-time picture as at `producedAt`, and said
           * so rather than left to be assumed. A roster and an employment
           * record have no term: scoping them to one would produce an archive
           * missing the very people its other sections are about.
           */
          snapshotSections: [
            "students", "studentProfiles", "staff", "payrollRuns",
            // The lookups that make everything else readable.
            "subjects", "classes", "academicSessions", "terms",
          ],
          // Named loudly: whoever opens this in ten years must know what is in it
          // before they forward it to anyone.
          contains: "Whole institutional record, INCLUDING staff employment records and decrypted salaries.",
          /**
           * WHAT IS NOT IN HERE, and why.
           *
           * The same ambiguity the student export bundle's `coverage` manifest
           * exists to remove, one level up: a school opening this in ten years
           * cannot otherwise tell whether a missing emergency contact means the
           * child had none or means the archive never carried them. This
           * artifact is what a school takes away for its own retention, so the
           * question "is this all of it?" has to be answerable FROM the file.
           *
           * Each entry says what to ask for instead — a reader ten years from
           * now has no other route.
           */
          excludedSections: EXCLUDED_SECTIONS,
          // A capped section is stated. An archive that silently holds half a
          // year would be believed to be complete.
          truncatedSections: truncated,
          sectionCounts: sections,
        },
        students, studentProfiles: profiles, enrollments, attendance,
        attendanceSessions, subjects, classes, academicSessions, terms,
        subjectResults: results, invoices, workflowRequests: workflows,
        auditLog, staff, payrollRuns: payroll,
      },
    };
  }

  /** The archives this school holds. Metadata only — never the contents. */
  async list(p: Principal): Promise<ArchiveSummary[]> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const rows = (await tx.schoolArchive.findMany({ orderBy: { createdAt: "desc" } })) as Array<
        Record<string, unknown>
      >;
      // The window each archive covers, resolved in TWO queries for the whole
      // list rather than one per row — a list of fifteen years is otherwise a
      // query multiplier on a page that is already reading storage metadata.
      const termIds = [...new Set(rows.map((r) => r.termId).filter(Boolean) as string[])];
      const sessionIds = [...new Set(rows.map((r) => r.sessionId).filter(Boolean) as string[])];
      const [terms, sessions] = await Promise.all([
        termIds.length
          ? (tx.term.findMany({
              where: { id: { in: termIds } },
              select: { id: true, startDate: true, endDate: true },
            }) as Promise<Array<{ id: string; startDate: Date | null; endDate: Date | null }>>)
          : Promise.resolve([]),
        sessionIds.length
          ? (tx.academicSession.findMany({
              where: { id: { in: sessionIds } },
              select: { id: true, startDate: true, endDate: true },
            }) as Promise<Array<{ id: string; startDate: Date | null; endDate: Date | null }>>)
          : Promise.resolve([]),
      ]);
      const termById = new Map(terms.map((t) => [t.id, t]));
      const sessionById = new Map(sessions.map((x) => [x.id, x]));
      return rows.map((r) => {
        // A term wins over a session: an archive scoped to a term stored both,
        // and the term is the narrower truth.
        const t = r.termId ? termById.get(String(r.termId)) : undefined;
        const sess = r.sessionId ? sessionById.get(String(r.sessionId)) : undefined;
        const src = t ?? sess;
        // Dates can be absent even when an id is stored — a term whose dates
        // were cleared afterwards. Reported as unbounded rather than guessed at,
        // because a half-known window is worse than a stated unknown.
        const scope =
          src?.startDate && src.endDate
            ? { kind: (t ? "term" : "session") as "term" | "session", from: src.startDate, to: src.endDate }
            : null;
        return {
          id: String(r.id),
          label: String(r.label),
          sizeBytes: Number(r.sizeBytes),
          checksum: String(r.checksum),
          sections: (r.sections ?? {}) as Record<string, number>,
          containsHrPii: Boolean(r.containsHrPii),
          createdAt: r.createdAt as Date,
          scope,
        };
      });
    });
  }

  /**
   * Refuse to hand out a link to an archive body that is not the one recorded.
   *
   * One 1-byte ranged read on the happy path. `head` answers null for ANY
   * failure, so a null is followed by `exists` — which re-raises anything but
   * a not-found — to tell "the file is gone" from "storage did not answer":
   * the first is a lost record a school must be told about, the second is a
   * retry.
   */
  private async assertBodyIntact(rec: {
    storageKey: string; label: string; sizeBytes: number; createdAt: Date; termId: string | null;
  }): Promise<void> {
    const taken = rec.createdAt.toISOString().slice(0, 10);
    // The way out must be one that WORKS: a term is archived once (UNIQUE
    // schoolId, termId), so "archive the same term again" is refused — the
    // whole session is the archive that can still be taken.
    const retake = rec.termId
      ? "archive the whole session this term belongs to"
      : "take a new archive of the same period";
    const found = await this.storage.head(rec.storageKey, 1);
    if (!found) {
      // An `exists` that THROWS is storage not answering, not a missing file.
      const gone = await this.storage.exists(rec.storageKey).then((present) => !present, () => false);
      if (!gone) {
        throw new ServiceUnavailableException(
          "Storage did not answer, so the archive could not be checked. Nothing was changed — try again in a moment.",
        );
      }
      this.logger.error(`archive body MISSING key=${rec.storageKey} label="${rec.label}" taken=${taken}`);
      throw new GoneException(
        `The file for the archive "${rec.label}" (taken ${taken}) is no longer in storage, so it cannot be downloaded. ` +
          `The record of what it contained is kept. To get a file, ${retake} — it will hold the records as they are now, not as they were on that date.`,
      );
    }
    if (found.size !== rec.sizeBytes) {
      this.logger.error(`archive body SIZE MISMATCH key=${rec.storageKey} recorded=${rec.sizeBytes} found=${found.size}`);
      throw new ConflictException(
        `The stored file for the archive "${rec.label}" (taken ${taken}) is not the one recorded: ${found.size} bytes are in storage where ${rec.sizeBytes} were written. ` +
          `It is not being handed out as that archive. To get a file, ${retake}; and report this to your platform operator.`,
      );
    }
  }

  /**
   * A time-limited link to the archive body.
   *
   * AUDITED BEFORE THE URL IS MINTED, not after: once the link exists the
   * download can happen anywhere, so the record of who asked has to be written
   * whether or not they go on to fetch it.
   */
  async download(p: Principal, archiveId: string): Promise<{ url: string; checksum: string }> {
    const row = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) =>
      tx.schoolArchive.findFirst({ where: { id: archiveId } }),
    );
    if (!row) throw new NotFoundException("Not found");
    const rec = row as unknown as {
      storageKey: string; checksum: string; label: string; sizeBytes: number; createdAt: Date; termId: string | null;
    };

    // THE ROW IS NOT THE FILE. A link was minted for whatever the row named,
    // so an archive whose bytes had gone answered 201 with a URL that then
    // failed in storage with a bare "Not available" — measured on the local
    // stack, where three archives taken before the storage volume existed lost
    // their bytes on a rebuild and kept their rows. Check the object first and
    // say what is wrong. Size, not only presence: a file that is there but is
    // not the size recorded is not the archive this row vouches for.
    await this.assertBodyIntact(rec);

    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "privacy.archive.download",
          entity: "school_archive",
          entityId: archiveId,
          schoolId: p.schoolId,
          metadata: { label: rec.label, checksum: rec.checksum },
        },
        tx,
      ),
    );
    const { url } = await this.storage.presignDownload({
      key: rec.storageKey,
      filename: `${rec.label.replace(/[^\w.-]+/g, "-")}-archive.json`,
    });
    // Returned so the recipient can verify the bytes are the bytes we recorded.
    return { url, checksum: rec.checksum };
  }

  /**
   * ARCHIVE EVERY TERM THAT HAS ENDED AND IS NOT YET ARCHIVED.
   *
   * Runs daily and does nothing on almost every day — which is the point. A term
   * boundary is a date nobody is watching for, and "take the archive at the end
   * of term" is exactly the instruction a school forgets in the week it matters
   * most, because the end of term is the busiest week they have.
   *
   * WHY A TERM AND NOT A YEAR. A year-end archive means a question about the
   * first term is answered from a snapshot taken eight months later, by which
   * time the retention sweeps have already deleted that term's telemetry. Per
   * term, the data is archived while it still exists.
   *
   * IDEMPOTENT IN THE DATABASE, not in this method: a UNIQUE (schoolId, termId)
   * means a second attempt fails at the constraint rather than relying on this
   * sweep's memory, which a restart erases. A duplicate archive is not harmless
   * — two files with one name and different checksums is the ambiguity the whole
   * feature exists to prevent.
   *
   * Runs as SYSTEM, per school, through the ordinary tenant path so RLS still
   * bounds every read.
   */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async archiveEndedTerms(
    trigger: "SCHEDULED" | "MANUAL",
    onlySchoolId?: string,
  ): Promise<{
    scanned: number;
    archived: number;
    skipped: number;
    undated: number;
    failed: number;
    backlog: number;
  }> {
    const client = this.privileged.client;
    const result = { scanned: 0, archived: 0, skipped: 0, undated: 0, failed: 0, backlog: 0 };
    if (!client) {
      if (trigger === "SCHEDULED") this.logger.log("term archive skipped (no privileged client)");
      return result;
    }

    // A grace window: archive a few days AFTER the term ends, so late marks and
    // corrections entered in the final week are inside the snapshot rather than
    // stranded outside it.
    const cutoff = new Date(Date.now() - TERM_ARCHIVE_GRACE_DAYS * 86_400_000);
    // ALREADY-ARCHIVED TERMS ARE EXCLUDED BY THE QUERY, not skipped after it.
    //
    // This selected the OLDEST 500 ended terms and then filtered the archived
    // ones out in memory. So once the first 500 were archived the sweep took the
    // same 500 every single night, skipped all of them, and NEVER REACHED TERM
    // 501. Measured on a 5,000-school fleet with 15,600 ended terms due: run one
    // archived 500, and runs two through seven archived NOTHING — `archived=0
    // skipped=500` on repeat, with 15,100 terms that would never be archived at
    // all.
    //
    // It survived because that line reads like health. "Nothing archived,
    // everything already archived" is exactly what a caught-up sweep looks like,
    // and `lastOk` was true with `failed: 0` throughout. The BACKLOG counter
    // added for the notification sweep is what made it visible — and it stayed
    // frozen at 15,103 for six consecutive runs, which is the diagnosis that
    // counter exists to give.
    //
    // Raw SQL because the exclusion is an anti-join: passing every archived
    // termId back as an `IN` list is the thing that does not scale, and Prisma
    // has no relation declared between Term and SchoolArchive.
    // ONE SCHOOL WHEN A SCHOOL ASKED. `privacy.archive.manage` is a per-school
    // permission held by principal and school_admin, and this ran the fleet: a
    // demo principal pressing "Run now" created 500 permanent archives in 500
    // OTHER schools — a full snapshot of each institution's term, uploaded to
    // storage and recorded in their registry, by somebody with no standing in
    // any of them. Measured live: the probe fleet went 3,500 -> 4,000 archives,
    // not one of them the presser's. The nightly scheduler still sweeps
    // everyone; a manual press is either the caller's own school or a platform
    // operator's. See "A MANUAL TRIGGER MUST MATCH THE PERMISSION THAT GATES
    // IT" — third instance of that class.
    const scope = onlySchoolId ? Prisma.sql`AND t."schoolId" = ${onlySchoolId}::uuid` : Prisma.empty;
    const dueSql = Prisma.sql`
      FROM "term" t
      WHERE t."endDate" IS NOT NULL
        AND t."endDate" < ${cutoff}
        ${scope}
        AND NOT EXISTS (SELECT 1 FROM "school_archive" a WHERE a."termId" = t.id)
    `;
    const terms = (await client.$queryRaw(Prisma.sql`
      SELECT t.id, t."schoolId", t.name, t."sessionId", t."endDate", t."startDate"
      ${dueSql}
      ORDER BY t."endDate" ASC
      LIMIT 500
    `)) as Array<{ id: string; schoolId: string; name: string; sessionId: string; endDate: Date; startDate: Date | null }>;
    // Ended, UNARCHIVED terms this run did not reach — see
    // `JobStatus.lastBacklog`. Counted over the same predicate the page uses, so
    // it FALLS as the sweep works through the fleet. Counting all due terms
    // instead made it a constant, which tells an operator nothing about whether
    // the job is keeping up.
    const [{ n: totalDue } = { n: 0 }] = (await client.$queryRaw(
      Prisma.sql`SELECT count(*)::int AS n ${dueSql}`,
    )) as Array<{ n: number }>;
    result.backlog = Math.max(0, totalDue - terms.length);

    // A term with no START date cannot be archived AS a term — the window is
    // what makes the archive about that term rather than about everything.
    // Counted and reported rather than retried and logged every night: a sweep
    // that fails on the same rows for ever teaches its reader to ignore it.
    const undated = terms.filter((t) => !t.startDate);
    result.undated = undated.length;
    if (undated.length > 0) {
      this.logger.warn(
        `${undated.length} ended term(s) have no start date and were not archived: ` +
          undated.map((t) => `${t.name} (school=${t.schoolId})`).join(", "),
      );
    }

    const already = new Set(
      (
        (await client.schoolArchive.findMany({
          where: { termId: { in: terms.map((t) => t.id) } },
          select: { termId: true },
        })) as Array<{ termId: string | null }>
      ).map((a) => a.termId),
    );

    for (const t of terms.filter((t) => t.startDate)) {
      result.scanned++;
      if (already.has(t.id)) {
        result.skipped++;
        continue;
      }
      try {
        // SYSTEM actor: nobody clicked this, and attributing it to a person
        // would put a name against an act they did not perform.
        await this.create(
          { schoolId: t.schoolId, userId: SYSTEM_ACTOR_ID, roles: [], permissions: [] },
          { label: t.name, sessionId: t.sessionId, termId: t.id },
        );
        result.archived++;
        this.logger.log(`archived term ${t.name} for school=${t.schoolId}`);
      } catch (err) {
        // One school's failure must not stop the rest. A term left unarchived is
        // retried tomorrow; a sweep that dies halfway is not.
        //
        // COUNTED SEPARATELY from `skipped`, which two lines above means "already
        // archived". Sharing the counter made a term the sweep COULD NOT do
        // indistinguishable from one it had no need to, and the jobs console
        // reads `failed` by name — so a failing school showed as a clean run.
        result.failed++;
        this.logger.error(`term archive failed school=${t.schoolId} term=${t.id}: ${(err as Error).message}`);
      }
    }
    return result;
  }
}