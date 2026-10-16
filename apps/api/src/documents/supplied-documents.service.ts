// =============================================================================
// Documents a school asks somebody for — requirements, and what came back
// =============================================================================
// Step 2 and 3 of the module: the school's list, and the submissions filed
// against it. Both flows — a family at admission, a candidate at hire — run
// through here, because the shape is identical and a second implementation is
// how the two drift.
//
// AUTHORITY IS SPLIT BY SCOPE, and deliberately reuses permissions that already
// exist rather than minting new ones (a new permission needs the seed re-run
// against every live database before the endpoint works at all):
//
//   STUDENT_ADMISSION -> student.profile.write   (principal / school_admin / junior_admin)
//   STAFF_ONBOARDING  -> hr.write                (principal / school_admin / hr_clerk / hr_manager)
//
// The controller gates coarsely on document.write, which is staff-only; this
// narrows it to the people whose job the paperwork actually is. An HR clerk has
// no business verifying a pupil's birth certificate, and a registrar none
// verifying a teacher's licence.
// =============================================================================

import { SchoolRegionService } from "../foundation/school-region.service";
import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import {
  MAX_SUBMISSIONS_PER_SUBJECT,
  MAX_UPLOAD_BYTES,
  REQUIREMENT_SCOPES,
  SUBMISSION_SUBJECTS,
  defaultRequirements,
  outstandingRequirements,
  submissionProgress,
  type DocumentRequirementDto,
  type DocumentSubmissionDto,
  type RequirementScope,
  type SubmissionChecklistDto,
  type SubmissionStatus,
  type SubmissionSubject,
  type UploadTicketDto,
} from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import { STORAGE_PROVIDER, type StorageProvider } from "./storage.provider";
import { baseContentType, isAcceptedUploadType, sniffUploadType } from "./sniff-upload";
import { sealUpload } from "./verify-upload";

/**
 * The size a ticket is issued for, refused here rather than after the upload.
 * The link signs this exact figure, so a file of any other size is refused by
 * storage itself — and one over the limit never gets a link at all, which on
 * a phone saves the family the data of sending it.
 */
function assertWithinDocumentLimit(sizeBytes: number): void {
  if (sizeBytes > MAX_UPLOAD_BYTES) {
    throw new BadRequestException(
      `That file is ${(sizeBytes / 1024 / 1024).toFixed(1)} MB. The limit is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB — please send a smaller copy.`,
    );
  }
}
import { EVER_ENROLLED_STUDENT, NOT_A_STUDENT } from "../common/student-scope";

/** Which half of the school a subject belongs to. */
const SCOPE_OF_SUBJECT: Record<SubmissionSubject, RequirementScope> = {
  ADMISSION_APPLICATION: "STUDENT_ADMISSION",
  STUDENT: "STUDENT_ADMISSION",
  APPLICANT: "STAFF_ONBOARDING",
  STAFF: "STAFF_ONBOARDING",
};

const PERMISSION_OF_SCOPE: Record<RequirementScope, string> = {
  STUDENT_ADMISSION: "student.profile.write",
  STAFF_ONBOARDING: "hr.write",
};

type RequirementRow = {
  id: string;
  appliesTo: string;
  key: string;
  label: string;
  description: string | null;
  mandatory: boolean;
  needsExpiry: boolean;
  sequence: number;
  active: boolean;
};

type SubmissionRow = {
  id: string;
  requirementId: string | null;
  storageKey: string | null;
  originalName: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  status: string;
  uploadedByUserId: string | null;
  uploadedAt: Date | null;
  verifiedById: string | null;
  verifiedAt: Date | null;
  rejectedReason: string | null;
  expiresAt: Date | null;
  createdAt: Date;
  subjectKind: string;
  subjectId: string;
};

@Injectable()
export class SuppliedDocumentsService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    // @Global and 60s-cached. Needed because "has this document expired" is a
    // question about the SCHOOL's calendar day: a certificate is valid THROUGH
    // the day it names, and deciding that in UTC gets it wrong by a day on
    // either side of the meridian — the class this repo has now recorded on
    // eleven surfaces.
    private readonly region: SchoolRegionService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private assertScope(scope: string): asserts scope is RequirementScope {
    if (!(REQUIREMENT_SCOPES as readonly string[]).includes(scope)) {
      throw new BadRequestException("Unknown requirement scope");
    }
  }

  /**
   * The subject exists, in THIS school, and is the KIND the caller named.
   *
   * RLS bounds every lookup, so another school's subject is indistinguishable
   * from one that does not exist and both answer 404 — a checklist that
   * distinguished them would confirm the existence of another school's pupil.
   */
  private async assertSubjectHere(tx: TenantTx, kind: SubmissionSubject, subjectId: string): Promise<void> {
    const found =
      kind === "STUDENT"
        ? await tx.user.findFirst({ where: { id: subjectId, ...EVER_ENROLLED_STUDENT }, select: { id: true } })
        : kind === "STAFF"
          ? // Any user who is NOT a pupil: the staff side covers every employed
            // role, and listing them would be wrong the day an eighteenth is
            // seeded. Through the shared scope, not hand-rolled — the gate in
            // `student-scope.spec` caught this line as a fourth spelling of the
            // one rule, which is exactly what that module exists to prevent.
            await tx.user.findFirst({ where: { id: subjectId, ...NOT_A_STUDENT }, select: { id: true } })
          : kind === "ADMISSION_APPLICATION"
            ? await tx.admissionApplication.findFirst({ where: { id: subjectId }, select: { id: true } })
            : await tx.applicant.findFirst({ where: { id: subjectId }, select: { id: true } });
    if (!found) throw new NotFoundException("That person is not on this school's register");
  }

  private assertSubject(kind: string): asserts kind is SubmissionSubject {
    if (!(SUBMISSION_SUBJECTS as readonly string[]).includes(kind)) {
      throw new BadRequestException("Unknown subject kind");
    }
  }

  /** May this person manage/decide paperwork on THIS side of the school? */
  private assertMayManage(p: Principal, scope: RequirementScope): void {
    if (!p.permissions.includes(PERMISSION_OF_SCOPE[scope])) {
      throw new ForbiddenException(
        scope === "STUDENT_ADMISSION"
          ? "Managing pupil admission documents needs student.profile.write"
          : "Managing staff onboarding documents needs hr.write",
      );
    }
  }

  // --- requirements: what this school asks for -------------------------------

  async listRequirements(p: Principal, scope: string): Promise<DocumentRequirementDto[]> {
    this.assertScope(scope);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const rows = await this.requirementsInTx(tx, scope, { includeInactive: true });
      return rows.map((r) => this.toRequirementDto(r));
    });
  }

  private async requirementsInTx(
    tx: TenantTx,
    scope: RequirementScope,
    opts: { includeInactive?: boolean } = {},
  ): Promise<RequirementRow[]> {
    return (await tx.documentRequirement.findMany({
      where: { appliesTo: scope, ...(opts.includeInactive ? {} : { active: true }) },
      orderBy: [{ sequence: "asc" }, { label: "asc" }],
    })) as RequirementRow[];
  }

  async createRequirement(
    p: Principal,
    input: { appliesTo: string; key: string; label: string; description?: string; mandatory?: boolean; needsExpiry?: boolean; sequence?: number },
  ): Promise<DocumentRequirementDto> {
    this.assertScope(input.appliesTo);
    this.assertMayManage(p, input.appliesTo);
    const key = input.key.trim().toLowerCase();
    if (!/^[a-z0-9_]{2,60}$/.test(key)) {
      throw new BadRequestException("A requirement key is 2–60 characters of a–z, 0–9 and underscore");
    }
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // The unique index is the real guard against a duplicate key; this exists
      // to answer with something a person can act on rather than a 409 from a
      // constraint name.
      const clash = await tx.documentRequirement.findFirst({
        where: { appliesTo: input.appliesTo, key },
        select: { id: true },
      });
      if (clash) throw new BadRequestException(`This school already asks for "${key}"`);
      const row = (await tx.documentRequirement.create({
        data: {
          schoolId: p.schoolId,
          appliesTo: input.appliesTo,
          key,
          label: input.label.trim(),
          description: input.description?.trim() || null,
          mandatory: input.mandatory ?? false,
          needsExpiry: input.needsExpiry ?? false,
          sequence: input.sequence ?? 0,
          createdById: p.userId,
        },
      })) as RequirementRow;
      await this.audit.record(
        {
          actorId: p.userId,
          action: "document.requirement.create",
          entity: "document_requirement",
          entityId: row.id,
          schoolId: p.schoolId,
          metadata: { appliesTo: input.appliesTo, key, mandatory: row.mandatory },
        },
        tx,
      );
      return this.toRequirementDto(row);
    });
  }

  async updateRequirement(
    p: Principal,
    id: string,
    patch: { label?: string; description?: string | null; mandatory?: boolean; needsExpiry?: boolean; sequence?: number; active?: boolean },
  ): Promise<DocumentRequirementDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const existing = (await tx.documentRequirement.findFirst({ where: { id } })) as RequirementRow | null;
      // 404, not 403 — never confirm that another school's requirement exists.
      if (!existing) throw new NotFoundException("Requirement not found");
      this.assertScope(existing.appliesTo);
      this.assertMayManage(p, existing.appliesTo);
      const row = (await tx.documentRequirement.update({
        where: { id },
        data: {
          ...(patch.label !== undefined ? { label: patch.label.trim() } : {}),
          ...(patch.description !== undefined ? { description: patch.description?.trim() || null } : {}),
          ...(patch.mandatory !== undefined ? { mandatory: patch.mandatory } : {}),
          ...(patch.needsExpiry !== undefined ? { needsExpiry: patch.needsExpiry } : {}),
          ...(patch.sequence !== undefined ? { sequence: patch.sequence } : {}),
          ...(patch.active !== undefined ? { active: patch.active } : {}),
        },
      })) as RequirementRow;
      await this.audit.record(
        {
          actorId: p.userId,
          action: "document.requirement.update",
          entity: "document_requirement",
          entityId: id,
          schoolId: p.schoolId,
          metadata: { key: existing.key, ...patch },
        },
        tx,
      );
      return this.toRequirementDto(row);
    });
  }

  /**
   * Adopt the platform's starting list.
   *
   * IDEMPOTENT on the key: a school that already asks for a birth certificate
   * keeps its own wording, its own mandatory flag and its own position. Running
   * this twice must never duplicate a requirement or quietly undo an edit — the
   * button exists to fill an empty list, not to reset a curated one.
   */
  async seedDefaults(p: Principal, scope: string): Promise<{ created: number; existing: number }> {
    this.assertScope(scope);
    this.assertMayManage(p, scope);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const have = new Set(
        ((await tx.documentRequirement.findMany({
          where: { appliesTo: scope },
          select: { key: true },
        })) as Array<{ key: string }>).map((r) => r.key),
      );
      const seeds = defaultRequirements(scope).filter((s) => !have.has(s.key));
      let sequence = have.size;
      for (const seed of seeds) {
        await tx.documentRequirement.create({
          data: {
            schoolId: p.schoolId,
            appliesTo: scope,
            key: seed.key,
            label: seed.label,
            description: seed.description,
            mandatory: seed.mandatory,
            needsExpiry: seed.needsExpiry,
            sequence: sequence++,
            createdById: p.userId,
          },
        });
      }
      if (seeds.length > 0) {
        await this.audit.record(
          {
            actorId: p.userId,
            action: "document.requirement.seed_defaults",
            entity: "document_requirement",
            entityId: p.schoolId,
            schoolId: p.schoolId,
            metadata: { appliesTo: scope, created: seeds.map((s) => s.key) },
          },
          tx,
        );
      }
      return { created: seeds.length, existing: have.size };
    });
  }

  // --- submissions: what came back -------------------------------------------

  /** Everything one screen needs: the list, what arrived, and what is missing. */
  async checklist(p: Principal, subjectKind: string, subjectId: string): Promise<SubmissionChecklistDto> {
    this.assertSubject(subjectKind);
    const scope = SCOPE_OF_SUBJECT[subjectKind];
    this.assertMayManage(p, scope);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      // THE SUBJECT IS SOMEBODY THIS SCHOOL HAS.
      //
      // The id arrives in the query string and nothing looked at it, so the
      // checklist answered 200 about ANY id: measured live, another school's
      // pupil, this school's own teacher and a uuid that is nobody each came
      // back "missing all 5 documents, 0% complete". It discloses nothing —
      // the submissions read is RLS-scoped and finds none — but a confident
      // wrong answer is its own defect: it sends a registrar chasing a family
      // that is not theirs and does not exist.
      //
      // The write sibling of this (`DocumentsService.createDocument`) had the
      // same gap and stored a row from it.
      await this.assertSubjectHere(tx, subjectKind, subjectId);
      const requirements = await this.requirementsInTx(tx, scope);
      const submissions = (await tx.documentSubmission.findMany({
        where: { subjectKind, subjectId },
        orderBy: { createdAt: "asc" },
      })) as SubmissionRow[];
      const names = await this.namesFor(tx, submissions.map((s) => s.verifiedById));
      const labelOf = new Map(requirements.map((r) => [r.id, r.label] as const));
      const today = await this.region.todayInTx(tx, p.schoolId);
      return {
        subjectKind,
        subjectId,
        requirements: requirements.map((r) => this.toRequirementDto(r)),
        submissions: submissions.map((s) => this.toSubmissionDto(s, labelOf, names)),
        outstanding: outstandingRequirements(
          requirements,
          // `expiresAt` rides along: a VERIFIED document whose expiry has passed
          // is not a document the school holds.
          submissions.map((s) => ({ requirementId: s.requirementId, status: s.status as SubmissionStatus, expiresAt: s.expiresAt })),
          today,
        ).map((r) => this.toRequirementDto(r)),
        progress: submissionProgress(
          requirements,
          submissions.map((s) => ({ requirementId: s.requirementId, status: s.status as SubmissionStatus, expiresAt: s.expiresAt })),
          today,
        ),
      };
    });
  }

  /**
   * Hand out a presigned PUT and the row it will be confirmed against.
   *
   * The row is written FIRST, PENDING. The bytes travel browser→bucket where the
   * API cannot see them, so without a row beforehand there is nothing to confirm
   * against and an upload that half-completes leaves an object nothing knows
   * about. The same reasoning as the Vault's own upload, and as the mobile-money
   * intent: write what you expect before you ask for it.
   */
  async startUpload(
    p: Principal,
    input: { subjectKind: string; subjectId: string; requirementId?: string | null; filename: string; contentType: string; sizeBytes: number },
  ): Promise<UploadTicketDto> {
    this.assertSubject(input.subjectKind);
    this.assertMayManage(p, SCOPE_OF_SUBJECT[input.subjectKind]);
    if (!isAcceptedUploadType(input.contentType)) {
      throw new BadRequestException("Upload a PDF, JPEG or PNG");
    }
    assertWithinDocumentLimit(input.sizeBytes);
    const contentType = baseContentType(input.contentType);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      if (input.requirementId) await this.requireRequirement(tx, input.requirementId, input.subjectKind as SubmissionSubject);
      const id = randomUUID();
      const storageKey = `schools/${p.schoolId}/submissions/${id}`;
      await tx.documentSubmission.create({
        data: {
          id,
          schoolId: p.schoolId,
          subjectKind: input.subjectKind,
          subjectId: input.subjectId,
          requirementId: input.requirementId ?? null,
          storageKey,
          contentType,
          originalName: input.filename.slice(0, 200),
          status: "PENDING",
          uploadedByUserId: p.userId,
        },
      });
      const presigned = await this.storage.presignUpload({ key: storageKey, contentType, sizeBytes: input.sizeBytes });
      return {
        submissionId: id,
        uploadUrl: presigned.url,
        expiresInSeconds: presigned.expiresInSeconds,
        maxBytes: MAX_UPLOAD_BYTES,
      };
    });
  }

  /**
   * The upload says it finished. Check.
   *
   * Three things are settled here, and none of them can be settled earlier:
   * that an object exists at all, that it is within the size cap, and that its
   * BYTES are the type it claimed. A content type is a claim by the uploader —
   * here, a member of the public — and the presigned PUT went straight to the
   * bucket, so this is the first and only moment the API can look.
   */
  async confirmUpload(p: Principal, id: string): Promise<DocumentSubmissionDto> {
    const row = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) =>
      (await tx.documentSubmission.findFirst({ where: { id } })) as SubmissionRow | null,
    );
    if (!row) throw new NotFoundException("Submission not found");
    this.assertSubject(row.subjectKind);
    this.assertMayManage(p, SCOPE_OF_SUBJECT[row.subjectKind]);
    if (row.status !== "PENDING") throw new BadRequestException("This upload has already been confirmed");
    if (!row.storageKey) throw new BadRequestException("This submission has no file to confirm");

    // Bounded read (F12): never more than the ceiling plus one byte.
    const bytes = await this.storage.download(row.storageKey, MAX_UPLOAD_BYTES);
    // Absent bytes are the ordinary failure — a browser closed mid-upload — and
    // must leave the row PENDING so the same ticket can be used again.
    if (!bytes) throw new BadRequestException("No file has arrived yet for this upload");
    if (bytes.length > MAX_UPLOAD_BYTES) {
      await this.discard(p, row, "larger than the limit");
      throw new BadRequestException("That file is larger than the 10MB limit");
    }
    const actual = sniffUploadType(bytes);
    if (!actual) {
      await this.discard(p, row, "not a PDF, JPEG or PNG");
      throw new BadRequestException("That file is not a PDF, JPEG or PNG");
    }

    // The inspected bytes, moved out of reach of the upload link (F73).
    const sealedKey = await sealUpload(this.storage, row.storageKey, bytes, actual);

    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const updated = (await tx.documentSubmission.update({
        where: { id },
        data: {
          status: "UPLOADED",
          storageKey: sealedKey,
          // The SNIFFED type, not the claimed one. What is stored is what the
          // bytes are.
          contentType: actual,
          sizeBytes: bytes.length,
          uploadedAt: new Date(),
        },
      })) as SubmissionRow;
      await this.audit.record(
        {
          actorId: p.userId,
          action: "document.submission.upload",
          entity: "document_submission",
          entityId: id,
          schoolId: p.schoolId,
          metadata: { subjectKind: row.subjectKind, contentType: actual, sizeBytes: bytes.length },
        },
        tx,
      );
      return this.toSubmissionDto(updated, new Map(), new Map());
    });
  }

  /** A rejected upload's bytes go; the row stays REJECTED with the reason. The
   *  app role cannot delete the row (rls/110) and should not — the trail of what
   *  was sent and why it was refused is the point. */
  private async discard(p: Principal, row: SubmissionRow, why: string): Promise<void> {
    if (row.storageKey) await this.storage.delete(row.storageKey).catch(() => undefined);
    await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await tx.documentSubmission.update({
        where: { id: row.id },
        data: { status: "REJECTED", rejectedReason: `Refused on upload: ${why}.`, storageKey: null },
      });
      await this.audit.record(
        {
          actorId: p.userId,
          action: "document.submission.refuse",
          entity: "document_submission",
          entityId: row.id,
          schoolId: p.schoolId,
          metadata: { why },
        },
        tx,
      );
    });
  }

  async decide(
    p: Principal,
    id: string,
    decision: { status: Extract<SubmissionStatus, "VERIFIED" | "REJECTED">; reason?: string; expiresAt?: string },
  ): Promise<DocumentSubmissionDto> {
    if (decision.status === "REJECTED" && !decision.reason?.trim()) {
      // A refusal without a reason is one the family cannot act on, and they
      // will simply send the same file again.
      throw new BadRequestException("Say why it was rejected — the family sees this");
    }
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = (await tx.documentSubmission.findFirst({ where: { id } })) as SubmissionRow | null;
      if (!row) throw new NotFoundException("Submission not found");
      this.assertSubject(row.subjectKind);
      this.assertMayManage(p, SCOPE_OF_SUBJECT[row.subjectKind]);
      if (row.status === "PENDING") throw new BadRequestException("Nothing has arrived to judge yet");
      const updated = (await tx.documentSubmission.update({
        where: { id },
        data: {
          status: decision.status,
          verifiedById: p.userId,
          verifiedAt: new Date(),
          rejectedReason: decision.status === "REJECTED" ? decision.reason!.trim() : null,
          ...(decision.expiresAt ? { expiresAt: new Date(decision.expiresAt) } : {}),
        },
      })) as SubmissionRow;
      await this.audit.record(
        {
          actorId: p.userId,
          action: `document.submission.${decision.status.toLowerCase()}`,
          entity: "document_submission",
          entityId: id,
          schoolId: p.schoolId,
          metadata: { subjectKind: row.subjectKind, requirementId: row.requirementId },
        },
        tx,
      );
      return this.toSubmissionDto(updated, new Map(), new Map());
    });
  }

  /**
   * Close a requirement that will never be met.
   *
   * A waiver is a RECORDED DECISION, not a deletion and not a file: a birth
   * certificate lost in a flood, with a sworn declaration accepted instead. It
   * carries who decided and why, and it is the only reason a registrar's
   * outstanding list can ever reach zero — a list that never does stops being
   * read at all.
   */
  async waive(
    p: Principal,
    input: { subjectKind: string; subjectId: string; requirementId: string; reason: string },
  ): Promise<DocumentSubmissionDto> {
    this.assertSubject(input.subjectKind);
    this.assertMayManage(p, SCOPE_OF_SUBJECT[input.subjectKind]);
    if (!input.reason?.trim()) throw new BadRequestException("Say why this requirement is being waived");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.requireRequirement(tx, input.requirementId, input.subjectKind as SubmissionSubject);
      const row = (await tx.documentSubmission.create({
        data: {
          schoolId: p.schoolId,
          subjectKind: input.subjectKind,
          subjectId: input.subjectId,
          requirementId: input.requirementId,
          status: "WAIVED",
          // No storageKey, for ever: there is no file and there never will be.
          rejectedReason: input.reason.trim(),
          verifiedById: p.userId,
          verifiedAt: new Date(),
        },
      })) as SubmissionRow;
      await this.audit.record(
        {
          actorId: p.userId,
          action: "document.submission.waive",
          entity: "document_submission",
          entityId: row.id,
          schoolId: p.schoolId,
          metadata: { subjectKind: input.subjectKind, requirementId: input.requirementId, reason: input.reason.trim() },
        },
        tx,
      );
      return this.toSubmissionDto(row, new Map(), new Map());
    });
  }

  /**
   * The bytes, for staff.
   *
   * Audited every time: this is a minor's identity document or a candidate's
   * personal papers (Golden Rule #5). The caller hands the result to the same
   * hardened response the Vault uses — octet-stream unless the type is inert,
   * always `attachment` — so a file cannot execute whatever it claims to be.
   */
  async file(p: Principal, id: string): Promise<{ buffer: Buffer; filename: string; contentType: string }> {
    const row = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) =>
      (await tx.documentSubmission.findFirst({ where: { id } })) as SubmissionRow | null,
    );
    if (!row) throw new NotFoundException("Submission not found");
    this.assertSubject(row.subjectKind);
    this.assertMayManage(p, SCOPE_OF_SUBJECT[row.subjectKind]);
    if (!row.storageKey) throw new NotFoundException("This submission has no file");
    const buffer = await this.storage.download(row.storageKey, MAX_UPLOAD_BYTES);
    if (!buffer || buffer.length > MAX_UPLOAD_BYTES) throw new NotFoundException("File not found in storage");
    await this.db.runAsTenant(this.ctx(p), (tx) =>
      this.audit.record(
        {
          actorId: p.userId,
          action: "document.submission.download",
          entity: "document_submission",
          entityId: id,
          schoolId: p.schoolId,
          metadata: { subjectKind: row.subjectKind },
        },
        tx,
      ),
    );
    return {
      buffer,
      filename: row.originalName ?? "document",
      contentType: row.contentType ?? "application/octet-stream",
    };
  }

  /**
   * A candidate becomes a member of staff: their paperwork follows them.
   *
   * Runs inside the HIRE's own transaction, so the account, the employment
   * record and the documents either all happen or none do. Two jobs:
   *
   *   1. THE CV. It was uploaded to `Applicant.cvKey` at application time and
   *      then went nowhere — `convert()` created the user and the employee and
   *      never looked at it, so the file a candidate sent was orphaned the
   *      moment they were hired. It becomes a submission (so the checklist can
   *      see it) and a staff_document (so HR's own list can).
   *   2. ANYTHING ELSE THEY SENT. Submissions filed against the APPLICANT move
   *      to the STAFF member they now are, keeping their verification history.
   *
   * The bytes are not copied. The storage key is reused, so a promotion is a
   * change of who a file belongs to, not a second copy of a passport.
   */
  async promoteApplicantInTx(
    tx: TenantTx,
    args: { schoolId: string; actorId: string; applicantId: string; userId: string; cvKey?: string | null; cvName?: string | null },
  ): Promise<{ promoted: number; cvCarried: boolean }> {
    const requirements = await this.requirementsInTx(tx, "STAFF_ONBOARDING");
    const cvRequirement = requirements.find((r) => r.key === "cv") ?? null;

    let cvCarried = false;
    if (args.cvKey) {
      // The candidate had no account when they sent it, which is exactly what
      // the nullable uploader column is for.
      const submission = (await tx.documentSubmission.create({
        data: {
          schoolId: args.schoolId,
          subjectKind: "STAFF",
          subjectId: args.userId,
          requirementId: cvRequirement?.id ?? null,
          storageKey: args.cvKey,
          contentType: "application/pdf",
          originalName: args.cvName ?? "cv.pdf",
          status: "UPLOADED",
          uploadedByUserId: null,
          uploadedAt: new Date(),
        },
      })) as SubmissionRow;
      await tx.staffDocument.create({
        data: {
          schoolId: args.schoolId,
          userId: args.userId,
          kind: "OTHER",
          name: args.cvName ?? "Curriculum vitae",
          createdById: args.actorId,
        },
      });
      cvCarried = true;
      await this.audit.record(
        {
          actorId: args.actorId,
          action: "document.submission.promote",
          entity: "document_submission",
          entityId: submission.id,
          schoolId: args.schoolId,
          metadata: { from: "APPLICANT_CV", applicantId: args.applicantId, userId: args.userId },
        },
        tx,
      );
    }

    // Anything filed against the applicant now belongs to the member of staff.
    const moved = await tx.documentSubmission.updateMany({
      where: { subjectKind: "APPLICANT", subjectId: args.applicantId },
      data: { subjectKind: "STAFF", subjectId: args.userId },
    });
    if (moved.count > 0) {
      await this.audit.record(
        {
          actorId: args.actorId,
          action: "document.submission.promote",
          entity: "document_submission",
          entityId: args.userId,
          schoolId: args.schoolId,
          metadata: { from: "APPLICANT", applicantId: args.applicantId, count: moved.count },
        },
        tx,
      );
    }
    return { promoted: moved.count, cvCarried };
  }

  /**
   * An accepted applicant becomes a pupil: their family's documents follow.
   *
   * Explicit rather than automatic, because nothing in this codebase turns an
   * accepted application into an enrolled pupil — a member of staff creates the
   * record, and this is the moment they say which pupil it was. It also creates
   * the only link there has ever been between an application and the child it
   * was for.
   */
  async promoteApplication(p: Principal, applicationId: string, studentId: string): Promise<{ promoted: number }> {
    this.assertMayManage(p, "STUDENT_ADMISSION");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const app = (await tx.admissionApplication.findFirst({
        where: { id: applicationId },
        select: { id: true, childName: true },
      })) as { id: string; childName: string } | null;
      if (!app) throw new NotFoundException("Application not found");
      const student = await tx.user.findFirst({ where: { id: studentId }, select: { id: true } });
      // Both 404 rather than 403: neither may be used to probe for the other.
      if (!student) throw new NotFoundException("Pupil not found");
      return this.promoteApplicationInTx(tx, { schoolId: p.schoolId, actorId: p.userId, applicationId, studentId });
    });
  }

  /**
   * The same promotion, inside a transaction the CALLER owns.
   *
   * Enrolling an accepted applicant is ONE decision — the account, the profile,
   * the class place, the guardian link and the documents either all happen or
   * none do. Opening a second transaction here would let the paperwork commit
   * against a pupil whose creation then failed.
   */
  async promoteApplicationInTx(
    tx: TenantTx,
    args: { schoolId: string; actorId: string; applicationId: string; studentId: string },
  ): Promise<{ promoted: number }> {
    const { schoolId, actorId, applicationId, studentId } = args;
    {
      const submissions = (await tx.documentSubmission.findMany({
        where: { subjectKind: "ADMISSION_APPLICATION", subjectId: applicationId },
      })) as SubmissionRow[];
      // Only what actually arrived. A PENDING upload never completed and a
      // REJECTED one was refused; carrying either onto a pupil's permanent
      // record would say something untrue about it.
      const worth = submissions.filter((s) => s.status === "UPLOADED" || s.status === "VERIFIED");
      for (const s of worth) {
        if (!s.storageKey) continue;
        await tx.document.create({
          data: {
            schoolId,
            studentId,
            // ADMISSION, not OTHER (finding F26): the source rule travels with
            // the file. A birth certificate was readable only by
            // student.profile.write holders before promotion and by every
            // teacher of the pupil after it.
            type: "ADMISSION",
            title: s.originalName ?? "Supplied document",
            // The SAME object. A promotion changes who a file belongs to; it
            // does not make a second copy of a birth certificate.
            storageKey: s.storageKey,
            contentType: s.contentType ?? "application/octet-stream",
            sizeBytes: s.sizeBytes,
            status: "UPLOADED",
            uploadedById: actorId,
          },
        });
      }
      await tx.documentSubmission.updateMany({
        where: { subjectKind: "ADMISSION_APPLICATION", subjectId: applicationId },
        data: { subjectKind: "STUDENT", subjectId: studentId },
      });
      await this.audit.record(
        {
          actorId,
          action: "document.submission.promote",
          entity: "document_submission",
          entityId: studentId,
          schoolId,
          metadata: { from: "ADMISSION_APPLICATION", applicationId, count: worth.length },
        },
        tx,
      );
      return { promoted: worth.length };
    }
  }

  // --- the family's own view, reached by a signed link and nothing else ------
  //
  // These take a SUBJECT resolved from the token rather than a Principal: the
  // caller is a parent with no account. Everything they may touch is fixed by
  // the signature, so nothing here reads an id out of the request.

  /** What is still wanted, and what the school made of what has arrived. No
   *  storage keys, no way to read a file back — see document-upload-token.ts. */
  async publicChecklist(subject: { applicationId: string; schoolId: string }): Promise<{
    childName: string;
    requirements: DocumentRequirementDto[];
    submitted: Array<{ requirementId: string | null; label: string | null; status: string; rejectedReason: string | null; at: Date }>;
    outstanding: DocumentRequirementDto[];
    complete: boolean;
  }> {
    return this.db.runAsTenantReadOnly({ schoolId: subject.schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
      const application = await this.requireOpenApplication(tx, subject.applicationId);
      const requirements = await this.requirementsInTx(tx, "STUDENT_ADMISSION");
      const submissions = (await tx.documentSubmission.findMany({
        where: { subjectKind: "ADMISSION_APPLICATION", subjectId: subject.applicationId },
        orderBy: { createdAt: "asc" },
      })) as SubmissionRow[];
      const labelOf = new Map(requirements.map((r) => [r.id, r.label] as const));
      const pairs = submissions.map((s) => ({
        requirementId: s.requirementId,
        status: s.status as SubmissionStatus,
        expiresAt: s.expiresAt,
      }));
      const today = await this.region.todayInTx(tx, subject.schoolId);
      return {
        childName: application.childName,
        requirements: requirements.map((r) => this.toRequirementDto(r)),
        // Status and the school's reason ONLY. Enough for a family to know
        // whether to send something again, and nothing they could not already
        // have known.
        submitted: submissions
          .filter((s) => s.status !== "PENDING")
          .map((s) => ({
            requirementId: s.requirementId,
            label: s.requirementId ? labelOf.get(s.requirementId) ?? null : null,
            status: s.status,
            rejectedReason: s.rejectedReason,
            at: s.uploadedAt ?? s.createdAt,
          })),
        outstanding: outstandingRequirements(requirements, pairs, today).map((r) => this.toRequirementDto(r)),
        complete: submissionProgress(requirements, pairs, today).complete,
      };
    });
  }

  async publicStartUpload(
    subject: { applicationId: string; schoolId: string },
    input: { requirementId?: string | null; filename: string; contentType: string; sizeBytes: number },
  ): Promise<UploadTicketDto> {
    if (!isAcceptedUploadType(input.contentType)) {
      throw new BadRequestException("Upload a PDF, JPEG or PNG");
    }
    assertWithinDocumentLimit(input.sizeBytes);
    const contentType = baseContentType(input.contentType);
    return this.db.runAsTenant({ schoolId: subject.schoolId, userId: SYSTEM_ACTOR_ID }, async (tx) => {
      await this.requireOpenApplication(tx, subject.applicationId);
      // A capability anybody holding the link may use repeatedly. Rate limiting
      // slows that; this bounds it.
      const already = await tx.documentSubmission.count({
        where: { subjectKind: "ADMISSION_APPLICATION", subjectId: subject.applicationId },
      });
      if (already >= MAX_SUBMISSIONS_PER_SUBJECT) {
        throw new BadRequestException("This application already has as many documents as it can hold");
      }
      if (input.requirementId) await this.requireRequirement(tx, input.requirementId, "ADMISSION_APPLICATION");
      const id = randomUUID();
      const storageKey = `schools/${subject.schoolId}/submissions/${id}`;
      await tx.documentSubmission.create({
        data: {
          id,
          schoolId: subject.schoolId,
          subjectKind: "ADMISSION_APPLICATION",
          subjectId: subject.applicationId,
          requirementId: input.requirementId ?? null,
          storageKey,
          contentType,
          originalName: input.filename.slice(0, 200),
          status: "PENDING",
          // NULL: a parent has no account. That is what this column is for.
          uploadedByUserId: null,
        },
      });
      const presigned = await this.storage.presignUpload({ key: storageKey, contentType, sizeBytes: input.sizeBytes });
      return { submissionId: id, uploadUrl: presigned.url, expiresInSeconds: presigned.expiresInSeconds, maxBytes: MAX_UPLOAD_BYTES };
    });
  }

  /** The same three answers the staff path gives, with the row constrained to
   *  the token's own application so a valid link cannot confirm somebody
   *  else's upload. */
  async publicConfirm(subject: { applicationId: string; schoolId: string }, submissionId: string): Promise<{ status: string }> {
    const ctx = { schoolId: subject.schoolId, userId: SYSTEM_ACTOR_ID };
    const row = await this.db.runAsTenantReadOnly(ctx, async (tx) =>
      (await tx.documentSubmission.findFirst({
        where: { id: submissionId, subjectKind: "ADMISSION_APPLICATION", subjectId: subject.applicationId },
      })) as SubmissionRow | null,
    );
    if (!row) throw new NotFoundException("Not found");
    if (row.status !== "PENDING") throw new BadRequestException("This upload has already been received");
    if (!row.storageKey) throw new BadRequestException("There is nothing to confirm");

    // AT MOST the ceiling plus one byte is read (F12). This route is reachable
    // by anyone holding a family's link, and the bucket bound nothing about the
    // size — reading the whole object first let a token holder crash a shared
    // API task for every school.
    const bytes = await this.storage.download(row.storageKey, MAX_UPLOAD_BYTES);
    if (!bytes) throw new BadRequestException("We have not received the file yet — please try again");
    const tooBig = bytes.length > MAX_UPLOAD_BYTES;
    const actual = tooBig ? null : sniffUploadType(bytes);
    if (tooBig || !actual) {
      await this.storage.delete(row.storageKey).catch(() => undefined);
      await this.db.runAsTenant(ctx, (tx) =>
        tx.documentSubmission.update({
          where: { id: submissionId },
          data: {
            status: "REJECTED",
            rejectedReason: tooBig ? "Refused on upload: larger than the limit." : "Refused on upload: not a PDF, JPEG or PNG.",
            storageKey: null,
          },
        }),
      );
      throw new BadRequestException(tooBig ? "That file is larger than the 10MB limit" : "That file is not a PDF, JPEG or PNG");
    }
    // The inspected bytes, moved out of reach of the family's upload link, which
    // stays valid for fifteen minutes after this (F73).
    const sealedKey = await sealUpload(this.storage, row.storageKey, bytes, actual);
    await this.db.runAsTenant(ctx, async (tx) => {
      await tx.documentSubmission.update({
        where: { id: submissionId },
        data: { status: "UPLOADED", storageKey: sealedKey, contentType: actual, sizeBytes: bytes.length, uploadedAt: new Date() },
      });
      // Audited to the SYSTEM actor: there is no user to attribute it to, and a
      // file arriving on a child's application is worth a record either way.
      await this.audit.record(
        {
          actorId: SYSTEM_ACTOR_ID,
          action: "document.submission.upload.public",
          entity: "document_submission",
          entityId: submissionId,
          schoolId: subject.schoolId,
          metadata: { applicationId: subject.applicationId, contentType: actual, sizeBytes: bytes.length },
        },
        tx,
      );
    });
    return { status: "UPLOADED" };
  }

  /**
   * The application must exist in THIS school and still be open to documents.
   *
   * A rejected application is closed: there is nothing for a family to send and
   * no reason to keep accepting storage against it. 404 for both cases — a token
   * holder must not be able to tell "wrong application" from "we said no".
   */
  private async requireOpenApplication(tx: TenantTx, applicationId: string): Promise<{ childName: string }> {
    const app = (await tx.admissionApplication.findFirst({
      where: { id: applicationId },
      select: { childName: true, status: true },
    })) as { childName: string; status: string } | null;
    if (!app || app.status === "REJECTED") throw new NotFoundException("Not found");
    return { childName: app.childName };
  }

  // --- helpers ---------------------------------------------------------------

  /** The requirement must exist, be this school's, and belong to the same side
   *  of the school as the subject — otherwise a pupil's file could be filed
   *  against "teaching licence". */
  private async requireRequirement(tx: TenantTx, id: string, subjectKind: SubmissionSubject): Promise<RequirementRow> {
    const req = (await tx.documentRequirement.findFirst({ where: { id } })) as RequirementRow | null;
    if (!req) throw new NotFoundException("Requirement not found");
    if (req.appliesTo !== SCOPE_OF_SUBJECT[subjectKind]) {
      throw new BadRequestException("That requirement belongs to a different kind of onboarding");
    }
    return req;
  }

  private async namesFor(tx: TenantTx, ids: Array<string | null>): Promise<Map<string, string>> {
    const wanted = [...new Set(ids.filter((i): i is string => !!i))];
    if (wanted.length === 0) return new Map();
    const users = (await tx.user.findMany({
      where: { id: { in: wanted } },
      select: { id: true, name: true },
    })) as Array<{ id: string; name: string }>;
    return new Map(users.map((u) => [u.id, u.name] as const));
  }

  private toRequirementDto(r: RequirementRow): DocumentRequirementDto {
    return {
      id: r.id,
      appliesTo: r.appliesTo,
      key: r.key,
      label: r.label,
      description: r.description,
      mandatory: r.mandatory,
      needsExpiry: r.needsExpiry,
      sequence: r.sequence,
      active: r.active,
    };
  }

  private toSubmissionDto(
    s: SubmissionRow,
    labels: Map<string, string>,
    names: Map<string, string>,
  ): DocumentSubmissionDto {
    return {
      id: s.id,
      requirementId: s.requirementId,
      requirementLabel: s.requirementId ? labels.get(s.requirementId) ?? null : null,
      originalName: s.originalName,
      contentType: s.contentType,
      sizeBytes: s.sizeBytes,
      status: s.status,
      uploadedByUserId: s.uploadedByUserId,
      uploadedAt: s.uploadedAt,
      verifiedById: s.verifiedById,
      verifiedByName: s.verifiedById ? names.get(s.verifiedById) ?? null : null,
      verifiedAt: s.verifiedAt,
      rejectedReason: s.rejectedReason,
      expiresAt: s.expiresAt,
      createdAt: s.createdAt,
    };
  }
}
