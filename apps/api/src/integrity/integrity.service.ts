// =============================================================================
// IntegrityService — ingestion, persistence, detection orchestration
// =============================================================================
// Security spine of the module. Every method here:
//  - runs inside a tenant transaction (RLS enforced, GR#2/#3),
//  - audit-logs the read or write (GR#5),
//  - returns 404 (never 403) for anything the caller can't see (no cross-tenant
//    or cross-owner existence leak — coding conventions),
//  - and NEVER takes punitive action. The only outputs are signals + telemetry
//    for human review (GR#8). There is deliberately no method that mutates a
//    grade, score, or student record.
// =============================================================================

import { sealUpload } from "../documents/verify-upload";
import { Inject, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { teachesClass } from "../common/teaches";
import { Prisma } from "@sms/db";
import { createHash } from "node:crypto";
import { InjectQueue } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import type {
  ClientSignalBatch,
  TypingCadenceSample,
} from "@sms/types";
import {
  MAX_SUBMISSION_FILE_BYTES,
  IntegritySignalSeverity,
  IntegritySignalSource,
  IntegritySignalType,
} from "@sms/types";
import {
  ANALYZE_SUBMISSION_JOB,
  CONSENT_SERVICE,
  INTEGRITY_QUEUE,
  type AnalyzeSubmissionJob,
  type IntegrityTrigger,
} from "./integrity.constants";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type ConsentService,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "./integrity.foundation";
import { buildDetectors } from "./detectors";
import type {
  EmbeddingProvider,
  NewSignal,
  PasteEvidence,
  SubmissionContext,
} from "./detectors";
import { EMBEDDING_PROVIDER } from "./integrity.constants";
import { STORAGE_PROVIDER, type StorageProvider } from "../documents/storage.provider";
import { BadRequestException, ConflictException } from "@nestjs/common";
import type { Principal } from "./integrity.foundation";
import { TIME_UP_MESSAGE, activeAccommodations, closeOverdueSubmissions, examDeadline, extraTimeFor, isTimeUp, isTimedExam } from "./exam-timing";

@Injectable()
export class IntegrityService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    @Inject(CONSENT_SERVICE) private readonly consent: ConsentService,
    @InjectQueue(INTEGRITY_QUEUE) private readonly queue: Queue<AnalyzeSubmissionJob>,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    // Optional: prose similarity is skipped if no provider is bound.
    @Optional() @Inject(EMBEDDING_PROVIDER) private readonly embeddings?: EmbeddingProvider,
  ) {}

  // ---------------------------------------------------------------------------
  // Helper: load a submission the caller is allowed to act on, or 404.
  // ---------------------------------------------------------------------------
  private async loadOwnSubmission(tx: TenantTx, ctx: TenantContext, submissionId: string) {
    // RLS already restricts to ctx.schoolId; we additionally require ownership.
    const submission = await tx.submission.findFirst({
      where: { id: submissionId },
    });
    // SECURITY: 404 (not 403) whether it's cross-tenant (invisible via RLS) or
    // simply not the caller's submission — never leak that the row exists.
    if (!submission || submission.studentId !== ctx.userId) {
      throw new NotFoundException("Submission not found");
    }
    return submission;
  }

  /**
   * THE PUPIL'S WRITE DOORS ALL ASK THIS FIRST. May this paper still be written
   * to? A handed-in paper is final — autosave and submit both used to write
   * `content` whatever the status, so an answer could be changed after it was
   * submitted, and after it was marked. A timed paper cannot be written before
   * Start (that is writing the answer ahead of the clock) nor after its time.
   *
   * Returns "TIME_UP" having CLOSED the paper from what was saved; the caller
   * must let its transaction COMMIT and refuse afterwards, because a throw here
   * would roll the close back with it.
   */
  private async writable(
    tx: TenantTx,
    ctx: TenantContext,
    submission: { id: string; assessmentId: string; studentId: string; status: string; startedAt: Date | null },
  ): Promise<"OPEN" | "TIME_UP"> {
    if (submission.status === "SUBMITTED") throw new ConflictException("This answer has already been handed in");
    const a = await tx.assessment.findFirst({
      where: { id: submission.assessmentId },
      select: { timed: true, durationMinutes: true, opensAt: true, closesAt: true },
    });
    if (!a || !isTimedExam(a)) return "OPEN";
    if (!submission.startedAt) throw new BadRequestException("Start the exam before writing your answer");
    if (!isTimeUp(submission.startedAt, a, new Date(), await this.extraTime(tx, submission))) return "OPEN";
    await closeOverdueSubmissions(tx, this.audit, ctx.schoolId, { id: submission.id });
    return "TIME_UP";
  }

  /** This pupil's extra time on this paper (percent; 0 = none). */
  private async extraTime(tx: TenantTx, submission: { studentId: string; assessmentId: string }): Promise<number> {
    const rows = await activeAccommodations(tx, [submission.studentId], [submission.assessmentId]);
    return extraTimeFor(rows, submission.studentId, submission.assessmentId);
  }

  // ---------------------------------------------------------------------------
  // 0. Load the take-context for a student: their (auto-created) submission plus
  //    the resolved integrity config (toggles + consent + active exemption). The
  //    web layer renders this verbatim; it never decides consent/exempt itself.
  // ---------------------------------------------------------------------------
  async getTakeContext(ctx: TenantContext, assessmentId: string) {
    return this.db.runAsTenant(ctx, async (tx) => {
      const assessment = await tx.assessment.findFirst({ where: { id: assessmentId } });
      if (!assessment) throw new NotFoundException("Assessment not found");

      let submission = await tx.submission.findFirst({
        where: { assessmentId, studentId: ctx.userId },
      });
      if (!submission) {
        submission = await tx.submission.create({
          data: {
            schoolId: ctx.schoolId,
            assessmentId,
            studentId: ctx.userId,
            status: "IN_PROGRESS",
          },
        });
        await this.audit.record(
          {
            actorId: ctx.userId,
            action: "integrity.submission.start",
            entity: "submission",
            entityId: submission.id,
            schoolId: ctx.schoolId,
          },
          tx,
        );
      }

      // TIME UP? Then this read hands the saved work in, and the page the pupil
      // is about to see says so rather than offering a box that would be refused.
      if ((await closeOverdueSubmissions(tx, this.audit, ctx.schoolId, { id: submission.id })).length > 0) {
        submission = (await tx.submission.findFirst({ where: { id: submission.id } }))!;
      }

      // The pupil's ACTIVE accommodations — for this paper, or for every paper.
      // One record now carries two separate things: whether monitoring is off
      // for them, and how much extra time they have. Needing longer does not
      // switch monitoring off.
      const accommodations = await activeAccommodations(tx, [ctx.userId], [assessmentId]);
      const exempt = accommodations.some((r) => r.monitoringExempt);
      const extra = extraTimeFor(accommodations, ctx.userId, assessmentId);
      const consentGranted = await this.consent.hasIntegrityConsent(
        { studentId: ctx.userId, schoolId: ctx.schoolId },
        tx,
      );

      return {
        assessmentId,
        submissionId: submission.id,
        assessmentTitle: assessment.title,
        timeRemainingLabel: "—", // wired to scheduling later; out of scope here
        initialContent: submission.content ?? "",
        integrityEnabled: assessment.integrityEnabled,
        consentGranted,
        exempt,
        // File-upload answer (when the teacher enabled it on this assessment).
        fileUploadEnabled: assessment.fileUploadEnabled,
        fileName: submission.fileName,
        fileUploaded: submission.fileUploaded,
        submitted: submission.status === "SUBMITTED",
        /** The server handed the saved work in when the time ran out. */
        closedAtDeadline: submission.closedAtDeadline,
        // THE SERVER'S CLOCK, so the countdown is not the device's. A device
        // running fast would otherwise show time up, and act on it, early.
        serverNow: new Date(),
        // Timed-exam fields (null/false for a normal assignment). The client shows
        // a countdown to `deadline` once started; the server re-enforces it.
        timed: isTimedExam(assessment),
        // What THIS pupil has: the paper's length plus any extra time, so the
        // Start screen does not promise them the rest of the class's figure.
        durationMinutes: assessment.durationMinutes ? Math.round(assessment.durationMinutes * (1 + extra / 100)) : null,
        opensAt: assessment.opensAt,
        closesAt: assessment.closesAt,
        startedAt: submission.startedAt,
        deadline: isTimedExam(assessment) && submission.startedAt ? examDeadline(submission.startedAt, assessment.durationMinutes, assessment.closesAt, extra) : null,
        toggles: {
          pasteCapture: assessment.pasteBlocked,
          focusTracking: assessment.focusTracked,
          typingCadence: assessment.typingTracked,
        },
      };
    });
  }

  // ---------------------------------------------------------------------------
  // File-upload answer (only when the assessment has fileUploadEnabled).
  // ---------------------------------------------------------------------------
  /** Presign a PUT for the student's own (not-yet-submitted) file answer. */
  async presignSubmissionFile(
    ctx: TenantContext,
    submissionId: string,
    input: { fileName: string; contentType: string; sizeBytes: number },
  ): Promise<{ url: string; expiresInSeconds: number }> {
    const presign = await this.db.runAsTenant(ctx, async (tx) => {
      const submission = await this.loadOwnSubmission(tx, ctx, submissionId);
      if ((await this.writable(tx, ctx, submission)) === "TIME_UP") return null;
      const assessment = await tx.assessment.findFirst({ where: { id: submission.assessmentId }, select: { fileUploadEnabled: true } });
      if (!assessment?.fileUploadEnabled) throw new BadRequestException("File upload is not enabled for this assignment");
      const safe = (input.fileName ?? "answer").replace(/[^A-Za-z0-9._-]/g, "_");
      const key = `submissions/${ctx.schoolId}/${submissionId}/${Date.now()}_${safe}`;
      await tx.submission.update({ where: { id: submissionId }, data: { fileKey: key, fileName: input.fileName, fileUploaded: false } });
      await this.audit.record(
        { actorId: ctx.userId, action: "integrity.submission.file.presign", entity: "submission", entityId: submissionId, schoolId: ctx.schoolId, metadata: { fileName: input.fileName } },
        tx,
      );
      return { key, contentType: input.contentType };
    });
    if (!presign) throw new ConflictException(TIME_UP_MESSAGE);
    // The size was validated against the ceiling at the boundary; the link now
    // signs it, so storage refuses any other length.
    return this.storage.presignUpload({ key: presign.key, contentType: presign.contentType, sizeBytes: input.sizeBytes });
  }

  /** Mark the student's file as uploaded (after the PUT to storage succeeds). */
  async confirmSubmissionFile(ctx: TenantContext, submissionId: string): Promise<void> {
    const key = await this.db.runAsTenantReadOnly(ctx, async (tx) => {
      const submission = await this.loadOwnSubmission(tx, ctx, submissionId);
      if (!submission.fileKey) throw new BadRequestException("No upload was started");
      return submission.fileKey;
    });
    // AN UPLOAD IS A CLAIM UNTIL THE SERVER LOOKS. This set `fileUploaded` on
    // the pupil's word: a PUT that failed still read "uploaded", and the teacher
    // was refused by storage when they opened it. Types are fixed at presign;
    // Word and text files have no magic bytes to sniff, so the type is not
    // re-checked here. The bytes are read — bounded, OUTSIDE a transaction —
    // and SEALED (F73): the upload link can overwrite the pupil's key for
    // fifteen minutes, which let a file answered at the deadline be swapped for
    // another after it was handed in. The teacher marks the copy that was looked at.
    const bytes = await this.storage.download(key, MAX_SUBMISSION_FILE_BYTES);
    if (!bytes || bytes.length === 0) throw new BadRequestException("The file has not arrived yet. Please choose it again.");
    if (bytes.length > MAX_SUBMISSION_FILE_BYTES) {
      const size = (await this.storage.head(key, 1))?.size ?? bytes.length;
      throw new BadRequestException(`That file is ${(size / 1024 / 1024).toFixed(1)} MB. The limit is ${MAX_SUBMISSION_FILE_BYTES / 1024 / 1024} MB.`);
    }
    const sealed = await sealUpload(this.storage, key, bytes, "application/octet-stream");
    const outcome = await this.db.runAsTenant(ctx, async (tx) => {
      const submission = await this.loadOwnSubmission(tx, ctx, submissionId);
      // A file attached AFTER the paper was handed in is a changed answer. This
      // door never asked, though the presign beside it always had.
      if ((await this.writable(tx, ctx, submission)) === "TIME_UP") return "TIME_UP" as const;
      if (submission.fileKey !== key) throw new ConflictException("A newer upload was started for this answer — confirm that one.");
      await tx.submission.update({ where: { id: submissionId }, data: { fileUploaded: true, fileKey: sealed } });
      await this.audit.record(
        { actorId: ctx.userId, action: "integrity.submission.file.confirm", entity: "submission", entityId: submissionId, schoolId: ctx.schoolId, metadata: { sizeBytes: bytes.length } },
        tx,
      );
      return "OPEN" as const;
    });
    if (outcome === "TIME_UP") throw new ConflictException(TIME_UP_MESSAGE);
  }

  /** Presign a GET for a submission's file. Access: the OWNER student, or a
   *  reviewer (teacher of the class / school-wide). 404 otherwise. Audited. */
  async downloadSubmissionFile(p: Principal, submissionId: string): Promise<{ url: string; expiresInSeconds: number }> {
    const file = await this.db.runAsTenant({ schoolId: p.schoolId, userId: p.userId }, async (tx) => {
      const submission = await tx.submission.findFirst({ where: { id: submissionId } });
      if (!submission || !submission.fileKey || !submission.fileUploaded) {
        throw new NotFoundException("Submission file not found");
      }
      if (submission.studentId !== p.userId) {
        // Not the owner → must be an authorised reviewer of this assessment.
        const assessment = await tx.assessment.findFirst({ where: { id: submission.assessmentId }, select: { createdById: true, classId: true } });
        // principal is the school-head oversight tier (holds integrity.report.read
        // + integrity.exemption.write), so it reviews school-wide like school_admin.
        // SECURITY: no super_admin. These are integrity signals on MINORS —
        // Golden Rule #5's most sensitive category — and a standing platform
        // read of them is exactly what the no-standing-superadmin gate exists
        // to prevent. Written as a predicate rather than a named role set, it
        // was invisible to that gate.
        const schoolWide = p.roles.some((r) => r === "school_admin" || r === "principal");
        const teaches = assessment?.classId
          ? (await teachesClass(tx, p.userId, assessment.classId) ? { id: "" } : null)
          : null;
        const isReviewer = schoolWide || assessment?.createdById === p.userId || Boolean(teaches);
        if (!isReviewer) throw new NotFoundException("Submission file not found"); // 404, not 403
      }
      await this.audit.record(
        { actorId: p.userId, action: "integrity.submission.file.download", entity: "submission", entityId: submissionId, schoolId: p.schoolId },
        tx,
      );
      return { key: submission.fileKey, fileName: submission.fileName ?? "answer" };
    });
    return this.storage.presignDownload({ key: file.key, filename: file.fileName });
  }

  // ---------------------------------------------------------------------------
  // 1. Student posts CLIENT signals for their own in-progress submission.
  //    PASTE/FOCUS_LOSS -> append-only IntegritySignal (source CLIENT).
  //    TYPING_CADENCE   -> append-only SubmissionTelemetry (raw, not a signal).
  // ---------------------------------------------------------------------------
  async ingestClientSignals(ctx: TenantContext, batch: ClientSignalBatch): Promise<void> {
    await this.db.runAsTenant(ctx, async (tx) => {
      const submission = await this.loadOwnSubmission(tx, ctx, batch.submissionId);

      // Consent + master switch gate: drop telemetry rather than store it if the
      // school hasn't enabled integrity or we lack NDPR consent for this minor.
      const assessment = await tx.assessment.findFirst({
        where: { id: submission.assessmentId },
      });
      const consented = await this.consent.hasIntegrityConsent(
        { studentId: submission.studentId, schoolId: ctx.schoolId },
        tx,
      );
      if (!assessment?.integrityEnabled || !consented) {
        // SECURITY: no consent / monitoring off => we do not persist telemetry.
        return;
      }

      for (const sig of batch.signals) {
        if (sig.kind === "TYPING_CADENCE") {
          await tx.submissionTelemetry.create({
            data: {
              schoolId: ctx.schoolId,
              submissionId: submission.id,
              kind: "TYPING_CADENCE",
              payload: sig,
            },
          });
        } else {
          await tx.integritySignal.create({
            data: {
              schoolId: ctx.schoolId,
              submissionId: submission.id,
              type:
                sig.kind === "PASTE"
                  ? IntegritySignalType.PASTE
                  : IntegritySignalType.FOCUS_LOSS,
              source: IntegritySignalSource.CLIENT,
              // Client never assigns a real severity; raw events are INFO.
              severity: IntegritySignalSeverity.INFO,
              confidence: 0,
              evidence: sig,
              detector: "client-capture@v1",
            },
          });
        }
      }

      await this.audit.record(
        {
          actorId: ctx.userId,
          action: "integrity.signal.ingest",
          entity: "submission",
          entityId: submission.id,
          schoolId: ctx.schoolId,
          metadata: { count: batch.signals.length },
        },
        tx,
      );
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Autosave: append an immutable draft snapshot, then enqueue detection.
  // ---------------------------------------------------------------------------
  async autosave(ctx: TenantContext, submissionId: string, content: string): Promise<void> {
    const outcome = await this.db.runAsTenant(ctx, async (tx) => {
      const submission = await this.loadOwnSubmission(tx, ctx, submissionId);
      if ((await this.writable(tx, ctx, submission)) === "TIME_UP") return "TIME_UP" as const;

      const last = await tx.submissionDraft.findFirst({
        where: { submissionId: submission.id },
        orderBy: { sequence: "desc" },
      });
      const sequence = (last?.sequence ?? 0) + 1;
      await tx.submissionDraft.create({
        data: {
          schoolId: ctx.schoolId,
          submissionId: submission.id,
          sequence,
          contentHash: createHash("sha256").update(content).digest("hex"),
          content,
        },
      });
      // Keep the working copy current so detectors compare the latest text.
      await tx.submission.update({
        where: { id: submission.id },
        data: { content },
      });

      await this.audit.record(
        {
          actorId: ctx.userId,
          action: "integrity.draft.autosave",
          entity: "submission",
          entityId: submission.id,
          schoolId: ctx.schoolId,
          metadata: { sequence },
        },
        tx,
      );
      return "OPEN" as const;
    });
    if (outcome === "TIME_UP") throw new ConflictException(TIME_UP_MESSAGE);

    await this.enqueueAnalysis(ctx, submissionId, "AUTOSAVE");
  }

  // ---------------------------------------------------------------------------
  // 3. Submit: mark submitted, then enqueue detection.
  // ---------------------------------------------------------------------------
  /** Start a TIMED exam: records startedAt (once) and returns the firm deadline so
   *  the client can show a countdown. The server stays authoritative — `submit`
   *  re-checks the same deadline. Untimed assessments don't need this. */
  async startExam(ctx: TenantContext, submissionId: string): Promise<{ startedAt: Date; deadline: Date; serverNow: Date }> {
    return this.db.runAsTenant(ctx, async (tx) => {
      const submission = await this.loadOwnSubmission(tx, ctx, submissionId);
      const a = await tx.assessment.findFirst({
        where: { id: submission.assessmentId },
        select: { timed: true, durationMinutes: true, opensAt: true, closesAt: true },
      });
      if (!a || !isTimedExam(a)) throw new BadRequestException("This assessment is not a timed exam");
      const now = new Date();
      if (a.opensAt && now < a.opensAt) throw new BadRequestException("This exam has not opened yet");
      if (a.closesAt && now > a.closesAt) throw new BadRequestException("This exam has closed");
      // First start wins; re-starting returns the original deadline (no extension).
      const startedAt = submission.startedAt ?? now;
      if (!submission.startedAt) {
        await tx.submission.update({ where: { id: submission.id }, data: { startedAt } });
        await this.audit.record(
          { actorId: ctx.userId, action: "integrity.exam.start", entity: "submission", entityId: submission.id, schoolId: ctx.schoolId },
          tx,
        );
      }
      return { startedAt, deadline: examDeadline(startedAt, a.durationMinutes, a.closesAt, await this.extraTime(tx, submission)), serverNow: now };
    });
  }

  async submit(ctx: TenantContext, submissionId: string, content: string): Promise<void> {
    const outcome = await this.db.runAsTenant(ctx, async (tx) => {
      const submission = await this.loadOwnSubmission(tx, ctx, submissionId);
      const assessment = await tx.assessment.findFirst({
        where: { id: submission.assessmentId },
        select: { fileUploadEnabled: true, timed: true, durationMinutes: true, opensAt: true, closesAt: true },
      });
      // TIMED exam: the window is enforced here, and the deadline by `writable`
      // — which accepts a Submit inside the grace (a press at 00:01 on a slow
      // line) and, past it, hands in what was SAVED rather than what this
      // request carries. A late request must not be a way to keep writing.
      if (assessment && isTimedExam(assessment)) {
        if (assessment.opensAt && new Date() < assessment.opensAt) throw new BadRequestException("This exam has not opened yet");
        if (!submission.startedAt) throw new BadRequestException("Start the exam before submitting");
      }
      if ((await this.writable(tx, ctx, submission)) === "TIME_UP") return "TIME_UP" as const;
      // A submission needs an answer: text, or (when enabled) an uploaded file.
      if (!content.trim() && !submission.fileUploaded) {
        throw new BadRequestException(
          assessment?.fileUploadEnabled ? "Enter your answer or upload a file before submitting" : "Enter your answer before submitting",
        );
      }
      await tx.submission.update({
        where: { id: submission.id },
        data: { content, status: "SUBMITTED", submittedAt: new Date() },
      });
      await this.audit.record(
        {
          actorId: ctx.userId,
          action: "integrity.submission.submit",
          entity: "submission",
          entityId: submission.id,
          schoolId: ctx.schoolId,
        },
        tx,
      );
      return "OPEN" as const;
    });
    if (outcome === "TIME_UP") throw new ConflictException(TIME_UP_MESSAGE);

    await this.enqueueAnalysis(ctx, submissionId, "SUBMIT");
  }

  private async enqueueAnalysis(
    ctx: TenantContext,
    submissionId: string,
    trigger: IntegrityTrigger,
  ): Promise<void> {
    // schoolId + userId travel with the job so the worker re-establishes tenant
    // context. // SECURITY: they originate from the verified JWT, not the body.
    await this.queue.add(
      ANALYZE_SUBMISSION_JOB,
      { schoolId: ctx.schoolId, userId: ctx.userId, submissionId, trigger },
      { removeOnComplete: true, removeOnFail: 100 },
    );
  }

  // ---------------------------------------------------------------------------
  // 4. Worker entrypoint: run server detectors, persist SERVER signals.
  //    Called by the BullMQ processor with the job's tenant context.
  // ---------------------------------------------------------------------------
  async runDetection(job: AnalyzeSubmissionJob): Promise<{ written: number }> {
    const ctx: TenantContext = { schoolId: job.schoolId, userId: job.userId };

    return this.db.runAsTenant(ctx, async (tx) => {
      const submission = await tx.submission.findFirst({
        where: { id: job.submissionId },
      });
      if (!submission) return { written: 0 }; // gone / not visible under RLS

      // Defense in depth: re-check consent at detection time. If consent was
      // withdrawn since capture, we do NOT analyse the minor's work.
      const consented = await this.consent.hasIntegrityConsent(
        { studentId: submission.studentId, schoolId: job.schoolId },
        tx,
      );
      if (!consented) {
        await this.audit.record(
          {
            actorId: job.userId,
            action: "integrity.detection.skipped_no_consent",
            entity: "submission",
            entityId: submission.id,
            schoolId: job.schoolId,
          },
          tx,
        );
        return { written: 0 };
      }

      const context = await this.loadDetectionContext(tx, submission);
      const detectors = buildDetectors(this.embeddings);

      const produced: NewSignal[] = [];
      for (const d of detectors) {
        produced.push(...(await d.run(context)));
      }

      for (const s of produced) {
        await tx.integritySignal.create({
          data: {
            schoolId: job.schoolId,
            submissionId: submission.id,
            type: s.type,
            source: IntegritySignalSource.SERVER,
            severity: s.severity,
            confidence: s.confidence,
            evidence: s.evidence as Prisma.InputJsonValue,
            detector: s.detector,
          },
        });
      }

      // GR#5: the detection run (a write of minors' integrity data) is audited.
      await this.audit.record(
        {
          actorId: job.userId,
          action: "integrity.detection.run",
          entity: "submission",
          entityId: submission.id,
          schoolId: job.schoolId,
          metadata: {
            trigger: job.trigger,
            signalsWritten: produced.length,
            detectors: detectors.map((d) => d.name),
          },
        },
        tx,
      );

      return { written: produced.length };
    });
  }

  private async loadDetectionContext(
    tx: TenantTx,
    submission: {
      id: string;
      schoolId: string;
      assessmentId: string;
      studentId: string;
      content: string | null;
      contentKind: "PROSE" | "CODE";
    },
  ): Promise<SubmissionContext> {
    const [drafts, pasteSignals, cadenceRows, cohort] = await Promise.all([
      tx.submissionDraft.findMany({
        where: { submissionId: submission.id },
        orderBy: { sequence: "asc" },
      }),
      tx.integritySignal.findMany({
        where: {
          submissionId: submission.id,
          source: IntegritySignalSource.CLIENT,
          type: IntegritySignalType.PASTE,
        },
      }),
      tx.submissionTelemetry.findMany({
        where: { submissionId: submission.id, kind: "TYPING_CADENCE" },
      }),
      // Cohort = other submissions for the same assessment. RLS guarantees these
      // are same-tenant only, so similarity can never cross schools (GR#2).
      tx.submission.findMany({
        where: { assessmentId: submission.assessmentId, id: { not: submission.id } },
      }),
    ]);

    // evidence / payload are JSON columns (Prisma.JsonValue); narrow to the
    // shape the producing detector wrote.
    const pasteEvents: PasteEvidence[] = pasteSignals.map((row) => {
      const ev = row.evidence as unknown as PasteEvidence;
      return { pastedLength: ev.pastedLength, wasBlocked: ev.wasBlocked, at: ev.at };
    });
    const cadenceSamples: TypingCadenceSample[] = cadenceRows.map(
      (r) => r.payload as unknown as TypingCadenceSample,
    );

    return {
      submission,
      drafts,
      pasteEvents,
      cadenceSamples,
      cohort: cohort.map((c: { id: string; studentId: string; content: string | null }) => ({
        id: c.id,
        studentId: c.studentId,
        content: c.content,
      })),
    };
  }
}
