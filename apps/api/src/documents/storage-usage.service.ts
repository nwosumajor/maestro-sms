// =============================================================================
// Storage used, per school — one query, two readers
// =============================================================================
// The bucket is shared by every school (keys are prefixed by school id) and the
// storage provider cannot LIST, so "how much does this school store" is answered
// from the ROWS that record each file. One aggregate statement over every table
// that holds an object, grouped by school and category, read two ways:
//   - a school's own leadership (`billing.read`), under the tenant GUC — RLS
//     confines it to their school, and the WHERE says so too;
//   - the platform operator (`platform.tenants.read`), on the privileged client,
//     paged largest first, with platform totals never narrowed by the page.
//
// HONEST ABOUT WHAT IS NOT MEASURED. Some features never recorded a file's
// size (lesson material PDFs, assessment uploads, task files, CVs) and older
// discipline evidence predates its size column. Those are COUNTED in
// `unsizedFiles` and their bytes are not invented — a total that silently
// treated them as zero would understate exactly the schools that use them.
//
// Approval attachments that point at a Vault document (a leave sick note) are
// counted ONCE, under the Vault: the attachment row shares the object.
// =============================================================================
import { Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@sms/db";
import {
  CV_RETENTION_MONTHS,
  REJECTED_SUBMISSION_RETENTION_DAYS,
  STORAGE_LIST_PRICE_USD_PER_GB_MONTH,
  WORKFLOW_ATTACHMENT_RETENTION_YEARS,
  bytesPerStudent,
  isHeavyStorageUser,
  medianOf,
  storageCostVsPrice,
  timesTypical,
  type OperatorSchoolStorageDto,
  type OperatorSchoolStoragePageDto,
  type StorageSort,
  type SchoolStorageDto,
  type StorageCategoryDto,
  type StorageCategoryKey,
  type StorageUsagePageDto,
} from "@sms/types";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { ALL_CUSTOMER_SCHOOLS } from "../operator/operator-fleet";
import { studentsOnRollBySchool } from "../operator/operator-people";
import { TENANT_DATABASE, type Principal, type TenantDatabase } from "../integrity/integrity.foundation";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
export const STORAGE_CATEGORY_LABELS: Record<StorageCategoryKey, string> = {
  vault: "Document vault (report cards, receipts, sick notes)",
  admissions: "Admission documents",
  recordings: "Lesson recordings",
  approvals: "Approval attachments",
  discipline: "Discipline evidence",
  archives: "Session archives",
  materials: "Lesson materials and videos",
  assessments: "Assessment uploads",
  tasks: "Task attachments",
  cvs: "Job applicants' CVs",
};
const ORDER = Object.keys(STORAGE_CATEGORY_LABELS) as StorageCategoryKey[];

/**
 * What removes each kind of file, IN WORDS, so a large figure on the operator's
 * school page reads as "will fall away" or "will only grow". Numbers come from
 * the constants the sweeps use, so the sentence cannot drift from the rule.
 * Archive storage (Glacier Instant Retrieval) is the S3 lifecycle rule in
 * infrastructure/terraform/s3.tf — a year by default (`documents_archive_tier_days`).
 */
export const STORAGE_RETENTION_RULES: Record<StorageCategoryKey, string> = {
  vault: "Kept. Moves to archive storage after a year (about a fifth of the price); removed only by an erasure request.",
  admissions: `A declined applicant's files are removed ${REJECTED_SUBMISSION_RETENTION_DAYS} days after the decision; an admitted pupil's are kept.`,
  recordings: "Removed at the end of the academic session they were taught in (or when the teacher removes them).",
  approvals: `Removed ${WORKFLOW_ATTACHMENT_RETENTION_YEARS} years after the request is decided, sick notes included.`,
  discipline: "Kept with the case. Moves to archive storage after a year.",
  archives: "Kept — a session archive is the school's permanent record. Moves to archive storage after a year.",
  materials: "Kept while the lesson exists; no rule removes them. Rarely watched files tier down automatically.",
  assessments: "Kept with the pupil's work. Moves to archive storage after a year.",
  tasks: "Kept. Moves to archive storage after a year.",
  cvs: `A candidate who was not hired has their CV removed ${CV_RETENTION_MONTHS} months after being turned down (rejected, or the vacancy closed); a hired candidate's moves into their employment record.`,
};
const PAGE_SIZE = 50;
/**
 * HOW LONG ONE PLATFORM AGGREGATE IS REUSED. The operator view sums every file
 * row on the platform — measured 800 ms at 2,000 schools / 2.3M rows, and it
 * grows with the platform's whole lifetime of files — and it ran on EVERY page
 * load, including each click to the next page of the same ranking. Storage
 * changes slowly and the reader is one operator, so the ranking is computed once
 * and reused (per API task), concurrent readers share the one in flight, and
 * the screen states the time. A school's own view stays live: it reads its own
 * rows through the school index (~10 ms at the same volume).
 */
export const PLATFORM_STORAGE_TTL_MS = 10 * 60_000;

type Row = { schoolId: string; cat: StorageCategoryKey; files: number; bytes: number; unsized: number };
type Ranked = Omit<OperatorSchoolStorageDto, "schoolName">;
type PlatformRanking = {
  /** Largest first. */
  ranked: Ranked[];
  platform: Omit<SchoolStorageDto, "schoolId" | "schoolName">;
  typicalBytesPerStudent: number | null;
  heavyCount: number;
  computedAt: Date;
};
type SubscriptionPrice = { priceMinor: number | null; currency: string | null; billingCycle: string | null };

/** The operator's judgement on one school's figures, against a typical value. */
function judge(
  base: Omit<SchoolStorageDto, "schoolName">,
  students: number,
  typical: number | null,
  sub: SubscriptionPrice | null,
): Ranked {
  const perStudent = bytesPerStudent(base.totalBytes, students);
  const multiple = timesTypical(perStudent, typical);
  return {
    ...base,
    students,
    bytesPerStudent: perStudent,
    timesTypical: multiple,
    heavy: isHeavyStorageUser(base.totalBytes, multiple),
    costVsPrice: storageCostVsPrice(base.estimatedMonthlyUsd, sub),
  };
}

const bySize = (a: Ranked, b: Ranked) =>
  b.totalBytes - a.totalBytes || b.totalFiles - a.totalFiles || a.schoolId.localeCompare(b.schoolId);
/** Heaviest per pupil first; schools with nobody on roll last; ties by size. */
const byPerStudent = (a: Ranked, b: Ranked) =>
  (b.timesTypical ?? -1) - (a.timesTypical ?? -1) || bySize(a, b);

/** Every object-bearing table, one row per (school, category). `onlySchool`
 *  narrows it for the tenant reader. */
function usageSql(onlySchool: string | null): Prisma.Sql {
  const f = (col: string) => (onlySchool ? Prisma.sql`AND ${Prisma.raw(col)} = ${onlySchool}::uuid` : Prisma.empty);
  return Prisma.sql`
    SELECT "schoolId", 'vault' AS cat, count(*)::int AS files, coalesce(sum("sizeBytes"),0)::float8 AS bytes,
           count(*) FILTER (WHERE "sizeBytes" IS NULL)::int AS unsized
      FROM document WHERE status = 'UPLOADED' ${f('"schoolId"')} GROUP BY 1
    UNION ALL
    SELECT "schoolId", 'admissions', count(*)::int, coalesce(sum("sizeBytes"),0)::float8, count(*) FILTER (WHERE "sizeBytes" IS NULL)::int
      FROM document_submission WHERE "storageKey" IS NOT NULL ${f('"schoolId"')} GROUP BY 1
    UNION ALL
    SELECT "schoolId", 'recordings', count(*)::int, coalesce(sum("recordingSizeBytes"),0)::float8, count(*) FILTER (WHERE "recordingSizeBytes" IS NULL)::int
      FROM lms_live_session WHERE "recordingKey" IS NOT NULL ${f('"schoolId"')} GROUP BY 1
    UNION ALL
    SELECT "schoolId", 'approvals', count(*)::int, coalesce(sum("sizeBytes"),0)::float8, 0
      FROM workflow_attachment WHERE "bytesRemovedAt" IS NULL AND "fileKey" LIKE 'workflow/%' ${f('"schoolId"')} GROUP BY 1
    UNION ALL
    SELECT "schoolId", 'discipline', count(*)::int, coalesce(sum("sizeBytes"),0)::float8, count(*) FILTER (WHERE "sizeBytes" IS NULL)::int
      FROM discipline_evidence WHERE true ${f('"schoolId"')} GROUP BY 1
    UNION ALL
    SELECT "schoolId", 'archives', count(*)::int, coalesce(sum("sizeBytes"),0)::float8, 0
      FROM school_archive WHERE "storageKey" IS NOT NULL ${f('"schoolId"')} GROUP BY 1
    UNION ALL
    -- ONE ROW PER STORED OBJECT: a clone or a copy to another arm shares the
    -- original's fileKey, so counting items would bill one video several times.
    SELECT "schoolId", 'materials', count(*)::int, coalesce(sum(sz),0)::float8, count(*) FILTER (WHERE sz IS NULL)::int
      FROM (SELECT "schoolId", "fileKey", max("fileSizeBytes") AS sz FROM lms_content
             WHERE "fileKey" IS NOT NULL AND "fileUploaded" ${f('"schoolId"')} GROUP BY 1, 2) lf
     GROUP BY 1
    UNION ALL
    SELECT "schoolId", 'assessments', count(*)::int, 0::float8, count(*)::int
      FROM submission WHERE "fileKey" IS NOT NULL ${f('"schoolId"')} GROUP BY 1
    UNION ALL
    SELECT "schoolId", 'tasks', count(*)::int, 0::float8, count(*)::int
      FROM task_assignment WHERE "attachmentKey" IS NOT NULL ${f('"schoolId"')} GROUP BY 1
    UNION ALL
    SELECT "schoolId", 'cvs', count(*)::int, 0::float8, count(*)::int
      FROM applicant WHERE "cvKey" IS NOT NULL ${f('"schoolId"')} GROUP BY 1
  `;
}

/**
 * Bytes held per school, across every object-bearing table — the SAME inventory
 * the storage page reports, summed. Exported for the finance rollup so "what a
 * school stores" has one definition: a second list of tables would be right
 * until somebody added a ninth kind of upload to only one of them.
 */
export async function storageBytesBySchool(
  client: { $queryRaw<T = unknown>(q: Prisma.Sql): Promise<T> },
): Promise<Map<string, number>> {
  const rows = await client.$queryRaw<Array<{ schoolId: string; bytes: number }>>(Prisma.sql`
    SELECT u."schoolId", coalesce(sum(u.bytes), 0)::float8 AS bytes
      FROM (${usageSql(null)}) u
     GROUP BY u."schoolId"`);
  return new Map(rows.map((r) => [r.schoolId, Number(r.bytes)]));
}

const usd = (bytes: number) => Math.round((bytes / 1024 ** 3) * STORAGE_LIST_PRICE_USD_PER_GB_MONTH * 100) / 100;

function summarise(rows: Row[]): Omit<SchoolStorageDto, "schoolId" | "schoolName"> {
  const byCat = new Map<StorageCategoryKey, StorageCategoryDto>();
  for (const k of ORDER) byCat.set(k, { key: k, label: STORAGE_CATEGORY_LABELS[k], files: 0, bytes: 0, unsizedFiles: 0 });
  for (const r of rows) {
    const c = byCat.get(r.cat)!;
    c.files += r.files;
    c.bytes += Number(r.bytes);
    c.unsizedFiles += r.unsized;
  }
  const categories = ORDER.map((k) => byCat.get(k)!);
  const totalBytes = categories.reduce((n, c) => n + c.bytes, 0);
  return {
    totalBytes,
    totalFiles: categories.reduce((n, c) => n + c.files, 0),
    unsizedFiles: categories.reduce((n, c) => n + c.unsizedFiles, 0),
    categories,
    estimatedMonthlyUsd: usd(totalBytes),
  };
}

@Injectable()
export class StorageUsageService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    private readonly privileged: PrivilegedDatabaseService,
  ) {}

  /** The caller's own school, under RLS. */
  async forMySchool(p: Principal): Promise<SchoolStorageDto> {
    return this.db.runAsTenantReadOnly({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      const rows = (await tx.$queryRaw(usageSql(p.schoolId))) as Row[];
      const school = (await tx.school.findFirst({ where: { id: p.schoolId }, select: { name: true } })) as { name: string } | null;
      return { schoolId: p.schoolId, schoolName: school?.name ?? "", ...summarise(rows) };
    });
  }

  private platformCache: { at: number; value: Promise<PlatformRanking> } | null = null;

  /** The whole-platform aggregate, ranked — computed at most once per TTL, the
   *  in-flight promise shared, and a FAILED computation never cached. */
  private platformRanking(client: NonNullable<PrivilegedDatabaseService["client"]>, now = Date.now()): Promise<PlatformRanking> {
    const hit = this.platformCache;
    if (hit && now - hit.at < PLATFORM_STORAGE_TTL_MS) return hit.value;
    const value = (async () => {
      const rows = (await client.$queryRaw(usageSql(null))) as Row[];
      const bySchool = new Map<string, Row[]>();
      for (const r of rows) {
        const list = bySchool.get(r.schoolId);
        if (list) list.push(r);
        else bySchool.set(r.schoolId, [r]);
      }
      // Pupils and prices for the WHOLE fleet, once per computation: the
      // per-pupil ranking and the typical figure need every school, not the
      // page. Pupils only — the full headcount's DISTINCT staff count is the
      // expensive half and nothing here needs it.
      const [students, subs] = await Promise.all([
        studentsOnRollBySchool(client, ALL_CUSTOMER_SCHOOLS),
        client.schoolSubscription.findMany({ select: { schoolId: true, priceMinor: true, currency: true, billingCycle: true } }),
      ]);
      const priceOf = new Map(
        subs.map((x) => [x.schoolId, { priceMinor: x.priceMinor === null ? null : Number(x.priceMinor), currency: x.currency, billingCycle: x.billingCycle }]),
      );
      const bases = [...bySchool.entries()].map(([schoolId, rs]) => ({ schoolId, ...summarise(rs) }));
      const typical = medianOf(bases.map((b) => bytesPerStudent(b.totalBytes, students.get(b.schoolId) ?? 0)));
      const ranked = bases
        .map((b) => judge(b, students.get(b.schoolId) ?? 0, typical, priceOf.get(b.schoolId) ?? null))
        .sort(bySize);
      return {
        ranked,
        platform: summarise(rows),
        typicalBytesPerStudent: typical,
        heavyCount: ranked.filter((r) => r.heavy).length,
        computedAt: new Date(now),
      };
    })();
    this.platformCache = { at: now, value };
    value.catch(() => {
      if (this.platformCache?.value === value) this.platformCache = null;
    });
    return value;
  }

  /** Every school, largest first (or heaviest per pupil) — the operator's view. */
  @RunsPrivileged()
  async forPlatform(page = 1, sort: StorageSort = "size"): Promise<StorageUsagePageDto> {
    const client = this.privileged.client;
    if (!client) throw new Error("No privileged database: the platform storage report needs DATABASE_MIGRATE_URL.");
    const { ranked, platform, computedAt, typicalBytesPerStudent, heavyCount } = await this.platformRanking(client);
    const ordered = sort === "perStudent" ? [...ranked].sort(byPerStudent) : ranked;
    const p = Math.max(1, Math.floor(page));
    const slice = ordered.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE);
    const names = new Map(
      (
        (await client.school.findMany({ where: { id: { in: slice.map((s) => s.schoolId) } }, select: { id: true, name: true } })) as Array<{
          id: string;
          name: string;
        }>
      ).map((s) => [s.id, s.name]),
    );
    return {
      items: slice.map((s) => ({ ...s, schoolName: names.get(s.schoolId) ?? "Unknown school" })),
      sort,
      total: ranked.length,
      page: p,
      pageSize: PAGE_SIZE,
      platform,
      typicalBytesPerStudent,
      heavyCount,
      computedAt,
      refreshSeconds: PLATFORM_STORAGE_TTL_MS / 1000,
    };
  }

  /**
   * ONE school, for the operator's school page. Its own figures are read LIVE
   * (its rows, through the school index — ~10 ms at 2,000 schools / 2.3M rows);
   * the typical figure it is compared with is the platform's, from the cached
   * ranking, and says when it was computed. 404 for a school that is not a
   * customer school, the same as every other operator school read.
   */
  @RunsPrivileged()
  async forSchoolAsOperator(schoolId: string): Promise<OperatorSchoolStoragePageDto> {
    const client = this.privileged.client;
    if (!client) throw new Error("No privileged database: the platform storage report needs DATABASE_MIGRATE_URL.");
    const school = await client.school.findFirst({ where: { id: schoolId, isPlatform: false }, select: { id: true, name: true } });
    if (!school) throw new NotFoundException("School not found");
    const [rows, students, sub, ranking] = await Promise.all([
      client.$queryRaw(usageSql(schoolId)) as Promise<Row[]>,
      studentsOnRollBySchool(client, [schoolId]),
      client.schoolSubscription.findFirst({ where: { schoolId }, select: { priceMinor: true, currency: true, billingCycle: true } }),
      this.platformRanking(client),
    ]);
    const price = sub ? { priceMinor: sub.priceMinor === null ? null : Number(sub.priceMinor), currency: sub.currency, billingCycle: sub.billingCycle } : null;
    const judged = judge({ schoolId, ...summarise(rows) }, students.get(schoolId) ?? 0, ranking.typicalBytesPerStudent, price);
    return {
      school: { ...judged, schoolName: school.name },
      typicalBytesPerStudent: ranking.typicalBytesPerStudent,
      typicalComputedAt: ranking.computedAt,
      retention: ORDER.map((key) => ({ key, rule: STORAGE_RETENTION_RULES[key] })),
    };
  }
}
