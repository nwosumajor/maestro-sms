// =============================================================================
// RecruitmentService — job requisitions + applicant pipeline (ATS-lite)
// =============================================================================
// Tenant-isolated (RLS); gated by hr.recruit.manage. Applicants move through a
// pipeline; on HIRE, `convert` provisions a User + Employee in the SAME tenant
// (the app role may INSERT user/employee under its GUC — no privileged client
// needed, unlike cross-tenant onboarding). Every mutation is audit-logged.
// =============================================================================

import { BadRequestException, ConflictException, GoneException, Inject, Injectable, NotFoundException, Optional } from "@nestjs/common";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { Prisma } from "@sms/db";
import { CV_RETENTION_MONTHS, cvRetainUntil, type ApplicantDto, type JobRequisitionDto } from "@sms/types";
import { STORAGE_PROVIDER, type StorageProvider } from "../documents/storage.provider";

/** The CV ceiling — enforced on the way IN (multer) and on the way OUT (the read). */
export const MAX_CV_BYTES = 5 * 1024 * 1024; // 5 MB
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
} from "../integrity/integrity.foundation";
import { SuppliedDocumentsService } from "../documents/supplied-documents.service";
import { StaffLifecycleService } from "./staff-lifecycle.service";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
const STAGES = ["APPLIED", "SCREENING", "INTERVIEW", "OFFER", "HIRED", "REJECTED"];
const ZERO = "00000000-0000-0000-0000-000000000000"; // system actor for public intake

@Injectable()
export class RecruitmentService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    // REQUIRED, not @Optional. A hire that silently skipped the paperwork is
    // the defect this fixes; making these optional would let the same thing
    // happen again the moment a wiring was forgotten, and nothing would say so.
    private readonly supplied: SuppliedDocumentsService,
    private readonly lifecycle: StaffLifecycleService,
    // Cross-tenant COUNTS for the public careers index only. @Optional so every
    // existing unit wiring keeps working, and null when no privileged URL is
    // configured — the index degrades to "unknown", never to a wrong answer.
    @Optional() private readonly privileged?: PrivilegedDatabaseService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  // --- requisitions ----------------------------------------------------------
  async createRequisition(
    p: Principal,
    input: { title: string; department?: string | null; description?: string | null; openings?: number },
  ): Promise<JobRequisitionDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const r = await tx.jobRequisition.create({
        data: { schoolId: p.schoolId, title: input.title, department: input.department ?? null, description: input.description ?? null, openings: input.openings ?? 1, status: "OPEN", createdById: p.userId },
      });
      await this.audit.record(
        { actorId: p.userId, action: "hr.recruit.requisition.create", entity: "job_requisition", entityId: r.id, schoolId: p.schoolId },
        tx,
      );
      return this.reqDto(r, 0);
    });
  }

  async setRequisitionStatus(p: Principal, id: string, status: string): Promise<JobRequisitionDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const r = await tx.jobRequisition.findFirst({ where: { id } });
      if (!r) throw new NotFoundException("Requisition not found");
      // closedAt is the moment every candidate not hired was turned down — it
      // starts their CV's retention. Kept from the FIRST close (CLOSED then
      // FILLED is one ending, not two), cleared if the vacancy is reopened.
      const closing = status === "CLOSED" || status === "FILLED";
      const closedAt = closing ? (r.closedAt ?? new Date()) : null;
      const updated = await tx.jobRequisition.update({ where: { id }, data: { status, closedAt } });
      await this.audit.record(
        { actorId: p.userId, action: "hr.recruit.requisition.status", entity: "job_requisition", entityId: id, schoolId: p.schoolId, metadata: { status } },
        tx,
      );
      const count = await tx.applicant.count({ where: { requisitionId: id } });
      return this.reqDto(updated, count);
    });
  }

  async listRequisitions(p: Principal): Promise<JobRequisitionDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const reqs = await tx.jobRequisition.findMany({ orderBy: { createdAt: "desc" } });
      if (reqs.length === 0) return [];
      // Batch the applicant counts in ONE groupBy (not one count per requisition).
      const counts = await tx.applicant.groupBy({
        by: ["requisitionId"],
        where: { requisitionId: { in: reqs.map((r) => r.id) } },
        _count: { _all: true },
      });
      const byReq = new Map(counts.map((c) => [c.requisitionId, c._count._all]));
      return reqs.map((r) => this.reqDto(r, byReq.get(r.id) ?? 0));
    });
  }

  // --- applicants ------------------------------------------------------------
  async addApplicant(
    p: Principal,
    requisitionId: string,
    input: { name: string; email: string; phone?: string | null; notes?: string | null },
  ): Promise<ApplicantDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const req = await tx.jobRequisition.findFirst({ where: { id: requisitionId } });
      if (!req) throw new NotFoundException("Requisition not found");
      const a = await tx.applicant.create({
        data: { schoolId: p.schoolId, requisitionId, name: input.name, email: input.email, phone: input.phone ?? null, notes: input.notes ?? null, stage: "APPLIED", createdById: p.userId },
      });
      await this.audit.record(
        { actorId: p.userId, action: "hr.recruit.applicant.add", entity: "applicant", entityId: a.id, schoolId: p.schoolId },
        tx,
      );
      return this.applicantDto(a, req.closedAt);
    });
  }

  async listApplicants(p: Principal, requisitionId?: string): Promise<ApplicantDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const rows = await tx.applicant.findMany({ where: requisitionId ? { requisitionId } : {}, orderBy: { createdAt: "desc" } });
      // One read for every vacancy on the page, not one per applicant.
      const reqs = await tx.jobRequisition.findMany({
        where: { id: { in: [...new Set(rows.map((a) => a.requisitionId))] } },
        select: { id: true, closedAt: true },
      });
      const closedAt = new Map(reqs.map((r) => [r.id, r.closedAt]));
      return rows.map((a) => this.applicantDto(a, closedAt.get(a.requisitionId) ?? null));
    });
  }

  async moveStage(p: Principal, applicantId: string, stage: string): Promise<ApplicantDto> {
    if (!STAGES.includes(stage)) throw new BadRequestException("invalid stage");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const a = await tx.applicant.findFirst({ where: { id: applicantId } });
      if (!a) throw new NotFoundException("Applicant not found");
      // decidedAt: a REJECTION starts the CV's retention clock (HIRED is a
      // decision too, and keeps the CV). Moving back into the pipeline clears
      // it — a candidate reconsidered is not turned down.
      const decided = stage === "REJECTED" || stage === "HIRED";
      const decidedAt = decided ? (a.stage === stage && a.decidedAt ? a.decidedAt : new Date()) : null;
      const updated = await tx.applicant.update({ where: { id: applicantId }, data: { stage, decidedAt } });
      const req = await tx.jobRequisition.findFirst({ where: { id: updated.requisitionId }, select: { closedAt: true } });
      await this.audit.record(
        { actorId: p.userId, action: "hr.recruit.applicant.stage", entity: "applicant", entityId: applicantId, schoolId: p.schoolId, metadata: { stage } },
        tx,
      );
      return this.applicantDto(updated, req?.closedAt ?? null);
    });
  }

  /** Convert a hired applicant into a User + Employee in this tenant. One-time creds. */
  async convert(
    p: Principal,
    applicantId: string,
    input: { jobTitle?: string },
  ): Promise<{ userId: string; email: string; tempPassword: string }> {
    // Always generated: HR never chooses a new colleague's password (F32).
    const tempPassword = crypto.randomBytes(9).toString("base64url");
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const a = await tx.applicant.findFirst({ where: { id: applicantId } });
      if (!a) throw new NotFoundException("Applicant not found");
      if (a.convertedUserId) throw new BadRequestException("Applicant already converted");
      // Same-school fast check; the create below is the authoritative guard since
      // user.email is GLOBALLY unique but this RLS-scoped read only sees THIS school.
      if (await tx.user.findFirst({ where: { email: a.email }, select: { id: true } })) {
        throw new ConflictException("A user with that email already exists");
      }
      const req = await tx.jobRequisition.findFirst({ where: { id: a.requisitionId }, select: { title: true } });
      let user: { id: string };
      try {
        // SECURITY (finding F32): a ONE-TIME credential — changed at first
        // sign-in and stale after 7 days unused — like every other provisioning
        // path. It defaulted to passwordChangedAt = now(), i.e. a permanent
        // password the issuer went on knowing.
        user = await tx.user.create({
          data: {
            schoolId: p.schoolId,
            email: a.email,
            name: a.name,
            passwordHash,
            passwordChangedAt: null,
            tempPasswordSetAt: new Date(),
          },
        });
      } catch (e) {
        // P2002 = unique violation: the email belongs to a user in ANOTHER school
        // (invisible to the RLS-scoped check above). Surface a clean 409, not a 500.
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
          throw new ConflictException("That email is already in use");
        }
        throw e;
      }
      await tx.employee.create({
        data: { schoolId: p.schoolId, userId: user.id, jobTitle: input.jobTitle ?? req?.title ?? "Staff", startDate: new Date(), status: "ACTIVE" },
      });
      await tx.applicant.update({ where: { id: applicantId }, data: { stage: "HIRED", convertedUserId: user.id, decidedAt: new Date() } });

      // THE PAPERWORK FOLLOWS THEM, in this same transaction — hiring somebody
      // is one decision, so the account, the employment record, their documents
      // and the onboarding list either all happen or none do.
      //
      // Until now the CV a candidate uploaded at application time went nowhere:
      // convert() created the user and the employee and never looked at
      // `cvKey`, so the one document the school had actually collected was
      // orphaned the moment they were hired. And the onboarding checklist —
      // built for exactly this, with default tasks per type — was never created
      // by the one event that should create it.
      const promoted = await this.supplied.promoteApplicantInTx(tx, {
        schoolId: p.schoolId,
        actorId: p.userId,
        applicantId,
        userId: user.id,
        cvKey: a.cvKey,
        cvName: a.cvName,
      });
      await this.lifecycle.createChecklistInTx(tx, p.schoolId, p.userId, user.id, "ONBOARDING");

      await this.audit.record(
        {
          actorId: p.userId,
          action: "hr.recruit.convert",
          entity: "applicant",
          entityId: applicantId,
          schoolId: p.schoolId,
          metadata: { userId: user.id, documentsCarried: promoted.promoted + (promoted.cvCarried ? 1 : 0) },
        },
        tx,
      );
      return { userId: user.id, email: a.email, tempPassword };
    });
  }

  // --- PUBLIC careers surface (mirrors the /apply admissions pattern) --------
  /** PUBLIC: a school's OPEN vacancies by slug. No auth, no PII — title/
   *  department/description only. School resolved via the RLS-exempt registry. */
  async publicOpenings(
    slug: string,
  ): Promise<{ school: string; jobs: { id: string; title: string; department: string | null; description: string | null; openings: number }[] }> {
    const school = await this.db.runAsTenant<{ id: string; name: string } | null>(
      { schoolId: ZERO, userId: ZERO },
      (tx) => tx.school.findFirst({ where: { slug, status: "ACTIVE", isPlatform: false }, select: { id: true, name: true } }),
    );
    if (!school) throw new NotFoundException("School not found");
    const jobs = await this.db.runAsTenant({ schoolId: school.id, userId: ZERO }, (tx) =>
      tx.jobRequisition.findMany({
        where: { status: "OPEN" },
        orderBy: { createdAt: "desc" },
        select: { id: true, title: true, department: true, description: true, openings: true },
      }),
    );
    return { school: school.name, jobs };
  }

  /**
   * PUBLIC: the careers INDEX — schools that actually have an open vacancy,
   * with how many.
   *
   * The index used to list every active school and invite the visitor to "view
   * vacancies" at each. Measured on the live stack, two of three schools had
   * ZERO open requisitions, so most of those links were dead ends a job seeker
   * could only discover by clicking. Counting here also replaces the N page
   * loads that discovery cost with ONE query.
   *
   * Cross-tenant by nature, so the count comes from the privileged client in a
   * single groupBy — NOT a per-school loop under each tenant GUC, which would
   * be one query per school on a public, unauthenticated page.
   *
   * NOTHING TENANT-PRIVATE CROSSES: a school's name, slug and a COUNT of
   * postings it publishes to the world anyway. No requisition rows, no
   * applicants. When no privileged URL is configured the count is unavailable,
   * and every school is returned with `openings: null` so the page can say it
   * does not know rather than claim a school is not hiring.
   */
  @RunsPrivileged()
  async publicCareersIndex(): Promise<
    { id: string; name: string; slug: string; openings: number | null }[]
  > {
    const schools = await this.db.runAsTenant<{ id: string; name: string; slug: string }[]>(
      { schoolId: ZERO, userId: ZERO },
      (tx) =>
        tx.school.findMany({
          where: { status: "ACTIVE", isPlatform: false },
          select: { id: true, name: true, slug: true },
          orderBy: { name: "asc" },
        }),
    );
    const privileged = this.privileged?.client;
    if (!privileged) {
      return schools.map((s) => ({ ...s, openings: null }));
    }
    const grouped = (await privileged.jobRequisition.groupBy({
      by: ["schoolId"],
      where: { status: "OPEN", schoolId: { in: schools.map((s) => s.id) } },
      _count: { _all: true },
    })) as unknown as Array<{ schoolId: string; _count: { _all: number } }>;
    const openBySchool = new Map(grouped.map((g) => [g.schoolId, g._count._all]));
    return schools
      .map((s) => ({ ...s, openings: openBySchool.get(s.id) ?? 0 }))
      .filter((s) => (s.openings ?? 0) > 0);
  }

  /** PUBLIC: apply to an OPEN vacancy. Quarantined intake exactly like the
   *  admissions portal: the applicant lands in the school's ATS pipeline
   *  (stage APPLIED) — never anywhere near staff or student data. One
   *  application per (email, requisition). */
  async publicApply(
    slug: string,
    input: { requisitionId: string; name: string; email: string; phone?: string; note?: string },
    cv?: { buffer: Buffer; originalname: string } | null,
  ): Promise<{ id: string; stage: string }> {
    const school = await this.db.runAsTenant<{ id: string } | null>(
      { schoolId: ZERO, userId: ZERO },
      (tx) => tx.school.findFirst({ where: { slug, status: "ACTIVE", isPlatform: false }, select: { id: true } }),
    );
    if (!school) throw new NotFoundException("School not found");
    // CV upload happens BEFORE the tx (storage isn't transactional); on any
    // application failure the object is deleted best-effort. PDF-only is
    // enforced by MAGIC BYTES, not the client's content-type claim.
    let cvKey: string | null = null;
    let cvName: string | null = null;
    if (cv) {
      if (cv.buffer.subarray(0, 5).toString() !== "%PDF-") {
        throw new BadRequestException("The CV must be a PDF file");
      }
      cvName = (cv.originalname || "cv.pdf").replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 120);
      cvKey = `careers/${school.id}/${crypto.randomUUID()}.pdf`;
      await this.storage.upload({ key: cvKey, body: cv.buffer, contentType: "application/pdf" });
    }
    try {
      return await this.applyTx(school.id, input, cvKey, cvName);
    } catch (e) {
      if (cvKey) await this.storage.delete(cvKey).catch(() => undefined);
      throw e;
    }
  }

  private async applyTx(
    schoolId: string,
    input: { requisitionId: string; name: string; email: string; phone?: string; note?: string },
    cvKey: string | null,
    cvName: string | null,
  ): Promise<{ id: string; stage: string }> {
    const school = { id: schoolId };
    return this.db.runAsTenant({ schoolId: school.id, userId: ZERO }, async (tx) => {
      // Under this school's GUC a foreign requisitionId simply isn't found (404).
      const req = await tx.jobRequisition.findFirst({ where: { id: input.requisitionId }, select: { id: true, status: true } });
      if (!req || req.status !== "OPEN") throw new NotFoundException("This vacancy is not open");
      const email = input.email.trim().toLowerCase();
      const dup = await tx.applicant.findFirst({ where: { requisitionId: req.id, email }, select: { id: true } });
      if (dup) throw new ConflictException("You have already applied for this position");
      const row = await tx.applicant.create({
        data: {
          schoolId: school.id,
          requisitionId: req.id,
          name: input.name.trim(),
          email,
          phone: (input.phone ?? "").trim() || null,
          notes: (input.note ?? "").trim() || null,
          stage: "APPLIED",
          createdById: ZERO, // system actor: public intake
          cvKey,
          cvName,
        },
        select: { id: true, stage: true },
      });
      // No audit entry: audit_log.actorId FKs to a real user, and this is an
      // anonymous public intake (same as /public/admissions). The applicant row
      // itself (createdById = ZERO) IS the record of the submission.
      return row;
    });
  }

  /** Download an applicant's CV (hr.recruit.manage; audited — it's PII). */
  async downloadCv(p: Principal, applicantId: string): Promise<{ buffer: Buffer; filename: string }> {
    const meta = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const a = await tx.applicant.findFirst({ where: { id: applicantId }, select: { id: true, cvKey: true, cvName: true, cvRemovedAt: true } });
      if (!a) throw new NotFoundException("No CV on this application");
      if (a.cvRemovedAt) {
        throw new GoneException(
          `This CV was removed on ${a.cvRemovedAt.toISOString().slice(0, 10)}, ${CV_RETENTION_MONTHS} months after the candidate was turned down — the retention rule for applicants who were not hired.`,
        );
      }
      if (!a.cvKey) throw new NotFoundException("No CV on this application");
      await this.audit.record(
        { actorId: p.userId, action: "hr.recruit.cv.download", entity: "applicant", entityId: a.id, schoolId: p.schoolId },
        tx,
      );
      return { cvKey: a.cvKey, cvName: a.cvName ?? "cv.pdf" };
    });
    const buffer = await this.storage.download(meta.cvKey, MAX_CV_BYTES);
    if (!buffer) throw new NotFoundException("CV file is no longer available");
    if (buffer.length > MAX_CV_BYTES) throw new NotFoundException("CV file is no longer available");
    return { buffer, filename: meta.cvName };
  }

  // --- decorators ------------------------------------------------------------
  private reqDto(
    r: { id: string; title: string; department: string | null; description: string | null; status: string; openings: number; createdAt: Date },
    applicantCount: number,
  ): JobRequisitionDto {
    return { id: r.id, title: r.title, department: r.department, description: r.description, status: r.status, openings: r.openings, applicantCount, createdAt: r.createdAt };
  }

  private applicantDto(
    a: {
      id: string; requisitionId: string; name: string; email: string; phone: string | null; stage: string; notes: string | null;
      convertedUserId: string | null; cvName?: string | null; cvKey?: string | null; decidedAt?: Date | null; cvRemovedAt?: Date | null; createdAt: Date;
    },
    requisitionClosedAt: Date | null,
  ): ApplicantDto {
    // A date only where there IS a CV to remove — "kept until" on an
    // application with no CV, or one already removed, says nothing true.
    const retainUntil = a.cvKey
      ? cvRetainUntil({ stage: a.stage, decidedAt: a.decidedAt ?? null, convertedUserId: a.convertedUserId, requisitionClosedAt })
      : null;
    return {
      id: a.id, requisitionId: a.requisitionId, name: a.name, email: a.email, phone: a.phone, stage: a.stage, notes: a.notes,
      convertedUserId: a.convertedUserId, cvName: a.cvName ?? null, cvRetainUntil: retainUntil, cvRemovedAt: a.cvRemovedAt ?? null,
      createdAt: a.createdAt,
    };
  }
}
