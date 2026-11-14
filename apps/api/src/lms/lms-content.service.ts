// =============================================================================
// LmsContentService — learning content (materials/lessons/quizzes/forum)
// =============================================================================
// Authoring is relationship-scoped (teacher OF the class, or school_admin);
// publication is APPROVAL-GATED through the workflow engine, with the PRINCIPAL
// as approver (separation of duties: the approver is never the author). Enrolled
// students see only PUBLISHED content (quiz answer keys stripped), may take a
// quiz once (auto-graded server-side), and may reply in a published forum thread.
// PDFs use the same pluggable StorageProvider as the Document Vault (presigned
// upload/download; bytes never touch the API). 404-not-403; every mutation audited.
// =============================================================================

import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { teachesClass, teachesSubjectInClass } from "../common/teaches";
import { Prisma } from "@sms/db";
import type {
  ClassProgressDto,
  LiveProvider,
  LiveStatus,
  LmsAnalyticsDto,
  LmsAwardDto,
  LmsGradebookDto,
  GradesheetPushOutcome,
  LmsGradeRowDto,
  LmsLiveAttendanceDto,
  LmsClassLiveSessionsDto,
  LmsLiveSessionDto,
  LmsLiveSessionPageDto,
  LmsRecordingPresignDto,
  LmsModuleDto,
  LmsRevisionDto,
  LmsSubmissionDto,
  LmsSubmissionPresignDto,
  ChildWorkDto,
  ChildWorkItemDto,
  ChildWorkState,
  MasteryReportDto,
  NotificationTypeValue,
  QuizAttemptGradeDto,
  ForumPostDto,
  LmsContentBody,
  LmsContentDto,
  MyLearningDto,
  LmsContentStatus,
  LmsContentType,
  LmsPresignDto,
  QuizAttemptResultDto,
  QuizDefDto,
  WorkflowAction,
  XapiResult,
  XapiStatementDto,
  XapiStatementPageDto,
  XapiVerb,
} from "@sms/types";
import { badgeMeta, gradeComponentMax, isBadgeKey, LMS_PERMISSIONS,
  LMS_CONTENT_PUBLISH_CHAIN,
  canDecideWorkflowNow,
  type RecordedApproval,
  type WorkflowStage,
  MAX_RECORDING_BYTES,
  MAX_MATERIAL_BYTES,
  MAX_SUBMISSION_FILE_BYTES,
  ACCEPTED_UPLOAD_TYPES,
  recordingTooLargeMessage,
  effectiveGrade,
  latePenaltyPercent,
  resolveLatePenaltyRule,
  type LatePenaltyRule,
} from "@sms/types";
import { computeMastery, toCell, type MasteryQuiz } from "./lms-mastery";
import { SYSTEM_ACTOR_ID } from "../billing/billing.constants";
import {
  audienceOf,
  audienceWhere,
  dueAtOf,
  isReleased,
  isSetFor,
  lockReasons,
  releasedWhere,
  type PupilEvidence,
} from "./lms-access";
import { isXapiVerb, normalizeXapiResult } from "./xapi.util";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { WorkflowService } from "../workflow/workflow.service";
import { NotificationService } from "../notifications/notification.service";
import { STORAGE_PROVIDER, type StorageProvider } from "../documents/storage.provider";
import { isRecordingUploadType, sniffUploadType } from "../documents/sniff-upload";
import { assertClaimedUpload, safeFileSegment, sealLargeUpload, sealUpload, verifyAndSealUpload } from "../documents/verify-upload";
import { purgeFromCdn, type CdnPurgeOutcome } from "../documents/cdn-purge";
import { clearPendingUpload, recordPendingUpload } from "../documents/pending-upload";
import { classIdsTaughtBy } from "../common/teaches";
import { dateWindow } from "../common/status-filter";
import {
  canonicalEmbedUrl,
  computeEngagementPercent,
  gradeQuiz,
  htmlToBlocks,
  isValidQuiz,
  normalizeBlocks,
  pickQuestions,
  shuffledIndices,
  redactQuiz,
  scaleToComponent,
} from "./lms-content.util";
import { isJoinable, normalizeJoinUrl } from "./lms-live.util";
import { TermResultService } from "../gradebook/term-result.service";
import { cdnConfig, signCdnUrl } from "../documents/cdn-signer";
import { likeLiteral } from "../common/like-literal";

/** How long a signed recording link lasts — a lesson's length plus slack, so a
 *  pupil who pauses half-way is not cut off. The CDN re-checks it per request. */
const RECORDING_URL_TTL_SECONDS = 3 * 60 * 60;

/** Teaching PDFs are lesson handouts, not archives. Mirrors the integrity
 *  module's cap so the platform has one answer to "how big may a file be". */
const SCHOOL_WIDE_ROLES = new Set(["school_admin"]);
const CONTENT_TYPES = new Set<LmsContentType>(["MATERIAL", "LESSON", "QUIZ", "FORUM_THREAD", "VIDEO", "ASSIGNMENT"]);
// Only these two content types can be tagged with a (subject, term) and pulled
// into the report card — the rest aren't numerically graded.
const GRADABLE_TYPES = new Set<LmsContentType>(["QUIZ", "ASSIGNMENT"]);
/**
 * Ceiling on one class's content page. A class publishing an item every school day
 * reaches ~200 in a year, so this holds a full year while still bounding the query —
 * the list was previously unbounded and re-read the entire class TWICE per staff
 * load. Narrow with the type/status filters rather than raising this.
 */
const CONTENT_PAGE_MAX = 300;
/**
 * Ceiling on ONE class's live-class panel.
 *
 * This list was unbounded, and unlike the content list above it is not bounded
 * by anything else either: a class row outlives the year when a school reuses
 * it, and a timetabled class holds a live session per subject per teaching day,
 * so the read grows with the SCHOOL's lifetime rather than with its size — the
 * shape that degrades invisibly because it is fine for the first two years.
 *
 * Newest-first is right HERE and would be wrong on a register: this panel is
 * read for what is next and what was just taught, and `startsAt desc` puts the
 * upcoming sessions at the top of the cap. The rest is not stranded — the diary
 * at /live-classes pages, searches and date-filters the same table in SQL, and
 * the panel says how many it is not showing and links there.
 */
const LIVE_SESSION_PANEL_MAX = 50;
/** Ceiling on the cross-class learning list. A student in ~10 classes each publishing
 *  weekly is well inside this for a full year; it exists so the query is bounded. */
const MY_LEARNING_MAX = 400;

type ContentRow = {
  id: string;
  schoolId: string;
  classId: string;
  type: string;
  title: string;
  body: Prisma.JsonValue;
  status: string;
  authorId: string;
  approvalRequestId: string | null;
  moduleId: string | null;
  /** The syllabus week this item teaches, in its OWN class's plan. */
  syllabusItemId: string | null;
  subjectId: string | null;
  termId: string | null;
  fileKey: string | null;
  fileName: string | null;
  fileUploaded: boolean;
  fileSizeBytes: number | null;
  publishAt: Date | null;
  releaseNotifiedAt: Date | null;
  dueAt: Date | null;
  audienceStudentIds: string[];
  moduleOrder: number;
  createdAt: Date;
  updatedAt: Date;
};

type SubmissionRow = {
  id: string;
  schoolId: string;
  contentId: string;
  studentId: string;
  text: string;
  status: string;
  late: boolean;
  grade: number | null;
  feedback: string | null;
  gradedById: string | null;
  gradedAt: Date | null;
  submittedAt: Date;
  updatedAt: Date;
  fileKey: string | null;
  fileName: string | null;
  fileType: string | null;
  fileSizeBytes: number | null;
  fileUploaded: boolean;
  penaltyPercent: number;
  penaltyWaived: boolean;
};

/** Where a pupil's file answers live: under the LMS prefix, keyed to the
 *  school, the assignment AND the pupil, so a key names its owner and one
 *  pupil cannot hand in a file uploaded by another. */
/**
 * A body as it should land in ANOTHER class. Quiz questions' topic tags name
 * weeks of the SOURCE class's syllabus, which the target class does not have —
 * kept, they would count the copy's marks under topics these pupils were never
 * set. The copy lands as a DRAFT, so the teacher re-tags before it goes live.
 * Who it was set for and when it was released never travel either: those are
 * the source class's pupils and the source teacher's plan.
 */
function bodyForClass(type: string, body: Prisma.JsonValue, sameClass: boolean): Prisma.JsonValue {
  if (sameClass || type !== "QUIZ") return body;
  const quiz = (body as { quiz?: QuizDefDto } | null)?.quiz;
  if (!quiz) return body;
  return {
    ...(body as Record<string, unknown>),
    quiz: { ...quiz, questions: quiz.questions.map(({ topicId: _drop, ...q }) => q) },
  } as unknown as Prisma.JsonValue;
}

function toModuleDto(m: {
  id: string;
  classId: string;
  title: string;
  orderIndex: number;
  sequential: boolean;
  passPercent: number | null;
}): LmsModuleDto {
  return { id: m.id, classId: m.classId, title: m.title, orderIndex: m.orderIndex, sequential: m.sequential, passPercent: m.passPercent };
}

function submissionKeyPrefix(schoolId: string, contentId: string, studentId: string): string {
  return `lms/${schoolId}/${contentId}/sub/${studentId}/`;
}

/** The most pupils one piece of work may be set for by name. A larger group
 *  is the class (or a subject group), and naming 500 children one by one is a
 *  form nobody fills in correctly. */
const AUDIENCE_MAX = 200;

/** How far ahead of a pupil's arrival work can be prepared and still be theirs
 *  (created before they joined, released or due after). A year: anything older
 *  was set for somebody else. This is what lets the time-in-class reads use an
 *  index range instead of reading a permanent class's whole history. */
const PREPARED_AHEAD_MAX_MS = 365 * 86_400_000;

/** How many items a guardian's view of one child returns — newest kept, and
 *  `truncated` says when there were more. A term of a full timetable is ~150. */
const CHILD_WORK_MAX = 300;

/** One page of the LRS. Fifty is a screenful; the window reaches the rest. */
const XAPI_PAGE_SIZE = 50;

@Injectable()
export class LmsContentService {
  private readonly logger = new Logger(LmsContentService.name);

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly workflow: WorkflowService,
    private readonly notifications: NotificationService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    private readonly termResults: TermResultService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }
  private isSchoolWide(p: Principal): boolean {
    return p.roles.some((r) => SCHOOL_WIDE_ROLES.has(r));
  }

  // --- authoring (teacher of class / school_admin) --------------------------
  async createContent(
    p: Principal,
    input: {
      classId: string;
      type: LmsContentType;
      title: string;
      body: LmsContentBody;
      subjectId?: string | null;
      termId?: string | null;
      /** The syllabus TOPIC these notes teach. Null = general class content. */
      syllabusItemId?: string | null;
      /** Release time (ISO); null/absent = on approval. */
      publishAt?: string | null;
      /** Only these pupils; empty/absent = the whole class. */
      audienceStudentIds?: string[] | null;
    },
  ): Promise<LmsContentDto> {
    if (!CONTENT_TYPES.has(input.type)) throw new BadRequestException("invalid content type");
    const title = (input.title ?? "").trim();
    if (!title) throw new BadRequestException("title is required");
    const body = this.validateBody(input.type, input.body);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.assertTeacherOfClass(tx, p, input.classId);
      const tag = await this.validateGradeTag(tx, input.type, input.classId, input.subjectId, input.termId);
      const topic = await this.validateSyllabusTopic(tx, input.classId, input.syllabusItemId);
      // INHERIT the subject from the syllabus topic. Without this the whole
      // subject-scoping rule was unreachable for the case it exists for: a
      // teacher attaching notes to a week of the SS3 Physics plan set
      // syllabusItemId and nothing else, the row stayed UNTAGGED, and untagged
      // means "general class material — always visible". Every pupil in SS3 got
      // the Physics handout, including those who never took Physics.
      // An explicit subjectId still wins; this only fills a blank.
      const subjectId = tag.subjectId ?? topic.subjectId;
      await this.assertMayUseSubject(tx, p, input.classId, subjectId);
      await this.validateQuestionTopics(tx, input.classId, input.type, body);
      const delivery = await this.validateDelivery(tx, input.classId, input);
      const row = (await tx.lmsContent.create({
        data: {
          schoolId: p.schoolId,
          classId: input.classId,
          type: input.type,
          title,
          body: body as unknown as Prisma.InputJsonValue,
          status: "DRAFT",
          authorId: p.userId,
          subjectId,
          termId: tag.termId,
          syllabusItemId: topic.itemId,
          dueAt: dueAtOf(input.type, body),
          ...delivery,
        },
      })) as ContentRow;
      await this.snapshot(tx, p, row, "Created");
      await this.log(tx, p, "lms.content.create", row.id, { classId: input.classId, type: input.type });
      return this.toDto(row, true, await this.nameOf(tx, row.authorId));
    });
  }

  /**
   * WHEN and FOR WHOM — validated once for create, edit and the delivery door.
   *
   * The audience is a list of ids from the body, so each must be a pupil on
   * THIS class's roll (the KIND, not merely a uuid — "never trust an id from
   * the body"). Undefined = leave as it is; null/[] = the whole class.
   */
  private async validateDelivery(
    tx: TenantTx,
    classId: string,
    input: { publishAt?: string | null; audienceStudentIds?: string[] | null },
  ): Promise<{ publishAt?: Date | null; audienceStudentIds?: string[] }> {
    const out: { publishAt?: Date | null; audienceStudentIds?: string[] } = {};
    if (input.publishAt !== undefined) {
      if (input.publishAt === null || input.publishAt === "") out.publishAt = null;
      else {
        const d = new Date(input.publishAt);
        if (Number.isNaN(d.getTime())) throw new BadRequestException("That release time is not a date.");
        out.publishAt = d;
      }
    }
    if (input.audienceStudentIds !== undefined) {
      const ids = [...new Set(input.audienceStudentIds ?? [])];
      if (ids.length > AUDIENCE_MAX) throw new BadRequestException(`Choose at most ${AUDIENCE_MAX} pupils — or set it for the whole class.`);
      if (ids.length > 0) {
        const onRoll = (await tx.enrollment.findMany({
          where: { classId, status: "ACTIVE", studentId: { in: ids } },
          select: { studentId: true },
        })) as Array<{ studentId: string }>;
        const ok = new Set(onRoll.map((e) => e.studentId));
        const bad = ids.filter((id) => !ok.has(id));
        if (bad.length) {
          throw new BadRequestException(
            `${bad.length} of the chosen pupil${bad.length === 1 ? " is" : "s are"} not on this class's roll. Choose from the class list.`,
          );
        }
      }
      out.audienceStudentIds = ids;
    }
    return out;
  }

  /**
   * A question's topic must be a week of THIS class's own syllabus — the id is
   * a plain uuid, and mastery counted against another class's plan would put
   * marks under a topic these pupils were never taught.
   */
  private async validateQuestionTopics(tx: TenantTx, classId: string, type: string, body: LmsContentBody): Promise<void> {
    if (type !== "QUIZ") return;
    const ids = [
      ...new Set(
        ((body as { quiz?: QuizDefDto }).quiz?.questions ?? []).map((q) => q.topicId).filter((t): t is string => !!t),
      ),
    ];
    if (ids.length === 0) return;
    const items = (await tx.subjectSyllabusItem.findMany({
      where: { id: { in: ids } },
      select: { id: true, syllabusId: true },
    })) as Array<{ id: string; syllabusId: string }>;
    const syls = (await tx.subjectSyllabus.findMany({
      where: { id: { in: [...new Set(items.map((i) => i.syllabusId))] } },
      select: { id: true, classId: true },
    })) as Array<{ id: string; classId: string }>;
    const ours = new Set(syls.filter((x) => x.classId === classId).map((x) => x.id));
    const ok = new Set(items.filter((i) => ours.has(i.syllabusId)).map((i) => i.id));
    if (ids.some((id) => !ok.has(id))) {
      throw new BadRequestException("A question is tagged with a topic that is not in this class's syllabus.");
    }
  }

  /**
   * Change WHEN an item is released and WHO it is for — at any status.
   *
   * Delivery, not content: an approver approved WHAT pupils are given, so
   * moving the release date or adding a pupil does not send it back through
   * approval. Pupils added to a live item are told now, since its notice has
   * already gone to everybody else.
   */
  async updateDelivery(
    p: Principal,
    contentId: string,
    input: { publishAt?: string | null; audienceStudentIds?: string[] | null },
  ): Promise<LmsContentDto> {
    const { dto, recipients } = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, row.classId);
      await this.assertMayUseSubject(tx, p, row.classId, row.subjectId);
      const delivery = await this.validateDelivery(tx, row.classId, input);
      const updated = (await tx.lmsContent.update({ where: { id: contentId }, data: delivery })) as ContentRow;
      // Newly included pupils on an item whose notice has already gone out.
      let recipients: string[] = [];
      if (updated.status === "PUBLISHED" && updated.releaseNotifiedAt && isReleased(updated, new Date())) {
        const before = new Set(await this.contentPupils(tx, row));
        const added = (await this.contentPupils(tx, updated)).filter((id) => !before.has(id));
        if (added.length) recipients = await this.contentAudience(tx, updated, { onlyStudentIds: added });
      }
      await this.log(tx, p, "lms.content.delivery", contentId, {
        publishAt: updated.publishAt,
        audience: updated.audienceStudentIds.length || "whole class",
        told: recipients.length,
      });
      return { dto: this.toDto(updated, true, await this.nameOf(tx, updated.authorId)), recipients };
    });
    if (recipients.length) await this.notifyPublished(p, dto, recipients);
    return dto;
  }

  /**
   * Check that a syllabus topic belongs to THIS class before attaching to it.
   *
   * Without this, a teacher could point their notes at another class's week —
   * the id is a plain uuid, so nothing else would stop them, and the notes would
   * then surface under a plan they have no part in.
   */
  private async validateSyllabusTopic(
    tx: TenantTx,
    classId: string,
    itemId?: string | null,
  ): Promise<{ itemId: string | null; subjectId: string | null }> {
    if (!itemId) return { itemId: null, subjectId: null };
    const item = (await tx.subjectSyllabusItem.findFirst({
      where: { id: itemId },
      select: { syllabusId: true },
    })) as { syllabusId: string } | null;
    if (!item) throw new BadRequestException("That syllabus topic does not exist.");
    const syl = (await tx.subjectSyllabus.findFirst({
      where: { id: item.syllabusId },
      select: { classId: true, subjectId: true },
    })) as { classId: string; subjectId: string } | null;
    if (!syl || syl.classId !== classId) {
      throw new BadRequestException("That syllabus topic belongs to a different class.");
    }
    // A syllabus belongs to exactly ONE subject, and it is non-null — so a topic
    // under the SS3 Physics plan can only be Physics. Returning it lets the
    // caller tag the content without asking the teacher to say "Physics" twice.
    return { itemId, subjectId: syl.subjectId };
  }

  async updateContent(
    p: Principal,
    contentId: string,
    input: {
      title?: string;
      body?: LmsContentBody;
      subjectId?: string | null;
      termId?: string | null;
      syllabusItemId?: string | null;
      publishAt?: string | null;
      audienceStudentIds?: string[] | null;
    },
  ): Promise<LmsContentDto> {
    const tagProvided = input.subjectId !== undefined || input.termId !== undefined;
    const topicProvided = input.syllabusItemId !== undefined;
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, row.classId);
      if (row.status !== "DRAFT" && row.status !== "REVISION_REQUESTED") {
        throw new ConflictException("Only draft / revision-requested content can be edited");
      }
      const normalized = input.body ? this.validateBody(row.type as LmsContentType, input.body) : undefined;
      const tag = tagProvided
        ? await this.validateGradeTag(tx, row.type as LmsContentType, row.classId, input.subjectId, input.termId)
        : undefined;
      // The SAME rule as create. Without it a Physics-only teacher could create
      // content tagged Physics and then PATCH the subject to Literature — or to
      // null, which reaches every pupil in the class. A guard on one write path
      // and not the other is not a guard.
      if (tag) await this.assertMayUseSubject(tx, p, row.classId, tag.subjectId);
      // THE SAME VALIDATION AS CREATE, for the same reason: the id is a plain
      // uuid, so without this a teacher could point their notes at another
      // class's week and the notes would surface under a plan they have no part
      // in.
      const topic = topicProvided
        ? await this.validateSyllabusTopic(tx, row.classId, input.syllabusItemId)
        : undefined;
      // INHERIT THE SUBJECT, exactly as create does, and for the defect create
      // documents: an UNTAGGED row is general class material and reaches every
      // pupil, so attaching notes to a week of the Physics plan without tagging
      // Physics hands the Physics handout to pupils who never took it.
      //
      // Only fills a BLANK. An explicit subject in this request wins, and so
      // does a subject the row already carries — re-deriving it from the topic
      // would silently retag content somebody had deliberately tagged.
      const inherited =
        topic?.subjectId && !tag && !row.subjectId
          ? topic.subjectId
          : null;
      if (inherited) await this.assertMayUseSubject(tx, p, row.classId, inherited);
      if (normalized) await this.validateQuestionTopics(tx, row.classId, row.type, normalized);
      const delivery = await this.validateDelivery(tx, row.classId, input);
      const updated = (await tx.lmsContent.update({
        where: { id: contentId },
        data: {
          ...(input.title ? { title: input.title.trim() } : {}),
          ...(normalized ? { body: normalized as unknown as Prisma.InputJsonValue, dueAt: dueAtOf(row.type, normalized) } : {}),
          ...delivery,
          ...(tag ? { subjectId: tag.subjectId, termId: tag.termId } : {}),
          ...(topic ? { syllabusItemId: topic.itemId } : {}),
          ...(inherited ? { subjectId: inherited } : {}),
        },
      })) as ContentRow;
      await this.snapshot(tx, p, updated, "Edited");
      await this.log(tx, p, "lms.content.update", contentId);
      return this.toDto(updated, true, await this.nameOf(tx, updated.authorId));
    });
  }

  // --- PDF material upload (presigned, like the Document Vault) --------------

  async presignUpload(
    p: Principal,
    contentId: string,
    input: { fileName: string; contentType: string; sizeBytes: number },
  ): Promise<LmsPresignDto> {
    const presign = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, row.classId);
      const isVideo = row.type === "VIDEO" && (row.body as { provider?: string } | null)?.provider === "UPLOAD";
      if (row.type !== "MATERIAL" && !isVideo) {
        throw new BadRequestException("Only a material (PDF) or an uploaded video takes a file");
      }
      if (row.status !== "DRAFT" && row.status !== "REVISION_REQUESTED") {
        throw new ConflictException("Content is locked for upload");
      }
      if (isVideo) {
        // An MP4, up to the recording ceiling — the same limit, message and
        // advice ("record at 720p") as a live-class recording.
        if (!isRecordingUploadType(input.contentType)) {
          throw new BadRequestException("Please choose an MP4 video — that is what every pupil's browser can play.");
        }
        if (input.sizeBytes > MAX_RECORDING_BYTES) throw new BadRequestException(recordingTooLargeMessage(input.sizeBytes));
        const safe = (input.fileName ?? "video.mp4").replace(/[^A-Za-z0-9._-]/g, "_");
        const key = `lms/${p.schoolId}/${contentId}/${Date.now()}_${safe}`;
        await tx.lmsContent.update({
          where: { id: contentId },
          data: { fileKey: key, fileName: input.fileName, fileUploaded: false, fileSizeBytes: null },
        });
        // Written down so an upload nobody finishes is removed by the
        // abandoned-upload sweep rather than sitting in the bucket for ever.
        await recordPendingUpload(tx, { schoolId: p.schoolId, fileKey: key, purpose: "LMS_CONTENT_FILE", createdById: p.userId });
        await this.log(tx, p, "lms.content.upload.presign", contentId, { fileName: input.fileName, kind: "VIDEO" });
        return { key, contentType: "video/mp4" };
      }
      // PDF only, checked HERE and not just in the browser. This presign hands
      // out a URL that writes to our bucket; a client-side check is a
      // convenience, not a control, and anything the page will not render is
      // just a file pupils cannot read. A wrong extension with a PDF mime type
      // still uploads — the mime type is what the browser will honour.
      if (input.contentType !== "application/pdf") {
        throw new BadRequestException("Only PDF files can be attached, so every pupil can open it in the browser.");
      }
      if (input.sizeBytes > MAX_MATERIAL_BYTES) {
        throw new BadRequestException(
          `That file is ${(input.sizeBytes / 1024 / 1024).toFixed(1)} MB. The limit is ${MAX_MATERIAL_BYTES / 1024 / 1024} MB.`,
        );
      }
      const safe = (input.fileName ?? "file.pdf").replace(/[^A-Za-z0-9._-]/g, "_");
      const key = `lms/${p.schoolId}/${contentId}/${Date.now()}_${safe}`;
      await tx.lmsContent.update({
        where: { id: contentId },
        data: { fileKey: key, fileName: input.fileName, fileUploaded: false, fileSizeBytes: null },
      });
      await recordPendingUpload(tx, { schoolId: p.schoolId, fileKey: key, purpose: "LMS_CONTENT_FILE", createdById: p.userId });
      await this.log(tx, p, "lms.content.upload.presign", contentId, { fileName: input.fileName });
      return { key, contentType: input.contentType };
    });
    return this.storage.presignUpload({ key: presign.key, contentType: presign.contentType, sizeBytes: input.sizeBytes });
  }

  /**
   * The upload says it finished. Check — three things, none settleable earlier.
   *
   * The bytes go browser→bucket through a presigned PUT, so the API never sees
   * them on the way in and this is its only chance to look. It did not look at
   * all: it set `fileUploaded: true` on the word of the caller.
   *
   * 1. THE BYTES ARRIVED. A PUT that failed, or a browser closed mid-upload,
   *    left the material marked as having a file and the teacher told
   *    "Attached." Pupils then got a refusal from storage on the one button the
   *    feature exists for. The Vault's own provider carries the note for exactly
   *    this — "confirming an upload without asking this means telling a family
   *    their child's report card is ready when the bytes may never have
   *    arrived" — and this module was written without it.
   *
   * 2. IT IS WITHIN THE CAP. The size checked at presign is a NUMBER THE CALLER
   *    SENT, not the size of anything.
   *
   * 3. IT IS ACTUALLY A PDF. `contentType` is likewise a claim; the browser
   *    check beside it is friction, not a control. This is what makes serving
   *    the file inline safe — see `downloadUrl`.
   *
   * A failure leaves `fileUploaded` FALSE, so the same material can simply be
   * uploaded again rather than needing to be recreated.
   */
  async confirmUpload(p: Principal, contentId: string): Promise<LmsContentDto> {
    const { key, isVideo } = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, row.classId);
      if (!row.fileKey) throw new BadRequestException("No upload was started");
      // Refused before any bytes are read; markFileReady asks again in the write.
      if (row.status !== "DRAFT" && row.status !== "REVISION_REQUESTED") {
        throw new ConflictException("This item has been submitted for approval, so its file can no longer change. Ask for it back for revision to attach a new one.");
      }
      return { key: row.fileKey, isVideo: row.type === "VIDEO" };
    });

    if (isVideo) {
      // Size and first bytes only — never the whole video in memory — checked
      // on a COPY made inside storage, so the video pupils play is the one that
      // was checked, not whatever the upload link wrote afterwards (F73).
      const v = await sealLargeUpload(this.storage, key, {
        maxBytes: MAX_RECORDING_BYTES,
        accept: "video/mp4",
        tooLarge: recordingTooLargeMessage,
        wrongType: "That file is not an MP4. Pupils can only play an MP4 in the browser.",
        missing: "No video has arrived yet. Please choose the file again.",
      });
      return this.markFileReady(p, contentId, key, v.sizeBytes, v.key);
    }

    // Bounded read (F13's sibling): never more than the ceiling plus one byte.
    const bytes = await this.storage.download(key, MAX_MATERIAL_BYTES);
    if (!bytes) throw new BadRequestException("No file has arrived yet. Please choose the PDF again.");
    if (bytes.length > MAX_MATERIAL_BYTES) {
      const size = (await this.storage.head(key, 1))?.size ?? bytes.length;
      throw new BadRequestException(
        `That file is ${(size / 1024 / 1024).toFixed(1)} MB. The limit is ${MAX_MATERIAL_BYTES / 1024 / 1024} MB.`,
      );
    }
    if (sniffUploadType(bytes) !== "application/pdf") {
      throw new BadRequestException("That file is not a PDF. Pupils can only open a PDF in the browser.");
    }

    // The bytes just checked, out of the upload link's reach (F73): the PDF a
    // pupil opens — inline — is the one that was looked at.
    const sealed = await sealUpload(this.storage, key, bytes, "application/pdf");
    return this.markFileReady(p, contentId, key, bytes.length, sealed);
  }

  /** The file is checked: mark it ready, record its size, cross the upload off
   *  the pending list — in one transaction. The key must still be the item's
   *  (a second upload started meanwhile replaces it). */
  private markFileReady(
    p: Principal,
    contentId: string,
    key: string,
    sizeBytes: number,
    // Where the checked bytes now live — the sealed copy, or `key` itself for a
    // video. Asked for, not defaulted: the pending row and the item's own claim
    // are both on `key`, and only the stored file moves.
    storedKey: string,
  ): Promise<LmsContentDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, row.classId);
      if (row.fileKey !== key) throw new ConflictException("A newer upload was started for this item — confirm that one.");
      // THE SAME LOCK AS THE PRESIGN (F41). A file attached once the item is in
      // review, or after it is PUBLISHED, reaches pupils under the approvers'
      // names without either of them having seen it. Re-asked here, inside the
      // write, because the presign's check was minutes ago.
      if (row.status !== "DRAFT" && row.status !== "REVISION_REQUESTED") {
        throw new ConflictException("This item has been submitted for approval, so its file can no longer change. Ask for it back for revision to attach a new one.");
      }
      const updated = (await tx.lmsContent.update({
        where: { id: contentId },
        data: { fileUploaded: true, fileSizeBytes: sizeBytes, fileKey: storedKey },
      })) as ContentRow;
      await clearPendingUpload(tx, key);
      await this.log(tx, p, "lms.content.upload.confirm", contentId, { sizeBytes });
      return this.toDto(updated, true, await this.nameOf(tx, updated.authorId));
    });
  }

  /**
   * Play an UPLOADED lesson video — a signed, short-lived link, issued only to
   * someone who may read the item (staff of the class, including the head
   * teacher and principal reviewing it; pupils and guardians once PUBLISHED,
   * and a pupil only for a subject they take). Every play is audited. From the
   * recordings CDN when configured, else an inline presigned S3 URL.
   */
  async videoUrl(p: Principal, contentId: string): Promise<LmsPresignDto> {
    const key = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertCanRead(tx, p, row);
      const isUpload = row.type === "VIDEO" && (row.body as { provider?: string } | null)?.provider === "UPLOAD";
      if (!isUpload || !row.fileKey || !row.fileUploaded) throw new NotFoundException("No video available");
      await this.log(tx, p, "lms.content.video.play", contentId);
      return row.fileKey;
    });
    const cdn = cdnConfig();
    if (cdn) return { url: signCdnUrl(cdn, key, RECORDING_URL_TTL_SECONDS), expiresInSeconds: RECORDING_URL_TTL_SECONDS };
    return this.storage.presignDownload({ key, inline: "video/mp4" });
  }

  async downloadUrl(p: Principal, contentId: string): Promise<LmsPresignDto> {
    const file = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertCanRead(tx, p, row);
      if (row.type !== "MATERIAL" || !row.fileKey || !row.fileUploaded) {
        throw new NotFoundException("No file available");
      }
      await this.log(tx, p, "lms.content.download", contentId);
      return { key: row.fileKey, fileName: row.fileName ?? "material.pdf" };
    });
    // INLINE, because that is what the product says. Attaching one promises
    // "pupils can open it in the browser" in three places — the picker's
    // refusal, the helper text and the presign's own error — and the download
    // forced `attachment` + `application/octet-stream`, so every pupil got a
    // file saved to disk instead. A promise the product makes on the screen and
    // breaks on the click.
    //
    // Safe because `confirmUpload` established the bytes ARE a PDF, and the
    // served type is pinned to that rather than echoed from the upload's claim.
    // Naming the type here rather than passing a flag is what makes that
    // dependency impossible to lose: there is no way to ask for inline without
    // saying what the server vouches for.
    return this.storage.presignDownload({
      key: file.key,
      filename: file.fileName,
      inline: "application/pdf",
    });
  }

  // --- approval workflow ----------------------------------------------------
  private async approvalSummary(p: Principal, row: ContentRow): Promise<string> {
    const { klass, subject } = await this.db.runAsTenant(this.ctx(p), async (tx) => ({
      klass: (await tx.class.findFirst({ where: { id: row.classId }, select: { name: true } })) as { name: string } | null,
      subject: row.subjectId
        ? ((await tx.subject.findFirst({ where: { id: row.subjectId }, select: { name: true } })) as { name: string } | null)
        : null,
    }));
    const kind = row.type.replace(/_/g, " ").toLowerCase();
    const who = subject ? `pupils taking ${subject.name}` : "the whole class";
    return `A ${kind} for ${klass?.name ?? "a class"} — visible to ${who} once published`;
  }

  /** Author submits content for principal approval (creates/advances a workflow). */
  async submitForApproval(p: Principal, contentId: string): Promise<LmsContentDto> {
    // 1) validate + capture (own tx)
    const row = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const r = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, r.classId);
      if (r.status !== "DRAFT" && r.status !== "REVISION_REQUESTED") {
        throw new ConflictException("Only draft / revision-requested content can be submitted");
      }
      // NOTHING TO APPROVE YET. An uploaded-video item whose file has not
      // arrived (or a material whose PDF has not) would put an empty item in
      // front of the head teacher and principal — and, once approved, in front
      // of pupils as a lesson with nothing in it.
      const awaitsFile =
        r.type === "VIDEO" && (r.body as { provider?: string } | null)?.provider === "UPLOAD";
      if (awaitsFile && !r.fileUploaded) {
        throw new ConflictException("Upload the video first — there is nothing for the approvers to watch yet.");
      }
      // A MATERIAL whose PDF upload was STARTED but never confirmed (F41). The
      // comment above always said "or a material whose PDF has not", and only
      // the video was checked — so an item went to review with a pending file,
      // and the file could be confirmed after approval, never seen by anyone.
      if (r.type === "MATERIAL" && r.fileKey && !r.fileUploaded) {
        throw new ConflictException("Finish uploading the PDF first — choose it again if the upload was interrupted. The approvers need to see the file they are approving.");
      }
      return r;
    });

    // 2) drive the workflow engine OUTSIDE the LMS tx (no nested transactions)
    let requestId = row.approvalRequestId;
    if (!requestId) {
      const req = await this.workflow.createRequest(p, {
        type: "LMS_CONTENT_PUBLISH",
        title: `Publish: ${row.title}`,
        payload: {
          contentId,
          classId: row.classId,
          contentType: row.type,
          // What the approver is deciding, in a line: a title alone does not
          // say which class, or whether it reaches everyone or one subject.
          summary: await this.approvalSummary(p, row),
        },
        // Head teacher, then principal — the same two pairs of eyes a grade
        // gets. Without a chain this was legacy single-stage, so one reviewer
        // could put a lesson in front of a class on their own.
        stages: LMS_CONTENT_PUBLISH_CHAIN,
      });
      requestId = (req as { id: string }).id;
    }
    await this.workflow.submit(p, requestId);

    // 3) reflect on the content row
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const updated = (await tx.lmsContent.update({
        where: { id: contentId },
        data: { approvalRequestId: requestId, status: "PENDING_APPROVAL" },
      })) as ContentRow;
      await this.log(tx, p, "lms.content.submit", contentId, { requestId });
      return this.toDto(updated, true, await this.nameOf(tx, updated.authorId));
    });
  }

  /** Principal reviews submitted content (APPROVE -> PUBLISHED, etc.). */
  async review(
    p: Principal,
    contentId: string,
    action: Extract<WorkflowAction, "APPROVE" | "REJECT" | "REQUEST_REVISION">,
    comments?: string,
  ): Promise<LmsContentDto> {
    const row = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const r = await this.requireContent(tx, contentId);
      if (!r.approvalRequestId) throw new ConflictException("Content has not been submitted");
      if (r.status !== "PENDING_APPROVAL") throw new ConflictException("Content is not pending approval");
      return r;
    });

    // Drive the engine (enforces separation of duties: approver != author).
    const decided = (await this.workflow.review(p, row.approvalRequestId!, action, comments)) as {
      state?: string;
    };

    // The content follows the WORKFLOW'S state, not the action.
    //
    // This used to publish on any APPROVE, which was correct only while the
    // chain was single-stage — the moment publishing became head teacher AND
    // principal, the first approver's click still published, and the second
    // stage was decorative on this path. An approval that merely ADVANCES the
    // chain leaves the content pending, exactly as the workflow says it is.
    const approved = decided?.state === "APPROVED";
    const status: LmsContentStatus =
      action === "APPROVE"
        ? approved
          ? "PUBLISHED"
          : "PENDING_APPROVAL"
        : action === "REJECT"
          ? "REJECTED"
          : "REVISION_REQUESTED";
    const { dto, recipients } = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      // A SCHEDULED item is published now and RELEASED later: nobody is told
      // until it is there to find. The sweep sends that notice at publishAt;
      // one released at approval is told now and marked, so the sweep never
      // tells them twice.
      const now = new Date();
      const releasedNow = status === "PUBLISHED" && isReleased(row, now);
      const updated = (await tx.lmsContent.update({
        where: { id: contentId },
        data: { status, ...(releasedNow ? { releaseNotifiedAt: now } : {}) },
      })) as ContentRow;
      await this.log(tx, p, "lms.content.review", contentId, {
        action,
        status,
        ...(status === "PUBLISHED" && !releasedNow ? { scheduledFor: row.publishAt } : {}),
      });
      // On publish, resolve the audience (enrolled students + their guardians)
      // inside the tenant tx; the actual enqueue happens best-effort post-commit.
      const recipients = releasedNow ? await this.contentAudience(tx, updated) : [];
      return { dto: this.toDto(updated, true, await this.nameOf(tx, updated.authorId)), recipients };
    });

    if (recipients.length > 0) await this.notifyPublished(p, dto, recipients);
    return dto;
  }

  /**
   * Who is told that content went live: the pupils who can SEE it, and their
   * guardians.
   *
   * Untagged content is for the whole class. Tagged content reaches only the
   * pupils who take that subject (`offeredSubjectsByStudent`, the rule the
   * pupil's own list applies) — and a guardian only through a child who can
   * see it, so a parent is not told about a lesson their child will not find.
   */
  private async contentAudience(
    tx: TenantTx,
    row: { classId: string; subjectId: string | null; audienceStudentIds: string[] },
    opts: { onlyStudentIds?: string[]; guardians?: boolean } = {},
  ): Promise<string[]> {
    const studentIds = await this.contentPupils(tx, row, opts.onlyStudentIds);
    const recipients = new Set<string>(studentIds);
    if (studentIds.length > 0 && opts.guardians !== false) {
      const links = await tx.parentChild.findMany({
        where: { studentId: { in: studentIds } },
        select: { parentId: true },
      });
      for (const l of links) recipients.add(l.parentId);
    }
    return [...recipients];
  }

  /**
   * The PUPILS an item is for: on the class's roll, set for them (an empty
   * audience = everyone), and taking its subject. The publish notice, the
   * reminders, progress and the gradebook all ask this, so "who is told",
   * "who is chased" and "who is counted" are one answer.
   */
  private async contentPupils(
    tx: TenantTx,
    row: { classId: string; subjectId: string | null; audienceStudentIds: string[] },
    onlyStudentIds?: string[],
  ): Promise<string[]> {
    const subjectId = row.subjectId;
    const enrolled = await tx.enrollment.findMany({ where: { status: "ACTIVE", classId: row.classId }, select: { studentId: true } });
    let studentIds = audienceOf(row, [...new Set(enrolled.map((e: { studentId: string }) => e.studentId))]);
    if (onlyStudentIds) {
      const only = new Set(onlyStudentIds);
      studentIds = studentIds.filter((id) => only.has(id));
    }
    if (subjectId) {
      const offered = await this.offeredSubjectsByStudent(tx, studentIds);
      studentIds = studentIds.filter((id) => !offered.has(id) || offered.get(id)!.has(subjectId));
    }
    return studentIds;
  }

  /** Best-effort: alert each recipient that new content was published. */
  private async notifyPublished(p: Principal, dto: LmsContentDto, recipients: string[]): Promise<void> {
    // NOT "ANNOUNCEMENT". The preferences screen has offered a separate "New
    // lessons & materials" switch all along, keyed on this type — and nothing
    // emitted it, so the only way a parent could silence new-lesson alerts was
    // to silence every school announcement as well. A checkbox that governs
    // nothing is worse than one that is missing. One sender (`enqueueAll`) for
    // this and the scheduled notices, so they cannot drift apart.
    await this.enqueueAll(p, recipients, {
      type: "LMS_CONTENT_PUBLISH",
      title: "New learning content",
      body: `"${dto.title}" is now available in your class.`,
      data: { contentId: dto.id, classId: dto.classId, contentType: dto.type },
    });
  }

  // ---------------------------------------------------------------------------
  // Scheduled notices — called by LmsReminderService, one item at a time, each
  // inside that item's OWN school (RLS confines every read below to it). The
  // audience is the same `contentPupils` the publish notice uses, so "who is
  // told it is out", "who is chased" and "who it counts for" cannot diverge.
  //
  // CLAIM, THEN SEND. Each notice is claimed by setting its marker only where
  // it is still null: a second sweep (or a retry) finds nothing to claim and
  // tells nobody twice — and claiming is also what moves the item OUT of the
  // sweep's predicate, so a capped run works through the backlog rather than
  // re-reading the same rows for ever.
  // ---------------------------------------------------------------------------

  private systemPrincipal(schoolId: string): Principal {
    return { schoolId, userId: SYSTEM_ACTOR_ID, roles: [], permissions: [] };
  }

  /** "Now available" for a scheduled release that has been reached. */
  async sendReleaseNotice(schoolId: string, contentId: string): Promise<{ claimed: boolean; told: number; failed: number }> {
    const sys = this.systemPrincipal(schoolId);
    const claim = await this.db.runAsTenant(this.ctx(sys), async (tx) => {
      const now = new Date();
      const won = await tx.lmsContent.updateMany({
        where: { id: contentId, status: "PUBLISHED", releaseNotifiedAt: null, publishAt: { lte: now } },
        data: { releaseNotifiedAt: now },
      });
      if (won.count === 0) return null;
      const row = await this.requireContent(tx, contentId);
      return { row, recipients: await this.contentAudience(tx, row) };
    });
    if (!claim) return { claimed: false, told: 0, failed: 0 };
    const sent = await this.enqueueAll(sys, claim.recipients, {
      type: "LMS_CONTENT_PUBLISH",
      title: "New learning content",
      body: `"${claim.row.title}" is now available in your class.`,
      data: { contentId, classId: claim.row.classId, contentType: claim.row.type },
    });
    return { claimed: true, ...sent };
  }

  /**
   * A deadline nudge. DUE_SOON goes to each pupil who has not yet done the
   * work; OVERDUE goes to them AND their guardians, in words that say whether
   * the work can still be handed in.
   */
  async sendDueReminder(
    schoolId: string,
    contentId: string,
    kind: "DUE_SOON" | "OVERDUE",
  ): Promise<{ claimed: boolean; told: number; failed: number; outstanding: number }> {
    const sys = this.systemPrincipal(schoolId);
    const marker = kind === "DUE_SOON" ? "dueSoonNotifiedAt" : "overdueNotifiedAt";
    const claim = await this.db.runAsTenant(this.ctx(sys), async (tx) => {
      const now = new Date();
      const won = await tx.lmsContent.updateMany({
        where: {
          AND: [
            { id: contentId, status: "PUBLISHED", type: { in: ["ASSIGNMENT", "QUIZ"] }, [marker]: null, dueAt: { not: null } },
            releasedWhere(now),
          ],
        },
        data: { [marker]: now },
      });
      if (won.count === 0) return null;
      const row = await this.requireContent(tx, contentId);
      const pupils = await this.contentPupils(tx, row);
      const done = new Set(
        row.type === "QUIZ"
          ? ((await tx.quizAttempt.findMany({ where: { contentId, studentId: { in: pupils } }, select: { studentId: true } })) as Array<{ studentId: string }>).map((x) => x.studentId)
          : ((await tx.lmsSubmission.findMany({ where: { contentId, studentId: { in: pupils } }, select: { studentId: true } })) as Array<{ studentId: string }>).map((x) => x.studentId),
      );
      const outstanding = pupils.filter((id) => !done.has(id));
      const guardians =
        kind === "OVERDUE" && outstanding.length
          ? ((await tx.parentChild.findMany({ where: { studentId: { in: outstanding } }, select: { parentId: true, studentId: true } })) as Array<{ parentId: string; studentId: string }>)
          : [];
      const names = await this.nameMap(tx, outstanding);
      return { row, outstanding, guardians, names };
    });
    if (!claim) return { claimed: false, told: 0, failed: 0, outstanding: 0 };
    const { row, outstanding, guardians, names } = claim;
    const what = row.type === "QUIZ" ? "quiz" : "assignment";
    const allowLate = row.type === "ASSIGNMENT" && (row.body as { allowLate?: boolean } | null)?.allowLate === true;
    const data = { contentId, classId: row.classId, contentType: row.type };

    let told = 0;
    let failed = 0;
    const pupilBody =
      kind === "DUE_SOON"
        ? `"${row.title}" is due within the next day and you have not handed it in yet.`
        : row.type === "QUIZ"
          ? `The quiz "${row.title}" has closed and you did not attempt it.`
          : allowLate
            ? `"${row.title}" is past its deadline. It can still be handed in late, though late work may lose marks.`
            : `"${row.title}" is past its deadline and this ${what} does not accept late work. Speak to your teacher.`;
    const r1 = await this.enqueueAll(sys, outstanding, {
      type: kind === "DUE_SOON" ? "LMS_DUE_SOON" : "LMS_OVERDUE",
      title: kind === "DUE_SOON" ? `Due soon: ${row.title}` : `Overdue: ${row.title}`,
      body: pupilBody,
      data,
    });
    told += r1.told;
    failed += r1.failed;
    // ONE message per guardian per child — naming the child, because a parent
    // of two cannot act on "your child has not handed something in".
    for (const g of guardians) {
      const child = names.get(g.studentId) ?? "Your child";
      const r = await this.enqueueAll(sys, [g.parentId], {
        // A guardian is only ever sent the OVERDUE notice.
        type: "LMS_OVERDUE",
        title: `${child}: ${row.title} is overdue`,
        body:
          row.type === "QUIZ"
            ? `${child} did not attempt the quiz "${row.title}" before it closed.`
            : allowLate
              ? `${child} has not handed in "${row.title}", which was due. It can still be handed in late, though late work may lose marks.`
              : `${child} has not handed in "${row.title}", which was due, and this ${what} does not accept late work.`,
        data: { ...data, studentId: g.studentId },
      });
      told += r.told;
      failed += r.failed;
    }
    return { claimed: true, told, failed, outstanding: outstanding.length };
  }

  /** Enqueue one message per recipient; COUNT what was enqueued and what was
   *  not — a counter must count what was delivered, not what was iterated. */
  private async enqueueAll(
    p: Principal,
    recipients: string[],
    msg: { type: NotificationTypeValue; title: string; body: string; data: Record<string, unknown> },
  ): Promise<{ told: number; failed: number }> {
    let told = 0;
    let failed = 0;
    for (const recipientId of recipients) {
      try {
        await this.notifications.enqueue(this.ctx(p), { recipientId, ...msg });
        told += 1;
      } catch (err) {
        failed += 1;
        this.logger.error(`LMS notice failed for ${recipientId}: ${String(err)}`);
      }
    }
    return { told, failed };
  }

  /** The calling student's own quiz result (re-graded server-side), or null. */
  async myQuizResult(p: Principal, contentId: string): Promise<QuizAttemptResultDto | null> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      if (row.type !== "QUIZ") throw new BadRequestException("Not a quiz");
      await this.assertCanRead(tx, p, row);
      const quiz = (row.body as unknown as { quiz?: QuizDefDto }).quiz;
      if (!quiz) return null;
      const attempts = await tx.quizAttempt.findMany({
        where: { contentId, studentId: p.userId },
        orderBy: { attemptNo: "asc" },
        select: { answers: true, score: true, total: true, attemptNo: true, status: true },
      });
      if (attempts.length === 0) return null;
      const maxAttempts = quiz.maxAttempts && quiz.maxAttempts > 0 ? Math.floor(quiz.maxAttempts) : 1;
      // BEST (default) returns the highest-scoring attempt; LATEST the most recent.
      const chosen =
        quiz.scoring === "LATEST"
          ? attempts[attempts.length - 1]
          : attempts.reduce((a: (typeof attempts)[number], b: (typeof attempts)[number]) => (b.score > a.score ? b : a));
      // Objective correctness for display; the STORED score/total reflect any manual marks.
      const auto = gradeQuiz(this.pickForStudent(quiz, p.userId, contentId), (chosen.answers ?? {}) as Record<string, string>);
      return {
        score: chosen.score,
        total: chosen.total,
        correct: auto.correct,
        attemptsUsed: attempts.length,
        maxAttempts,
        pendingManual: chosen.status === "PENDING_MANUAL",
      };
    });
  }

  /**
   * The subjects this PUPIL offers this term, or null meaning "do not narrow".
   *
   * Class enrolment is not the same thing as offering a subject. Once pupils
   * choose subjects, a Physics handout tagged to the class was shown to every
   * pupil in it — including those who never took Physics. That is clutter on
   * the one screen a pupil is supposed to be able to scan, and it makes "what
   * do I have to read?" a question they answer wrongly.
   *
   * FAILS OPEN, deliberately, in three cases: no current term, no approved
   * selection, or an approved selection naming nothing. A school that does not
   * use subject selection at all must be completely unaffected — narrowing on
   * absent data would hide every tagged material from every pupil, which is a
   * far worse failure than showing one handout too many.
   *
   * Two indexed reads: Term.isCurrent, then the UNIQUE (termId, studentId).
   */
  private async offeredSubjectIds(tx: TenantTx, studentId: string): Promise<Set<string> | null> {
    return (await this.offeredSubjectsByStudent(tx, [studentId])).get(studentId) ?? null;
  }

  /**
   * The same rule for MANY pupils at once — two queries for a whole class, not
   * two per pupil. `offeredSubjectIds` calls this, so the rule that decides
   * what a pupil SEES and the rule that decides who is TOLD about it are one
   * rule: the publish alert used to go to every pupil in the class, and a pupil
   * who does not take Physics was told a Physics lesson was "now available in
   * your class" and then could not find it.
   *
   * A pupil missing from the map is fail-open (no current term, no approved
   * selection, or an empty one) — they see everything, exactly as above.
   */
  private async offeredSubjectsByStudent(tx: TenantTx, studentIds: string[]): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (studentIds.length === 0) return out;
    const term = (await tx.term.findFirst({
      where: { isCurrent: true },
      select: { id: true },
    })) as { id: string } | null;
    if (!term) return out;

    const selections = (await tx.subjectSelection.findMany({
      where: { termId: term.id, studentId: { in: studentIds }, status: "APPROVED" },
      select: { studentId: true, subjectIds: true },
    })) as Array<{ studentId: string; subjectIds: unknown }>;
    for (const sel of selections) {
      const ids = Array.isArray(sel.subjectIds)
        ? (sel.subjectIds as unknown[]).filter((x): x is string => typeof x === "string")
        : [];
      if (ids.length > 0) out.set(sel.studentId, new Set(ids));
    }
    return out;
  }

  /**
   * THE ONE PLACE THAT DECIDES WHETHER A LIST NARROWS TO A PUPIL'S SUBJECTS.
   *
   * Three readers of this rule were written within one change of each other and
   * all three spelt the condition differently — `p.roles.includes("student")`
   * on the class content list, a bare `!staff` on the per-class live list, and
   * `!schoolWide && taught.length === 0` on the diary. They agree today only
   * because a guardian has no selection of their own and so falls out of the
   * narrowing by accident rather than by rule. That is the shape this repo
   * keeps recording: one rule, several spellings, right until one is edited.
   *
   * WHO IT APPLIES TO: a PUPIL reading a list that is not theirs to author.
   * Not a teacher — they see every subject in a class they teach. Not a
   * guardian: inferring a guardian's subjects from a child would pick the wrong
   * child for a parent with two in the class, and would narrow a parent's view
   * by data that is not about them.
   *
   * Content is visible if it is UNTAGGED (general class material — notices,
   * timetables, anything not owned by one subject) or tagged with a subject the
   * pupil offers. Untagged must always pass, or turning this on would hide
   * every existing row: subjectId was optional long before this filter existed.
   *
   * `narrowed` is the fact the SCREEN needs and had no way to ask for: `null`
   * when the rule does not apply to this reader, `false` when it applies and
   * nothing narrowed (no current term, or no approved selection), `true` when
   * the list really is this pupil's own subjects. A pupil seeing every subject
   * cannot otherwise tell "you take them all" from "nobody has approved your
   * choices yet", and those call for different actions from them. Reporting
   * the fail-open is what stops it being silent.
   */
  private async narrowToOfferedSubjects(
    tx: TenantTx,
    p: Principal,
    staff: boolean,
  ): Promise<{ where: Record<string, unknown>; offered: Set<string> | null; narrowed: boolean | null }> {
    if (staff || !p.roles.includes("student")) return { where: {}, offered: null, narrowed: null };
    const offered = await this.offeredSubjectIds(tx, p.userId);
    if (!offered) return { where: {}, offered: null, narrowed: false };
    return {
      where: { OR: [{ subjectId: null }, { subjectId: { in: [...offered] } }] },
      // The SET, for the by-id door. A list hides a row; reading one by id has
      // to refuse it, and the two must not be able to disagree about which
      // rows those are — so both come from this one call rather than from a
      // `where` here and a hand-rolled membership test over there.
      offered,
      narrowed: true,
    };
  }

  /**
   * A PUPIL MAY ONLY REACH A SUBJECT THEY OFFER — the by-id half of the rule.
   *
   * Hiding a row from a list while still serving it by id makes the filter
   * cosmetic for anyone holding a link, so every door that hands over one
   * subject-tagged thing asks this: the content item and its file, the live
   * class's JOIN URL, and the recording of that lesson. The live doors were
   * the ones missing it — narrowing the panel stopped a pupil SEEING the
   * Physics lesson and left them able to join it by id.
   *
   * 404, not 403, like its neighbours: a refusal must not confirm what it
   * hides. Untagged passes, and staff never reach here.
   */
  private async assertOffersSubject(
    tx: TenantTx,
    p: Principal,
    subjectId: string | null,
    notFound: string,
  ): Promise<void> {
    if (!subjectId) return;
    const { offered } = await this.narrowToOfferedSubjects(tx, p, false);
    if (offered && !offered.has(subjectId)) throw new NotFoundException(notFound);
  }

  // --- reads (relationship + approval scoped) -------------------------------
  /**
   * A class's content, optionally narrowed by type or status.
   *
   * This used to run TWO unbounded queries for a staff viewer: one fetching every
   * content row in the class purely to feed reconcile(), then another fetching
   * everything again for the list. Neither had a `take`, so both grew for the whole
   * academic year — a class with a term of lessons, quizzes, assignments and forums
   * paid for its entire history on every page load, twice.
   *
   * Now it is ONE bounded read, and reconcile works from that same set. The safety
   * net still fires for anything pending on the page you are actually looking at,
   * which is what it was for: the inbox approval already updates the row, and this
   * only catches a row whose update was missed.
   */
  async listContent(
    p: Principal,
    classId: string,
    filter: { type?: string; status?: string } = {},
  ): Promise<LmsContentDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const staff = await this.canSeeAll(tx, p, classId);
      const viewer = staff ? null : await this.viewerOf(tx, p, classId);

      const where: Record<string, unknown> = { classId };
      // Students and parents see PUBLISHED only — a status filter must never be able
      // to widen that, so the caller's value is applied only for staff.
      if (!staff) where.status = "PUBLISHED";
      else if (filter.status) where.status = filter.status;
      if (filter.type) where.type = filter.type;

      // Narrow to subjects this pupil actually offers — the shared rule, which
      // decides for itself whom it applies to — and, for a pupil or guardian,
      // to what is RELEASED and SET FOR THEM (the rule `assertCanRead` applies
      // by id, so the list and the item cannot disagree). AND-ed, because each
      // is its own OR and a merged object would let one overwrite another.
      const and: Record<string, unknown>[] = [(await this.narrowToOfferedSubjects(tx, p, staff)).where];
      if (viewer && viewer.kind !== "wide") {
        and.push(releasedWhere(new Date()), audienceWhere(viewer.kind === "pupil" ? [viewer.studentId] : viewer.childIds));
      }
      where.AND = and;

      const rows = (await tx.lmsContent.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take: CONTENT_PAGE_MAX,
      })) as ContentRow[];

      // Reconcile from the rows we already have rather than re-reading the class.
      if (staff) await this.reconcile(tx, rows);

      const names = await this.nameMap(tx, rows.map((r) => r.authorId));
      const done = staff ? new Set<string>() : await this.completedSet(tx, p.userId, rows.map((r) => r.id));
      const viewerId = staff ? undefined : p.userId;
      // Locked items are LISTED with the reason — a pupil needs to see what is
      // coming and what to finish first; only opening one is refused.
      const locks = viewer?.kind === "pupil" ? await this.locksForPupil(tx, viewer.studentId, rows) : new Map<string, string>();
      return rows.map((r) =>
        this.toDto(r, staff, names.get(r.authorId) ?? "User", done.has(r.id), viewerId, locks.get(r.id) ?? null),
      );
    });
  }

  /**
   * Everything published to a student, across every class they are enrolled in,
   * with what they have not finished first.
   *
   * A student previously had to go Classes -> pick a class -> content, per class, to
   * find out what was new. Nothing aggregated it, so the question "what do I still
   * have to do?" had no answer anywhere in the product — which is the question the
   * whole module exists to serve.
   *
   * PUBLISHED only, and scoped to their own enrolments: this is one query over their
   * classes, not a widened read. Parents are deliberately not served here — they get
   * their child's classes through the existing per-class view, and a parent to-do
   * list would imply the parent owes the work.
   */
  async myLearning(p: Principal): Promise<MyLearningDto> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      // CURRENT classes only. This read had no status filter, so a pupil's
      // to-do list carried every class they had EVER been in — last year's
      // work listed as "not yet completed", each item linking to a class page
      // that (rightly) requires an ACTIVE enrolment and refused them.
      const enrolled = (await tx.enrollment.findMany({
        where: { studentId: p.userId, status: "ACTIVE" },
        select: { classId: true, enrolledAt: true },
      })) as Array<{ classId: string; enrolledAt: Date }>;
      const classIds = [...new Set(enrolled.map((e) => e.classId))];

      // The SAME subject narrowing as the per-class list. This feed is the one a
      // pupil actually opens, so leaving it out would route every hidden item
      // straight back to them and make the filter cosmetic.
      const narrowing = await this.narrowToOfferedSubjects(tx, p, false);
      if (classIds.length === 0) return { outstanding: 0, total: 0, items: [], narrowed: narrowing.narrowed };
      // ONE predicate for what a pupil can see (`pupilVisibleWhere`): published,
      // released, set for them, their subjects.
      const where = { AND: [this.tenureWhere(enrolled), await this.pupilVisibleWhere(tx, p.userId, new Date())] };

      const rows = (await tx.lmsContent.findMany({
        where,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: MY_LEARNING_MAX,
      })) as ContentRow[];
      if (rows.length === 0) return { outstanding: 0, total: 0, items: [], narrowed: narrowing.narrowed };

      // THE COUNT IS OVER EVERYTHING, NOT THE PAGE. `outstanding` was the
      // unfinished share of the 400 newest, so an old unfinished assignment
      // fell out of the number the page leads with. A pupil's completions are
      // bounded by what they have done (hundreds a year), so reading their ids
      // is cheap; both counts then run over the same `where` as the list.
      //
      // DONE IS ONE RULE (`doneFor`): a quiz when attempted, an assignment when
      // handed in, anything else when marked complete — the rule the unlock
      // order and the guardian's view use. This counted "ticked complete" only,
      // so a pupil who had handed in every assignment saw them all as still to
      // do while their parent saw "handed in".
      const since = new Date(Math.min(...enrolled.map((e) => e.enrolledAt.getTime())) - PREPARED_AHEAD_MAX_MS);
      const done = await this.doneFor(tx, p.userId, since);
      const [total, completedTotal] = await Promise.all([
        rows.length < MY_LEARNING_MAX ? Promise.resolve(rows.length) : tx.lmsContent.count({ where }),
        tx.lmsContent.count({ where: { AND: [where, done.where] } }),
      ]);

      const classes = (await tx.class.findMany({ where: { id: { in: classIds } }, select: { id: true, name: true } })) as Array<{
        id: string;
        name: string;
      }>;
      const classById = new Map(classes.map((c) => [c.id, c.name]));

      const locks = await this.locksForPupil(tx, p.userId, rows);
      const items = rows.map((r) => ({
        id: r.id,
        classId: r.classId,
        className: classById.get(r.classId) ?? "—",
        type: r.type as LmsContentType,
        title: r.title,
        completed: done.has(r),
        createdAt: r.createdAt.toISOString(),
        dueAt: r.dueAt ? r.dueAt.toISOString() : null,
        locked: locks.get(r.id) ?? null,
      }));
      // Unfinished first, then newest. A to-do list that buries the to-dos under
      // things you already did is just an archive.
      items.sort((a, b) => Number(a.completed) - Number(b.completed) || b.createdAt.localeCompare(a.createdAt));

      return { outstanding: total - completedTotal, total, items, narrowed: narrowing.narrowed };
    });
  }

  /** The subject rule's verdict for this reader — the same function every
   *  narrowed list applies, so the screen and the list cannot disagree. */
  async mySubjectScope(p: Principal): Promise<{ narrowed: boolean | null }> {
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => ({
      narrowed: (await this.narrowToOfferedSubjects(tx, p, false)).narrowed,
    }));
  }

  async getContent(p: Principal, contentId: string): Promise<LmsContentDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.reconcile(tx, [row]);
      const staff = await this.assertCanRead(tx, p, row);
      const completed = staff ? false : (await this.completedSet(tx, p.userId, [row.id])).has(row.id);
      const [klass, subject] = await Promise.all([
        tx.class.findFirst({ where: { id: row.classId }, select: { name: true } }) as Promise<{ name: string } | null>,
        row.subjectId
          ? (tx.subject.findFirst({ where: { id: row.subjectId }, select: { name: true } }) as Promise<{ name: string } | null>)
          : Promise.resolve(null),
      ]);
      return {
        ...this.toDto(row, staff, await this.nameOf(tx, row.authorId), completed, staff ? undefined : p.userId),
        context: { className: klass?.name ?? "—", subjectName: subject?.name ?? null },
      };
    });
  }

  /** The principal's approval queue: content awaiting review, school-wide. */
  async listPendingApprovals(p: Principal): Promise<LmsContentDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const pending = (await tx.lmsContent.findMany({
        where: { status: "PENDING_APPROVAL" },
        orderBy: { createdAt: "asc" },
      })) as ContentRow[];
      await this.reconcile(tx, pending); // drop any already-decided via the inbox
      const still = pending.filter((r) => r.status === "PENDING_APPROVAL");
      const names = await this.nameMap(tx, still.map((r) => r.authorId));
      // WHERE EACH ONE WAITS, AND WHETHER IT WAITS ON THE READER. This list is
      // every pending item in the school, read by the head teacher AND the
      // principal; it offered both of them Approve on every row, so the
      // principal was refused on anything still at the head teacher's stage
      // and the reverse. The rule is the engine's own, not a second copy.
      const reqs = (await tx.workflowRequest.findMany({
        where: { id: { in: still.map((r) => r.approvalRequestId).filter((x): x is string => !!x) } },
        select: { id: true, state: true, initiatorId: true, currentStage: true, stages: true, approvals: true },
      })) as Array<{
        id: string;
        state: string;
        initiatorId: string;
        currentStage: number;
        stages: unknown;
        approvals: unknown;
      }>;
      const reqById = new Map(reqs.map((r) => [r.id, r]));
      return still.map((r) => {
        const dto = this.toDto(r, true, names.get(r.authorId) ?? "User");
        const req = r.approvalRequestId ? reqById.get(r.approvalRequestId) : undefined;
        if (!req) return { ...dto, approval: { stage: null, awaitingMe: false, final: false } };
        const stages = (Array.isArray(req.stages) ? req.stages : []) as WorkflowStage[];
        return {
          ...dto,
          approval: {
            stage: stages[req.currentStage]?.label ?? null,
            awaitingMe: canDecideWorkflowNow(
              {
                state: req.state,
                initiatorId: req.initiatorId,
                currentStage: req.currentStage,
                stages,
                approvals: (Array.isArray(req.approvals) ? req.approvals : []) as RecordedApproval[],
              },
              { userId: p.userId, permissions: p.permissions },
            ),
            final: stages.length === 0 || req.currentStage >= stages.length - 1,
          },
        };
      });
    });
  }

  // --- quiz attempt (enrolled student, one attempt, auto-graded) ------------
  async attemptQuiz(
    p: Principal,
    contentId: string,
    answers: Record<string, string>,
  ): Promise<QuizAttemptResultDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      if (row.type !== "QUIZ") throw new BadRequestException("Not a quiz");
      // THE SAME RULE AS OPENING IT — released, set for this pupil, a subject
      // they take, and unlocked — then a PUPIL, not a guardian or a teacher.
      await this.assertCanRead(tx, p, row);
      if (row.status !== "PUBLISHED") throw new ConflictException("Quiz is not published");
      await this.assertEnrolledOrGuardian(tx, p, row.classId, { studentOnly: true });
      const quiz = (row.body as unknown as { quiz?: QuizDefDto }).quiz;
      if (!quiz) throw new ConflictException("Quiz has no questions");
      // availability window
      const now = Date.now();
      if (quiz.opensAt && now < new Date(quiz.opensAt).getTime()) throw new ConflictException("This quiz isn't open yet");
      if (quiz.closesAt && now > new Date(quiz.closesAt).getTime()) throw new ConflictException("This quiz has closed");
      // attempt cap
      const maxAttempts = quiz.maxAttempts && quiz.maxAttempts > 0 ? Math.floor(quiz.maxAttempts) : 1;
      const used = await tx.quizAttempt.count({ where: { contentId, studentId: p.userId } });
      if (used >= maxAttempts) throw new ConflictException("You have no attempts left for this quiz");
      // Grade over the student's deterministic question subset (question-bank).
      const picked = this.pickForStudent(quiz, p.userId, contentId);
      const result = gradeQuiz(picked, answers ?? {});
      const hasEssays = picked.questions.some((q) => q.type === "ESSAY");
      // THE COUNT IS THE MESSAGE; THE CONSTRAINT IS THE RULE.
      //
      // `used >= maxAttempts` above is a READ, and this is the write. At READ
      // COMMITTED two attempts submitted together both count the same number,
      // both pass the cap and both insert. Proven by interleaving these exact
      // statements in two sessions: a pupil finished with TWO attempts on a
      // one-attempt quiz, both numbered 1 — so the cap was evaded AND the
      // attempt history showed "attempt 1" twice to whoever marked it.
      //
      // (Eight concurrent HTTP attempts did NOT reproduce it; the window is
      // narrow. That is a reason to close it cheaply, not a reason to call it
      // safe — the same conclusion the library return reached.)
      //
      // `@@unique([contentId, studentId, attemptNo])` (migration
      // 20260910000000) is the enforcement. The loser is told exactly what the
      // cap guard says, because a guard and the race behind it must answer with
      // the SAME status — otherwise the race is observable as a different
      // outcome.
      await tx.quizAttempt
        .create({
          data: {
            schoolId: p.schoolId,
            contentId,
            studentId: p.userId,
            answers: (answers ?? {}) as Prisma.InputJsonValue,
            score: result.score, // auto (objective) score; essays add on manual marking
            total: result.total,
            attemptNo: used + 1,
            status: hasEssays ? "PENDING_MANUAL" : "GRADED",
          },
        })
        .catch((e) => {
          if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
            throw new ConflictException("You have no attempts left for this quiz");
          }
          throw e;
        });
      await this.emitStatement(tx, p, {
        // "passed"/"failed" once auto-graded (≥50%); "attempted" while essays await marking.
        verb: hasEssays ? "attempted" : result.score / Math.max(1, result.total) >= 0.5 ? "passed" : "failed",
        objectId: `quiz:${contentId}`,
        objectName: row.title,
        classId: row.classId,
        result: { score: result.score, max: result.total, success: hasEssays ? null : result.score / Math.max(1, result.total) >= 0.5, completion: !hasEssays },
      });
      await this.log(tx, p, "lms.quiz.attempt", contentId, { score: result.score, total: result.total, attemptNo: used + 1 });
      return { ...result, attemptsUsed: used + 1, maxAttempts, pendingManual: hasEssays };
    });
  }

  // --- essay grading (teacher marks the essay questions in each attempt) -----
  /** Build a grading DTO for one attempt (essays from the student's own subset). */
  private toAttemptGradeDto(
    a: { id: string; studentId: string; attemptNo: number; status: string; score: number; total: number; answers: Prisma.JsonValue; essayGrades: Prisma.JsonValue },
    quiz: QuizDefDto,
    contentId: string,
    studentName: string,
  ): QuizAttemptGradeDto {
    const picked = this.pickForStudent(quiz, a.studentId, contentId);
    const answers = (a.answers ?? {}) as Record<string, string>;
    const grades = (a.essayGrades ?? {}) as Record<string, number>;
    const auto = gradeQuiz(picked, answers);
    const essays = picked.questions
      .filter((q) => q.type === "ESSAY")
      .map((q) => ({
        questionId: q.id,
        prompt: q.prompt,
        answer: answers[q.id] ?? "",
        points: q.points && q.points > 0 ? q.points : 1,
        grade: grades[q.id] ?? null,
      }));
    return {
      attemptId: a.id,
      studentId: a.studentId,
      studentName,
      attemptNo: a.attemptNo,
      status: a.status === "PENDING_MANUAL" ? "PENDING_MANUAL" : "GRADED",
      autoScore: auto.score,
      score: a.score,
      total: a.total,
      essays,
    };
  }

  /** Teacher-of-class lists all attempts (with essays to mark). */
  async listQuizAttempts(p: Principal, contentId: string): Promise<QuizAttemptGradeDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      if (row.type !== "QUIZ") throw new BadRequestException("Not a quiz");
      await this.assertTeacherOfClass(tx, p, row.classId);
      // The SUBJECT's teacher (or school-wide), not any teacher of the room —
      // the narrow rule that decides who grades a subject (finding F27).
      if (!(await this.mayUseSubject(tx, p, row.classId, row.subjectId))) throw new NotFoundException("Content not found");
      const quiz = (row.body as unknown as { quiz?: QuizDefDto }).quiz;
      if (!quiz) return [];
      const attempts = await tx.quizAttempt.findMany({
        where: { contentId },
        orderBy: [{ studentId: "asc" }, { attemptNo: "asc" }],
      });
      const names = await this.nameMap(tx, attempts.map((a: { studentId: string }) => a.studentId));
      return attempts.map((a: Parameters<typeof this.toAttemptGradeDto>[0]) =>
        this.toAttemptGradeDto(a, quiz, contentId, names.get(a.studentId) ?? "Student"),
      );
    });
  }

  /** Teacher marks the essay questions of one attempt; recomputes the total. */
  async gradeQuizEssays(p: Principal, attemptId: string, grades: Record<string, number>): Promise<QuizAttemptGradeDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const a = await tx.quizAttempt.findFirst({ where: { id: attemptId } });
      if (!a) throw new NotFoundException("Attempt not found");
      const row = await this.requireContent(tx, a.contentId);
      await this.assertTeacherOfClass(tx, p, row.classId);
      // Graded by the SUBJECT's teacher (finding F27) — the same narrow rule the
      // gradebook push applies to the marks this produces.
      await this.assertMayUseSubject(tx, p, row.classId, row.subjectId, "grade work for");
      const quiz = (row.body as unknown as { quiz?: QuizDefDto }).quiz;
      if (!quiz) throw new ConflictException("Quiz has no questions");
      const picked = this.pickForStudent(quiz, a.studentId, a.contentId);
      const essayQs = picked.questions.filter((q) => q.type === "ESSAY");
      const finalGrades: Record<string, number> = {};
      let essaySum = 0;
      for (const q of essayQs) {
        const g = (grades ?? {})[q.id];
        if (g == null) continue; // ungraded essay → stays pending
        const max = q.points && q.points > 0 ? q.points : 1;
        const v = Math.floor(g);
        if (v < 0 || v > max) throw new BadRequestException(`Grade must be between 0 and ${max}`);
        finalGrades[q.id] = v;
        essaySum += v;
      }
      const auto = gradeQuiz(picked, (a.answers ?? {}) as Record<string, string>);
      const allGraded = essayQs.every((q) => finalGrades[q.id] != null);
      const updated = await tx.quizAttempt.update({
        where: { id: attemptId },
        data: {
          essayGrades: finalGrades as Prisma.InputJsonValue,
          score: auto.score + essaySum,
          status: allGraded ? "GRADED" : "PENDING_MANUAL",
        },
      });
      await this.log(tx, p, "lms.quiz.essay.grade", attemptId, { score: auto.score + essaySum });
      return this.toAttemptGradeDto(updated, quiz, a.contentId, await this.nameOf(tx, a.studentId));
    });
  }

  // --- progress / completion ------------------------------------------------
  /** An enrolled student marks a PUBLISHED item complete (idempotent). */
  async markComplete(p: Principal, contentId: string): Promise<{ completed: boolean }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertCanRead(tx, p, row);
      if (row.status !== "PUBLISHED") throw new ConflictException("Content is not published");
      await this.assertEnrolledOrGuardian(tx, p, row.classId, { studentOnly: true });
      await tx.lmsProgress.upsert({
        where: { contentId_studentId: { contentId, studentId: p.userId } },
        create: { schoolId: p.schoolId, contentId, studentId: p.userId, status: "COMPLETED" },
        update: { status: "COMPLETED", completedAt: new Date() },
      });
      await this.emitStatement(tx, p, {
        verb: "completed",
        objectId: `content:${contentId}`,
        objectName: row.title,
        classId: row.classId,
        result: { completion: true },
      });
      await this.log(tx, p, "lms.content.complete", contentId);
      return { completed: true };
    });
  }

  /** The student un-marks the item (progress isn't an audit record). */
  async unmarkComplete(p: Principal, contentId: string): Promise<{ completed: boolean }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertEnrolledOrGuardian(tx, p, row.classId, { studentOnly: true });
      await tx.lmsProgress.deleteMany({ where: { contentId, studentId: p.userId } });
      await this.log(tx, p, "lms.content.uncomplete", contentId);
      return { completed: false };
    });
  }

  /** Teacher-of-class (or school-wide staff) sees per-student completion counts. */
  async classProgress(p: Principal, classId: string): Promise<ClassProgressDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.assertTeacherOfClass(tx, p, classId); // 404 if not staff-of-class
      const enrolments = (await tx.enrollment.findMany({
        where: { classId, status: "ACTIVE" },
        select: { studentId: true, enrolledAt: true },
      })) as Array<{ studentId: string; enrolledAt: Date }>;
      const studentIds = enrolments.map((e) => e.studentId);
      const since = new Map(enrolments.map((e) => [e.studentId, e.enrolledAt]));
      // RELEASED work from the current roll's time in the class, each pupil
      // counted against what was SET FOR THEM since THEY joined. The class row
      // is permanent, so "every item it ever had" grew with the school's age
      // and measured a newcomer against years of work set before they came.
      const items = await this.classWorkSince(tx, classId, enrolments);
      const names = await this.nameMap(tx, studentIds);
      // DONE by the one rule (see `doneFor`): an attempt for a quiz, a hand-in
      // for an assignment, "complete" for anything else.
      const ids = (type: "QUIZ" | "ASSIGNMENT" | null) =>
        items.filter((c) => (type ? c.type === type : c.type !== "QUIZ" && c.type !== "ASSIGNMENT")).map((c) => c.id);
      const [prog, att, sub] =
        items.length && studentIds.length
          ? await Promise.all([
              tx.lmsProgress.findMany({
                where: { contentId: { in: ids(null) }, studentId: { in: studentIds }, status: "COMPLETED" },
                select: { studentId: true, contentId: true },
              }),
              tx.quizAttempt.findMany({
                where: { contentId: { in: ids("QUIZ") }, studentId: { in: studentIds } },
                select: { studentId: true, contentId: true },
                distinct: ["studentId", "contentId"],
              }),
              tx.lmsSubmission.findMany({
                where: { contentId: { in: ids("ASSIGNMENT") }, studentId: { in: studentIds } },
                select: { studentId: true, contentId: true },
              }),
            ])
          : [[], [], []];
      const progress = [...prog, ...att, ...sub] as Array<{ studentId: string; contentId: string }>;
      const mine = (sid: string) => items.filter((c) => isSetFor(c, [sid]) && this.inTenure(c, since.get(sid)));
      const mineIds = new Map(studentIds.map((sid) => [sid, new Set(mine(sid).map((c) => c.id))]));
      const count = new Map<string, number>();
      for (const pr of progress) {
        if (mineIds.get(pr.studentId)?.has(pr.contentId)) count.set(pr.studentId, (count.get(pr.studentId) ?? 0) + 1);
      }
      await this.log(tx, p, "lms.content.progress.read", classId, { students: studentIds.length });
      return {
        totalPublished: items.length,
        students: studentIds
          .map((sid) => ({
            studentId: sid,
            studentName: names.get(sid) ?? "Student",
            completed: count.get(sid) ?? 0,
            total: mineIds.get(sid)?.size ?? 0,
          }))
          .sort((a, b) => b.completed - a.completed || a.studentName.localeCompare(b.studentName)),
      };
    });
  }

  /**
   * A class's RELEASED, published work from the earliest current enrolment
   * on — the bounded read progress and analytics share. Bounded by the roll's
   * time in the class (a year, or a few for a pupil held back), never by the
   * class's lifetime.
   */
  private async classWorkSince(
    tx: TenantTx,
    classId: string,
    enrolments: Array<{ enrolledAt: Date }>,
  ): Promise<
    Array<{
      id: string;
      type: string;
      title: string;
      body: Prisma.JsonValue;
      audienceStudentIds: string[];
      createdAt: Date;
      publishAt: Date | null;
      releaseNotifiedAt: Date | null;
      dueAt: Date | null;
    }>
  > {
    if (enrolments.length === 0) return [];
    const from = new Date(Math.min(...enrolments.map((e) => e.enrolledAt.getTime())));
    return (await tx.lmsContent.findMany({
      where: {
        AND: [
          { classId, status: "PUBLISHED", createdAt: { gte: new Date(from.getTime() - PREPARED_AHEAD_MAX_MS) } },
          releasedWhere(new Date()),
          {
            OR: [
              { createdAt: { gte: from } },
              { publishAt: { gte: from } },
              { releaseNotifiedAt: { gte: from } },
              { dueAt: { gte: from } },
            ],
          },
        ],
      },
      select: {
        id: true, type: true, title: true, body: true, audienceStudentIds: true,
        createdAt: true, publishAt: true, releaseNotifiedAt: true, dueAt: true,
      },
    })) as Awaited<ReturnType<LmsContentService["classWorkSince"]>>;
  }

  // --- modules (group content into an ordered learning path) ----------------
  async createModule(
    p: Principal,
    classId: string,
    input: { title: string; sequential?: boolean; passPercent?: number | null },
  ): Promise<LmsModuleDto> {
    const t = (input.title ?? "").trim();
    if (!t) throw new BadRequestException("Module title is required");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.assertTeacherOfClass(tx, p, classId);
      const agg = await tx.lmsModule.aggregate({ where: { classId }, _max: { orderIndex: true } });
      const orderIndex = (agg._max.orderIndex ?? -1) + 1;
      const m = await tx.lmsModule.create({
        data: {
          schoolId: p.schoolId,
          classId,
          title: t,
          orderIndex,
          sequential: input.sequential === true,
          passPercent: input.sequential === true ? (input.passPercent ?? null) : null,
        },
      });
      await this.log(tx, p, "lms.module.create", m.id, { classId, sequential: m.sequential, passPercent: m.passPercent });
      return toModuleDto(m);
    });
  }

  async listModules(p: Principal, classId: string): Promise<LmsModuleDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const staff = await this.canAuthor(tx, p, classId);
      if (!staff) await this.assertEnrolledOrGuardian(tx, p, classId);
      const mods = await tx.lmsModule.findMany({ where: { classId }, orderBy: { orderIndex: "asc" } });
      return mods.map(toModuleDto);
    });
  }

  /** Rename a module, or turn unlock-in-order on/off and set its pass mark. */
  async updateModule(
    p: Principal,
    moduleId: string,
    input: { title?: string; sequential?: boolean; passPercent?: number | null },
  ): Promise<LmsModuleDto> {
    const t = input.title === undefined ? undefined : input.title.trim();
    if (t !== undefined && !t) throw new BadRequestException("Module title is required");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const m = await tx.lmsModule.findFirst({ where: { id: moduleId } });
      if (!m) throw new NotFoundException("Module not found");
      await this.assertTeacherOfClass(tx, p, m.classId);
      const sequential = input.sequential ?? m.sequential;
      const u = await tx.lmsModule.update({
        where: { id: moduleId },
        data: {
          ...(t !== undefined ? { title: t } : {}),
          sequential,
          // A pass mark means nothing on a module that does not lock.
          passPercent: sequential ? (input.passPercent !== undefined ? input.passPercent : m.passPercent) : null,
        },
      });
      await this.log(tx, p, "lms.module.update", moduleId, { title: t, sequential: u.sequential, passPercent: u.passPercent });
      return toModuleDto(u);
    });
  }

  /**
   * Put a module's items in order — the order "unlock in sequence" walks. The
   * list must be EXACTLY the module's items: a partial list would leave the
   * rest at stale positions that interleave unpredictably with the new ones.
   */
  async reorderModule(p: Principal, moduleId: string, contentIds: string[]): Promise<{ ordered: number }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const m = await tx.lmsModule.findFirst({ where: { id: moduleId } });
      if (!m) throw new NotFoundException("Module not found");
      await this.assertTeacherOfClass(tx, p, m.classId);
      const items = (await tx.lmsContent.findMany({ where: { moduleId }, select: { id: true } })) as Array<{ id: string }>;
      const have = new Set(items.map((i) => i.id));
      const given = new Set(contentIds);
      if (given.size !== contentIds.length || given.size !== have.size || ![...given].every((id) => have.has(id))) {
        throw new BadRequestException(`Send every item in this module exactly once (${have.size} item${have.size === 1 ? "" : "s"}).`);
      }
      // ONE statement, not one per item: a long module inside the 5-second
      // interactive transaction must not cost a round trip per row.
      await tx.$executeRaw`
        UPDATE "lms_content" AS c
           SET "moduleOrder" = (v.ord - 1)::int, "updatedAt" = now()
          FROM unnest(${contentIds}::uuid[]) WITH ORDINALITY AS v(id, ord)
         WHERE c.id = v.id AND c."moduleId" = ${moduleId}::uuid`;
      await this.log(tx, p, "lms.module.reorder", moduleId, { count: contentIds.length });
      return { ordered: contentIds.length };
    });
  }

  async deleteModule(p: Principal, moduleId: string): Promise<{ deleted: boolean }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const m = await tx.lmsModule.findFirst({ where: { id: moduleId } });
      if (!m) throw new NotFoundException("Module not found");
      await this.assertTeacherOfClass(tx, p, m.classId);
      await tx.lmsContent.updateMany({ where: { moduleId }, data: { moduleId: null } }); // ungroup its content
      await tx.lmsModule.delete({ where: { id: moduleId } });
      await this.log(tx, p, "lms.module.delete", moduleId);
      return { deleted: true };
    });
  }

  /** Move a content item into a module (or out, moduleId=null). */
  async assignContentModule(p: Principal, contentId: string, moduleId: string | null): Promise<LmsContentDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, row.classId);
      if (moduleId) {
        const m = await tx.lmsModule.findFirst({ where: { id: moduleId } });
        if (!m) throw new NotFoundException("Module not found");
        if (m.classId !== row.classId) throw new BadRequestException("Module belongs to a different class");
      }
      // A newcomer goes to the END of the module's order, so moving one item in
      // never reshuffles what the pupils were already working through.
      let moduleOrder = 0;
      if (moduleId && moduleId !== row.moduleId) {
        const agg = await tx.lmsContent.aggregate({ where: { moduleId }, _max: { moduleOrder: true } });
        moduleOrder = (agg._max.moduleOrder ?? -1) + 1;
      }
      const updated = (await tx.lmsContent.update({
        where: { id: contentId },
        data: { moduleId, ...(moduleId !== row.moduleId ? { moduleOrder } : {}) },
      })) as ContentRow;
      await this.log(tx, p, "lms.content.assign_module", contentId, { moduleId });
      return this.toDto(updated, true, await this.nameOf(tx, updated.authorId));
    });
  }

  // --- assignments (student submits text; staff grades) ---------------------
  /**
   * A pupil hands in (or replaces) their answer: text, a FILE, or both.
   *
   * THE FILE is uploaded first (`presignSubmissionFile`) and named here by its
   * key; this is the moment the bytes are checked, so a submission can never
   * point at a file that did not arrive, is too large, or is not what it
   * claims. The key must be one minted for THIS pupil on THIS assignment.
   *
   * LATE WORK. `allowLate` was stored and displayed and never enforced — a
   * pupil could always hand in late whatever the teacher chose. It is a rule
   * now: past the deadline, a no-late-work assignment refuses. Where late work
   * is allowed, the late-penalty rule is applied AS IT STANDS NOW and kept on
   * the submission, so a rule changed next week cannot move this mark.
   */
  async submitAssignment(
    p: Principal,
    contentId: string,
    input: { text?: string; fileKey?: string | null },
  ): Promise<LmsSubmissionDto> {
    const body = (input.text ?? "").trim();
    if (body.length > 50000) throw new BadRequestException("Submission too long");
    const fileKey = input.fileKey ?? null;
    if (!body && !fileKey) throw new BadRequestException("Your submission is empty — write an answer or attach a file.");

    // REFUSE BEFORE TOUCHING THE BYTES. Sealing copies the file to its final
    // key, so a submission refused afterwards (not theirs, past a no-late
    // deadline) would strand a sealed copy no row names. The write below
    // re-asserts all of it — this is the early answer, not the guard.
    await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      if (row.type !== "ASSIGNMENT") throw new BadRequestException("Not an assignment");
      await this.assertCanRead(tx, p, row);
      await this.assertEnrolledOrGuardian(tx, p, row.classId, { studentOnly: true });
      this.assertMayHandIn(row, new Date(), false);
    });

    // Check the bytes OUTSIDE the transaction: a 25 MB read does not belong in
    // a 5-second interactive one. Who may name this key is checked inside.
    let file: { key: string; contentType: string; sizeBytes: number; name: string } | null = null;
    if (fileKey) {
      const prefix = submissionKeyPrefix(p.schoolId, contentId, p.userId);
      if (!fileKey.startsWith(prefix) || fileKey.includes("..")) throw new BadRequestException("That file was not uploaded for this assignment.");
      const sealed = await verifyAndSealUpload(this.storage, fileKey, {
        maxBytes: MAX_SUBMISSION_FILE_BYTES,
        accept: ACCEPTED_UPLOAD_TYPES,
      });
      file = { key: sealed.key, contentType: sealed.contentType, sizeBytes: sealed.sizeBytes, name: fileKey.slice(prefix.length).replace(/^\d+_/, "") };
    }

    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      if (row.type !== "ASSIGNMENT") throw new BadRequestException("Not an assignment");
      // THE SAME RULE AS OPENING IT (released, set for this pupil, their
      // subject, unlocked) — then a pupil, not a guardian.
      await this.assertCanRead(tx, p, row);
      if (row.status !== "PUBLISHED") throw new ConflictException("Assignment is not published");
      await this.assertEnrolledOrGuardian(tx, p, row.classId, { studentOnly: true });
      const assignment = row.body as unknown as { dueAt?: string; allowLate?: boolean; latePenalty?: LatePenaltyRule; allowFile?: boolean };
      if (file && assignment.allowFile === false) throw new BadRequestException("This assignment takes a written answer only.");
      const existing = (await tx.lmsSubmission.findFirst({
        where: { contentId, studentId: p.userId },
      })) as SubmissionRow | null;
      if (existing?.status === "GRADED") throw new ConflictException("This submission has already been graded");
      const now = new Date();
      const due = assignment.dueAt ? new Date(assignment.dueAt) : null;
      const late = !!due && now.getTime() > due.getTime();
      this.assertMayHandIn(row, now, !!existing);
      const school = (await tx.school.findFirst({
        where: { id: p.schoolId },
        select: { lmsLatePenaltyPercentPerDay: true, lmsLatePenaltyMaxPercent: true },
      })) as { lmsLatePenaltyPercentPerDay: number | null; lmsLatePenaltyMaxPercent: number | null } | null;
      const rule = resolveLatePenaltyRule(assignment.latePenalty, {
        percentPerDay: school?.lmsLatePenaltyPercentPerDay ?? null,
        maxPercent: school?.lmsLatePenaltyMaxPercent ?? null,
      });
      const penaltyPercent = latePenaltyPercent(rule, due, now);
      const fileData = file
        ? { fileKey: file.key, fileName: file.name, fileType: file.contentType, fileSizeBytes: file.sizeBytes, fileUploaded: true }
        : {};
      const saved = (existing
        ? await tx.lmsSubmission.update({
            where: { id: existing.id },
            data: { text: body, late, submittedAt: now, penaltyPercent, ...fileData },
          })
        : await tx.lmsSubmission.create({
            data: { schoolId: p.schoolId, contentId, studentId: p.userId, text: body, late, status: "SUBMITTED", penaltyPercent, ...fileData },
          })) as SubmissionRow;
      if (file) await clearPendingUpload(tx, fileKey!);
      await this.log(tx, p, "lms.assignment.submit", contentId, { late, penaltyPercent, file: !!file });
      return this.toSubmissionDto(saved, await this.nameOf(tx, p.userId));
    }).catch(async (err: unknown) => {
      // The write failed after the bytes were sealed: take the copy back, so
      // no file answer exists that no submission names.
      if (file) await this.storage.delete(file.key).catch(() => undefined);
      throw err;
    });
  }

  /** The late-work rule, ONE spelling for the pre-check and the write. */
  private assertMayHandIn(row: ContentRow, now: Date, resubmitting: boolean): void {
    const a = row.body as unknown as { dueAt?: string; allowLate?: boolean };
    const due = a.dueAt ? new Date(a.dueAt) : null;
    if (due && now.getTime() > due.getTime() && !a.allowLate) {
      throw new ConflictException(
        resubmitting
          ? "The deadline has passed and this assignment does not accept late work, so your earlier submission stands. Speak to your teacher if you need to change it."
          : "The deadline has passed and this assignment does not accept late work. Speak to your teacher.",
      );
    }
  }

  /**
   * A signed upload for a pupil's FILE answer. Refused here on the CLAIMED type
   * and size (so a 40 MB video is not uploaded for an hour only to be refused);
   * the bytes themselves are checked when the work is handed in.
   */
  async presignSubmissionFile(
    p: Principal,
    contentId: string,
    input: { fileName: string; contentType: string; sizeBytes: number },
  ): Promise<LmsSubmissionPresignDto> {
    assertClaimedUpload(input, { maxBytes: MAX_SUBMISSION_FILE_BYTES, accept: ACCEPTED_UPLOAD_TYPES });
    const key = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      if (row.type !== "ASSIGNMENT") throw new BadRequestException("Not an assignment");
      await this.assertCanRead(tx, p, row);
      await this.assertEnrolledOrGuardian(tx, p, row.classId, { studentOnly: true });
      if ((row.body as { allowFile?: boolean } | null)?.allowFile === false) {
        throw new BadRequestException("This assignment takes a written answer only.");
      }
      const k = `${submissionKeyPrefix(p.schoolId, contentId, p.userId)}${Date.now()}_${safeFileSegment(input.fileName)}`;
      await recordPendingUpload(tx, { schoolId: p.schoolId, fileKey: k, purpose: "LMS_CONTENT_FILE", createdById: p.userId });
      await this.log(tx, p, "lms.assignment.file.presign", contentId, { fileName: input.fileName, sizeBytes: input.sizeBytes });
      return k;
    });
    return { ...(await this.storage.presignUpload({ key, contentType: input.contentType, sizeBytes: input.sizeBytes })), key };
  }

  /**
   * The file a pupil handed in — to the pupil, their guardian, or a teacher who
   * may grade it. A download link, never inline: the bytes are a pupil's, and a
   * type the server sniffed is still not one it will render on its own origin.
   * Every read audited — it is a minor's work (Golden Rule #5).
   */
  async submissionFileUrl(p: Principal, submissionId: string): Promise<LmsPresignDto> {
    const file = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const sub = (await tx.lmsSubmission.findFirst({ where: { id: submissionId } })) as SubmissionRow | null;
      if (!sub || !sub.fileKey || !sub.fileUploaded) throw new NotFoundException("No file");
      const content = await this.requireContent(tx, sub.contentId);
      const own = sub.studentId === p.userId;
      if (!own) {
        const teacher = (await this.canAuthor(tx, p, content.classId)) && (await this.mayUseSubject(tx, p, content.classId, content.subjectId));
        if (!teacher && !(await this.isGuardianOf(tx, p.userId, sub.studentId))) throw new NotFoundException("No file");
      }
      await this.log(tx, p, "lms.assignment.file.read", sub.contentId, { submissionId });
      return { key: sub.fileKey, name: sub.fileName ?? "submission" };
    });
    return this.storage.presignDownload({ key: file.key, filename: file.name });
  }

  private async isGuardianOf(tx: TenantTx, parentId: string, studentId: string): Promise<boolean> {
    return !!(await tx.parentChild.findFirst({ where: { parentId, studentId }, select: { studentId: true } }));
  }

  /** A student's own submission (or null). */
  async mySubmission(p: Principal, contentId: string): Promise<LmsSubmissionDto | null> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertCanRead(tx, p, row);
      const sub = await tx.lmsSubmission.findFirst({ where: { contentId, studentId: p.userId } });
      return sub ? this.toSubmissionDto(sub, await this.nameOf(tx, p.userId)) : null;
    });
  }

  /** Teacher-of-class sees every submission for the assignment. */
  async listSubmissions(p: Principal, contentId: string): Promise<LmsSubmissionDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, row.classId); // 404 if not staff-of-class
      if (!(await this.mayUseSubject(tx, p, row.classId, row.subjectId))) throw new NotFoundException("Content not found"); // F27
      const subs = await tx.lmsSubmission.findMany({ where: { contentId }, orderBy: { submittedAt: "asc" } });
      const names = await this.nameMap(tx, subs.map((s: { studentId: string }) => s.studentId));
      return subs.map((s: SubmissionRow) => this.toSubmissionDto(s, names.get(s.studentId) ?? "Student"));
    });
  }

  /** Teacher grades a submission (mark + feedback). */
  async gradeSubmission(
    p: Principal,
    submissionId: string,
    input: { grade: number; feedback?: string; waivePenalty?: boolean },
  ): Promise<LmsSubmissionDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const sub = (await tx.lmsSubmission.findFirst({ where: { id: submissionId } })) as SubmissionRow | null;
      if (!sub) throw new NotFoundException("Submission not found");
      const content = await this.requireContent(tx, sub.contentId);
      await this.assertTeacherOfClass(tx, p, content.classId);
      await this.assertMayUseSubject(tx, p, content.classId, content.subjectId, "grade work for"); // F27
      const max = (content.body as unknown as { points?: number }).points;
      const grade = Math.floor(input.grade);
      if (grade < 0 || (typeof max === "number" && grade > max)) {
        throw new BadRequestException(`Grade must be between 0 and ${typeof max === "number" ? max : "the max"}`);
      }
      const updated = (await tx.lmsSubmission.update({
        where: { id: submissionId },
        data: {
          grade,
          feedback: (input.feedback ?? "").trim() || null,
          status: "GRADED",
          gradedById: p.userId,
          gradedAt: new Date(),
          // A WAIVER IS A PERSON'S DECISION, recorded with their mark. Omitted =
          // leave as it was, so re-marking does not silently restore a penalty.
          ...(input.waivePenalty !== undefined ? { penaltyWaived: input.waivePenalty } : {}),
        },
      })) as SubmissionRow;
      await this.log(tx, p, "lms.assignment.grade", submissionId, {
        grade,
        penaltyPercent: updated.penaltyPercent,
        penaltyWaived: updated.penaltyWaived,
        effectiveGrade: effectiveGrade(grade, updated.penaltyPercent, updated.penaltyWaived),
      });
      return this.toSubmissionDto(updated, await this.nameOf(tx, updated.studentId));
    });
  }

  private toSubmissionDto(s: SubmissionRow, studentName: string): LmsSubmissionDto {
    return {
      id: s.id,
      contentId: s.contentId,
      studentId: s.studentId,
      studentName,
      text: s.text,
      status: s.status as LmsSubmissionDto["status"],
      grade: s.grade,
      feedback: s.feedback,
      late: s.late,
      submittedAt: s.submittedAt,
      gradedAt: s.gradedAt,
      file: s.fileKey && s.fileUploaded ? { name: s.fileName ?? "submission", type: s.fileType, sizeBytes: s.fileSizeBytes } : null,
      penaltyPercent: s.penaltyPercent ?? 0,
      penaltyWaived: !!s.penaltyWaived,
      effectiveGrade: effectiveGrade(s.grade, s.penaltyPercent ?? 0, !!s.penaltyWaived),
    };
  }

  // ---------------------------------------------------------------------------
  // Learning analytics (teacher dashboard; staff-of-class only)
  // ---------------------------------------------------------------------------
  /** Per-class learning analytics — completion, quiz/assignment performance,
   *  live attendance, and a per-student engagement roll-up. All figures are
   *  SIGNALS for the teacher, never an automated verdict (Golden Rule #8). */
  async classAnalytics(p: Principal, classId: string): Promise<LmsAnalyticsDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.assertTeacherOfClass(tx, p, classId); // 404 if not staff-of-class
      const enrolments = (await tx.enrollment.findMany({
        where: { classId, status: "ACTIVE" },
        select: { studentId: true, enrolledAt: true },
      })) as Array<{ studentId: string; enrolledAt: Date }>;
      const studentIds = enrolments.map((e) => e.studentId);
      const since = new Map(enrolments.map((e) => [e.studentId, e.enrolledAt]));
      // The SAME bounded read as class progress: the current roll's time in
      // the class, never the class's lifetime.
      const contents = await this.classWorkSince(tx, classId, enrolments);
      /** Is this item THIS pupil's: set for them, and from their time here? */
      const isTheirs = (c: (typeof contents)[number], sid: string) => isSetFor(c, [sid]) && this.inTenure(c, since.get(sid));
      const publishedIds = contents.map((c) => c.id);
      const quizContents = contents.filter((c) => c.type === "QUIZ");
      const assignmentContents = contents.filter((c) => c.type === "ASSIGNMENT");
      const names = await this.nameMap(tx, studentIds);
      const studentCount = studentIds.length;

      const typeCount = new Map<string, number>();
      for (const c of contents) typeCount.set(c.type, (typeCount.get(c.type) ?? 0) + 1);
      const contentByType = [...typeCount.entries()].map(([type, count]) => ({ type: type as LmsContentType, count }));

      // Completion per student (COMPLETED progress rows over published content).
      const progressRows =
        publishedIds.length && studentCount
          ? await tx.lmsProgress.findMany({
              where: { contentId: { in: publishedIds }, studentId: { in: studentIds }, status: "COMPLETED" },
              select: { studentId: true, contentId: true },
            })
          : [];
      const byId = new Map(contents.map((c) => [c.id, c]));
      const completedByStudent = new Map<string, number>();
      for (const r of progressRows) {
        const c = byId.get(r.contentId);
        if (c && isTheirs(c, r.studentId)) completedByStudent.set(r.studentId, (completedByStudent.get(r.studentId) ?? 0) + 1);
      }

      // Quiz performance — best score % per (quiz, student).
      const quizIds = quizContents.map((c) => c.id);
      const attempts =
        quizIds.length && studentCount
          ? await tx.quizAttempt.findMany({
              where: { contentId: { in: quizIds }, studentId: { in: studentIds } },
              select: { contentId: true, studentId: true, score: true, total: true },
            })
          : [];
      const bestByKey = new Map<string, number>();
      const quizzesTakenByStudent = new Map<string, Set<string>>();
      for (const a of attempts) {
        (quizzesTakenByStudent.get(a.studentId) ?? quizzesTakenByStudent.set(a.studentId, new Set()).get(a.studentId)!).add(a.contentId);
        if (a.total <= 0) continue;
        const pct = (a.score / a.total) * 100;
        const k = `${a.contentId}:${a.studentId}`;
        const prev = bestByKey.get(k);
        if (prev === undefined || pct > prev) bestByKey.set(k, pct);
      }
      const quizzes = quizContents.map((c) => {
        const percents: number[] = [];
        for (const sid of studentIds) {
          const v = bestByKey.get(`${c.id}:${sid}`);
          if (v !== undefined) percents.push(v);
        }
        const avg = percents.length ? Math.round(percents.reduce((s, v) => s + v, 0) / percents.length) : null;
        return { contentId: c.id, title: c.title, studentsAttempted: percents.length, avgPercent: avg, setFor: studentIds.filter((sid) => isTheirs(c, sid)).length };
      });

      // Assignment performance — submitted / graded / avg grade %.
      const maxByAssignment = new Map<string, number | undefined>();
      for (const c of assignmentContents) {
        const pts = (c.body as unknown as { points?: number }).points;
        maxByAssignment.set(c.id, typeof pts === "number" && pts > 0 ? pts : undefined);
      }
      const assignmentIds = assignmentContents.map((c) => c.id);
      const submissions =
        assignmentIds.length && studentCount
          ? await tx.lmsSubmission.findMany({
              where: { contentId: { in: assignmentIds }, studentId: { in: studentIds } },
              select: { contentId: true, studentId: true, status: true, grade: true },
            })
          : [];
      const subsByContent = new Map<string, { status: string; grade: number | null }[]>();
      const submittedByStudent = new Map<string, Set<string>>();
      for (const s of submissions) {
        (subsByContent.get(s.contentId) ?? subsByContent.set(s.contentId, []).get(s.contentId)!).push(s);
        (submittedByStudent.get(s.studentId) ?? submittedByStudent.set(s.studentId, new Set()).get(s.studentId)!).add(s.contentId);
      }
      const assignments = assignmentContents.map((c) => {
        const subs = subsByContent.get(c.id) ?? [];
        const graded = subs.filter((s) => s.status === "GRADED" && s.grade !== null);
        const max = maxByAssignment.get(c.id);
        const avg =
          max && graded.length
            ? Math.round(graded.reduce((s, g) => s + ((g.grade as number) / max) * 100, 0) / graded.length)
            : null;
        return { contentId: c.id, title: c.title, submitted: subs.length, graded: graded.length, avgPercent: avg, setFor: studentIds.filter((sid) => isTheirs(c, sid)).length };
      });

      // Live attendance.
      const liveSessions = await tx.lmsLiveSession.findMany({ where: { classId }, select: { id: true } });
      const liveIds = liveSessions.map((s) => s.id);
      const liveAtt = liveIds.length
        ? await tx.lmsLiveAttendance.findMany({ where: { sessionId: { in: liveIds } }, select: { sessionId: true, studentId: true } })
        : [];
      const liveJoinedByStudent = new Map<string, Set<string>>();
      for (const a of liveAtt) {
        (liveJoinedByStudent.get(a.studentId) ?? liveJoinedByStudent.set(a.studentId, new Set()).get(a.studentId)!).add(a.sessionId);
      }

      // Per-student engagement roll-up + class completion average.
      let completionSum = 0;
      let fullyComplete = 0;
      const engagement = studentIds
        .map((sid) => {
          const completed = completedByStudent.get(sid) ?? 0;
          const quizzesTaken = quizzesTakenByStudent.get(sid)?.size ?? 0;
          const assignmentsSubmitted = submittedByStudent.get(sid)?.size ?? 0;
          const liveJoined = liveJoinedByStudent.get(sid)?.size ?? 0;
          // THIS PUPIL'S denominators: what was set for them.
          const mine = contents.filter((c) => isTheirs(c, sid));
          const mineQuiz = mine.filter((c) => c.type === "QUIZ").length;
          const mineAssign = mine.filter((c) => c.type === "ASSIGNMENT").length;
          completionSum += mine.length ? Math.min(1, completed / mine.length) : 0;
          if (mine.length && completed >= mine.length) fullyComplete++;
          const engagementPercent = computeEngagementPercent([
            { value: completed, total: mine.length },
            { value: quizzesTaken, total: mineQuiz },
            { value: assignmentsSubmitted, total: mineAssign },
            { value: liveJoined, total: liveIds.length },
          ]);
          return { studentId: sid, studentName: names.get(sid) ?? "Student", completed, quizzesTaken, assignmentsSubmitted, liveJoined, engagementPercent };
        })
        .sort((a, b) => a.engagementPercent - b.engagementPercent || a.studentName.localeCompare(b.studentName));

      await this.log(tx, p, "lms.analytics.read", classId, { students: studentCount });
      return {
        classId,
        studentCount,
        publishedContent: publishedIds.length,
        contentByType,
        completion: { avgPercent: studentCount ? Math.round((completionSum / studentCount) * 100) : 0, fullyComplete },
        quizzes,
        assignments,
        live: { sessions: liveIds.length, totalJoins: liveAtt.length },
        engagement,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Engagement — achievement badges (positive recognition; teacher-awarded)
  // ---------------------------------------------------------------------------
  /** Award a badge to an enrolled student (teacher-of-class). Human-in-the-loop
   *  positive recognition — never automated, never punitive (Golden Rule #8).
   *  The student is notified (best-effort). */
  async awardBadge(
    p: Principal,
    classId: string,
    input: { studentId: string; badge: string; note?: string },
  ): Promise<LmsAwardDto> {
    if (!isBadgeKey(input.badge)) throw new BadRequestException("unknown badge");
    const note = (input.note ?? "").trim() || null;
    const created = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.assertTeacherOfClass(tx, p, classId);
      const enrolled = await tx.enrollment.findFirst({
        where: { classId, studentId: input.studentId, status: "ACTIVE" },
        select: { id: true },
      });
      if (!enrolled) throw new NotFoundException("Student is not enrolled in this class");
      const row = await tx.lmsAward.create({
        data: { schoolId: p.schoolId, classId, studentId: input.studentId, badge: input.badge, note, awardedById: p.userId },
      });
      await this.log(tx, p, "lms.award.grant", row.id, { classId, studentId: input.studentId, badge: input.badge });
      return { row, studentName: await this.nameOf(tx, input.studentId), awardedByName: await this.nameOf(tx, p.userId) };
    });
    try {
      const meta = badgeMeta(created.row.badge);
      await this.notifications.enqueue(this.ctx(p), {
        recipientId: input.studentId,
        type: "ANNOUNCEMENT",
        title: `You earned a badge: ${meta.icon} ${meta.label}`,
        body: note ?? meta.description,
        data: { classId, badge: created.row.badge },
      });
    } catch (err) {
      this.logger.error(`LMS award notification failed: ${String(err)}`);
    }
    return this.toAwardDto(created.row, created.studentName, created.awardedByName);
  }

  /** A class's awards. Relationship-scoped: staff-of-class → all; enrolled
   *  student → own; guardian → their children's. */
  async listAwards(p: Principal, classId: string): Promise<LmsAwardDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const staff = await this.canAuthor(tx, p, classId);
      let where: Prisma.LmsAwardWhereInput = { classId };
      if (!staff) {
        await this.assertEnrolledOrGuardian(tx, p, classId);
        const enrolled = await tx.enrollment.findFirst({
          where: { status: "ACTIVE", classId, studentId: p.userId },
          select: { id: true },
        });
        if (enrolled) {
          where = { classId, studentId: p.userId };
        } else {
          const children = await tx.parentChild.findMany({ where: { parentId: p.userId }, select: { studentId: true } });
          where = { classId, studentId: { in: children.map((c) => c.studentId) } };
        }
      }
      const rows = await tx.lmsAward.findMany({ where, orderBy: { createdAt: "desc" } });
      const names = await this.nameMap(tx, [...rows.map((r) => r.studentId), ...rows.map((r) => r.awardedById)]);
      return rows.map((r) => this.toAwardDto(r, names.get(r.studentId) ?? "Student", names.get(r.awardedById) ?? "Teacher"));
    });
  }

  /** Revoke a mistaken award (teacher-of-class). */
  async revokeAward(p: Principal, awardId: string): Promise<{ deleted: boolean }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const a = await tx.lmsAward.findFirst({ where: { id: awardId } });
      if (!a) throw new NotFoundException("Award not found");
      await this.assertTeacherOfClass(tx, p, a.classId); // 404 if not staff-of-class
      await tx.lmsAward.delete({ where: { id: awardId } });
      await this.log(tx, p, "lms.award.revoke", awardId, { classId: a.classId, studentId: a.studentId, badge: a.badge });
      return { deleted: true };
    });
  }

  private toAwardDto(
    r: { id: string; classId: string; studentId: string; badge: string; note: string | null; createdAt: Date },
    studentName: string,
    awardedByName: string,
  ): LmsAwardDto {
    return {
      id: r.id,
      classId: r.classId,
      studentId: r.studentId,
      studentName,
      badge: r.badge,
      note: r.note,
      awardedByName,
      createdAt: r.createdAt,
    };
  }

  // ---------------------------------------------------------------------------
  // xAPI (Tin Can) Learning Record Store — record + query learning statements
  // ---------------------------------------------------------------------------
  /** Internal emit: append an xAPI statement in the SAME tenant tx as the action
   *  that produced it. Actor is ALWAYS the acting principal. */
  private async emitStatement(
    tx: TenantTx,
    p: Principal,
    s: { verb: XapiVerb; objectId: string; objectName: string; classId: string | null; result?: XapiResult },
  ): Promise<void> {
    await tx.xapiStatement.create({
      data: {
        schoolId: p.schoolId,
        actorId: p.userId,
        verb: s.verb,
        objectId: s.objectId,
        objectName: s.objectName,
        classId: s.classId,
        result: (s.result ?? {}) as Prisma.InputJsonValue,
      },
    });
  }

  /** Record a learning statement (from an external xAPI/SCORM activity, or the
   *  client). SECURITY: the actor is the verified caller — never trusted from the
   *  body, so a student can only record their OWN activity. A class-scoped
   *  statement requires the caller be enrolled in / staff of that class. */
  async recordStatement(
    p: Principal,
    input: { verb: string; objectId: string; objectName: string; classId?: string; result?: unknown },
  ): Promise<XapiStatementDto> {
    if (!isXapiVerb(input.verb)) throw new BadRequestException("unknown xAPI verb");
    const objectId = (input.objectId ?? "").trim();
    const objectName = (input.objectName ?? "").trim();
    if (!objectId || !objectName) throw new BadRequestException("objectId and objectName are required");
    const result = normalizeXapiResult(input.result);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      let classId: string | null = null;
      if (input.classId) {
        // Caller must belong to the class (staff-of-class or enrolled/guardian) — 404 otherwise.
        const staff = await this.canAuthor(tx, p, input.classId);
        if (!staff) await this.assertEnrolledOrGuardian(tx, p, input.classId);
        classId = input.classId;
      }
      const row = await tx.xapiStatement.create({
        data: { schoolId: p.schoolId, actorId: p.userId, verb: input.verb, objectId, objectName, classId, result: result as Prisma.InputJsonValue },
      });
      await this.log(tx, p, "lms.xapi.record", row.id, { verb: input.verb, objectId });
      return this.toXapiDto(row, await this.nameOf(tx, row.actorId));
    });
  }

  /** Query the LRS. Relationship-scoped: staff-of-class → all statements for the
   *  class (optionally one student); everyone else → their OWN statements. */
  async listStatements(
    p: Principal,
    q: { classId?: string; studentId?: string; from?: Date; to?: Date; page?: number },
  ): Promise<XapiStatementPageDto> {
    // PAGED AND WINDOWED, because this is a RECORD, not a queue.
    //
    // It used to return the most-recent 500 and say nothing. The LRS is
    // append-only — the app role has INSERT and SELECT and no DELETE — and a
    // statement is emitted automatically on every completion and quiz, so a
    // class outruns 500 within a term. Measured live on 602 statements: the
    // query reached back three and a half weeks and the older 102 were
    // unreachable by anything the product offered, with no total and nothing
    // saying rows had been withheld.
    //
    // NEWEST-FIRST is kept. A review queue is worked from the front — the rule
    // the meeting and selection queues follow — but a record store is BROWSED,
    // and the recent activity is what a teacher opens it for. The date window
    // is what reaches the rest, and it is the standard xAPI query shape.
    const page = Math.max(1, q.page ?? 1);
    const pageSize = XAPI_PAGE_SIZE;
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      let where: Prisma.XapiStatementWhereInput;
      if (q.classId && (await this.canAuthor(tx, p, q.classId))) {
        where = { classId: q.classId, ...(q.studentId ? { actorId: q.studentId } : {}) };
      } else {
        // Non-staff (or no class): only your own record.
        where = { actorId: p.userId, ...(q.classId ? { classId: q.classId } : {}) };
      }
      if (q.from || q.to) {
        where = { ...where, storedAt: { ...(q.from ? { gte: q.from } : {}), ...(q.to ? { lte: q.to } : {}) } };
      }
      // The total MATCHES THE FILTER, so a reader can tell the difference
      // between "this is everything" and "this is the first page of many".
      const [total, rows] = await Promise.all([
        tx.xapiStatement.count({ where }),
        tx.xapiStatement.findMany({
          where,
          orderBy: [{ storedAt: "desc" }, { id: "desc" }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
      ]);
      const names = await this.nameMap(tx, rows.map((r) => r.actorId));
      return {
        items: rows.map((r) => this.toXapiDto(r, names.get(r.actorId) ?? "User")),
        total,
        page,
        pageSize,
      };
    });
  }

  private toXapiDto(
    r: { id: string; actorId: string; verb: string; objectId: string; objectName: string; classId: string | null; result: Prisma.JsonValue; storedAt: Date },
    actorName: string,
  ): XapiStatementDto {
    return {
      id: r.id,
      actorId: r.actorId,
      actorName,
      verb: r.verb as XapiVerb,
      objectId: r.objectId,
      objectName: r.objectName,
      classId: r.classId,
      result: (r.result ?? {}) as unknown as XapiResult,
      storedAt: r.storedAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Version history (append-only) + revert + clone (reuse)
  // ---------------------------------------------------------------------------
  /** Append a snapshot of the content's current title/body to its version
   *  history. Called after every create/edit/revert; version is sequential. */
  private async snapshot(tx: TenantTx, p: Principal, row: ContentRow, note: string): Promise<void> {
    const version = (await tx.lmsContentRevision.count({ where: { contentId: row.id } })) + 1;
    await tx.lmsContentRevision.create({
      data: {
        schoolId: p.schoolId,
        contentId: row.id,
        version,
        type: row.type,
        title: row.title,
        body: row.body as Prisma.InputJsonValue,
        note,
        authorId: p.userId,
      },
    });
  }

  /** The content's version history, newest first (staff-of-class only). */
  async listRevisions(p: Principal, contentId: string): Promise<LmsRevisionDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, row.classId); // 404 if not staff-of-class
      const revs = await tx.lmsContentRevision.findMany({ where: { contentId }, orderBy: { version: "desc" } });
      const names = await this.nameMap(tx, revs.map((r) => r.authorId));
      return revs.map((r) => this.toRevisionDto(r, names.get(r.authorId) ?? "User"));
    });
  }

  /** Restore a past revision's title/body onto the (editable) content. The
   *  current state is snapshotted first, so revert is non-destructive + logged. */
  async revertToRevision(p: Principal, contentId: string, revisionId: string): Promise<LmsContentDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, row.classId);
      if (row.status !== "DRAFT" && row.status !== "REVISION_REQUESTED") {
        throw new ConflictException("Only draft / revision-requested content can be reverted");
      }
      const rev = await tx.lmsContentRevision.findFirst({ where: { id: revisionId, contentId } });
      if (!rev) throw new NotFoundException("Revision not found");
      const updated = (await tx.lmsContent.update({
        where: { id: contentId },
        data: { title: rev.title, body: rev.body as Prisma.InputJsonValue, dueAt: dueAtOf(row.type, rev.body) },
      })) as ContentRow;
      await this.snapshot(tx, p, updated, `Reverted to v${rev.version}`);
      await this.log(tx, p, "lms.content.revert", contentId, { toVersion: rev.version });
      return this.toDto(updated, true, await this.nameOf(tx, updated.authorId));
    });
  }

  /** Clone an existing content item into a class (default: the same class) as a
   *  fresh DRAFT — the reuse primitive. Relationship-scoped: the caller must be
   *  able to author BOTH the source and the target class. Approval state is
   *  stripped; a cross-class clone drops the module + gradebook tag (the subject
   *  may not be offered there). */
  async cloneContent(p: Principal, contentId: string, targetClassId?: string): Promise<LmsContentDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const src = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, src.classId); // must be able to author the source
      const targetClass = targetClassId ?? src.classId;
      if (targetClass !== src.classId) await this.assertTeacherOfClass(tx, p, targetClass);
      const sameClass = targetClass === src.classId;
      // A CLONE IS A NEW ITEM, AND IT CARRIES THE SUBJECT. Same-class, this
      // copies `src.subjectId` — so without this check a Maths teacher could
      // not CREATE a Physics lesson but could clone the Physics teacher's and
      // own the copy, which is the same outcome by a different door. The
      // cross-class branch already drops the tag (the subject may not be
      // offered there), so this only bites where the tag actually survives.
      await this.assertMayUseSubject(tx, p, targetClass, sameClass ? src.subjectId : null, "clone content into");
      const row = (await tx.lmsContent.create({
        data: {
          schoolId: p.schoolId,
          classId: targetClass,
          type: src.type,
          title: `${src.title} (copy)`,
          body: bodyForClass(src.type, src.body, sameClass) as Prisma.InputJsonValue,
          dueAt: dueAtOf(src.type, src.body),
          status: "DRAFT",
          authorId: p.userId,
          fileKey: src.fileKey,
          fileName: src.fileName,
          fileUploaded: src.fileUploaded,
          // A clone SHARES the original's file (nothing deletes a content file,
          // so the shared key is safe); its size travels with it so the storage
          // report can count that one object once, not as an unsized second.
          fileSizeBytes: src.fileSizeBytes,
          moduleId: sameClass ? src.moduleId : null,
          subjectId: sameClass ? src.subjectId : null,
          termId: sameClass ? src.termId : null,
        },
      })) as ContentRow;
      await this.snapshot(tx, p, row, `Cloned from "${src.title}"`);
      await this.log(tx, p, "lms.content.clone", row.id, { sourceId: contentId, targetClassId: targetClass });
      return this.toDto(row, true, await this.nameOf(tx, row.authorId));
    });
  }

  /**
   * COPY THIS CLASS'S CONTENT ONTO THE OTHER ARMS OF THE SAME STREAM.
   *
   * `LmsContent.classId` is required, so notes, materials and quizzes belong to
   * ONE class — SS1 Science A, B and C each need their own. The only copy path
   * was `clone`, which moves one item to one class: three arms of twelve notes
   * is twenty-four operations.
   *
   * WHAT IT CARRIES, AND WHAT IT DELIBERATELY DOES NOT:
   *
   *   status     -> DRAFT, always. Carrying approval would let one approval in
   *                 SS1A publish into three arms nobody reviewed — a control
   *                 with a way round it is not a control.
   *   subject,
   *   term       -> KEPT, and this is the change from `clone`. Both are
   *                 school-wide ids and, across arms of one stream and year, the
   *                 same by construction. They are the GRADEBOOK TAG: a quiz
   *                 tagged (subjectId, termId) is what a subject teacher pulls
   *                 into the report card's assignment component. `clone` drops
   *                 them because an arbitrary cross-class target may teach
   *                 neither — right there, wrong here, and dropping them would
   *                 turn one copy into twelve retagging jobs whose omission is
   *                 invisible until a report card is short a component.
   *   module,
   *   syllabusItem -> DROPPED. `LmsModule` is class-scoped and a syllabus item
   *                 belongs to that arm's own plan, so those ids mean nothing in
   *                 the target. Re-pointing the syllabus item to the equivalent
   *                 week is deliberately NOT attempted: it needs the plans to
   *                 correspond week for week, which nothing guarantees, and
   *                 silently attaching notes to the wrong week is worse than
   *                 leaving them untagged.
   *
   * SKIPS an arm that already has content with the same title, so it is safe to
   * press twice and cannot quietly duplicate a note somebody has since edited.
   */
  async copyContentToArms(
    p: Principal,
    contentId: string,
  ): Promise<{
    copied: Array<{ classId: string; className: string; /** attached to that arm's matching week */ week: boolean }>;
    skipped: Array<{ className: string; reason: string }>;
  }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const src = await this.requireContent(tx, contentId);
      await this.assertTeacherOfClass(tx, p, src.classId);

      const source = (await tx.class.findFirst({
        where: { id: src.classId },
        select: { stage: true, level: true, stream: true, name: true },
      })) as { stage: string | null; level: number | null; stream: string | null; name: string } | null;
      if (!source) throw new NotFoundException("Class not found");
      if (!source.stage || source.level == null) {
        throw new BadRequestException("Set this class's stage and year before copying its content to other arms.");
      }
      const siblings = (await tx.class.findMany({
        where: { id: { not: src.classId }, stage: source.stage, level: source.level, stream: source.stream },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      })) as Array<{ id: string; name: string }>;
      if (siblings.length === 0) throw new BadRequestException(`${source.name} has no other arms to copy to.`);

      // WHICH WEEK, IN EACH ARM'S OWN PLAN — resolved for every arm in TWO
      // queries, before the loop, so this costs the same at ten arms as at two.
      //
      // Re-pointing is safe here and is not safe in general. `copyToArms` on the
      // syllabus creates an arm's weeks FROM THE SAME SOURCE, so after that the
      // plans correspond by construction — same week numbers, same topics. The
      // TOPIC is checked as well as the number, and that check is the whole
      // safeguard: it is what distinguishes "this arm's plan came from the same
      // place" from "this arm happens to have a week 3 about something else".
      // Where it cannot prove correspondence it leaves the note untagged, which
      // is recoverable; attaching notes to the wrong week is not.
      const weekByClass = new Map<string, string>();
      if (src.syllabusItemId) {
        const srcItem = (await tx.subjectSyllabusItem.findFirst({
          where: { id: src.syllabusItemId },
          select: { week: true, topic: true, syllabus: { select: { subjectId: true, termId: true } } },
        })) as { week: number; topic: string; syllabus: { subjectId: string; termId: string } | null } | null;
        // Read from the ITEM'S OWN plan rather than the content's `subjectId`
        // and `termId`: those are the gradebook tag and may be null while the
        // item is set, and the plan is what actually says which offering this
        // week belongs to.
        if (srcItem?.syllabus) {
          const armPlans = (await tx.subjectSyllabus.findMany({
            where: {
              classId: { in: siblings.map((a) => a.id) },
              subjectId: srcItem.syllabus.subjectId,
              termId: srcItem.syllabus.termId,
            },
            select: { id: true, classId: true },
          })) as Array<{ id: string; classId: string }>;
          if (armPlans.length > 0) {
            const classOfPlan = new Map(armPlans.map((pl) => [pl.id, pl.classId]));
            const matches = (await tx.subjectSyllabusItem.findMany({
              where: {
                syllabusId: { in: armPlans.map((pl) => pl.id) },
                week: srcItem.week,
                topic: srcItem.topic,
              },
              select: { id: true, syllabusId: true },
            })) as Array<{ id: string; syllabusId: string }>;
            for (const m of matches) {
              const cls = classOfPlan.get(m.syllabusId);
              if (cls) weekByClass.set(cls, m.id);
            }
          }
        }
      }

      const copied: Array<{ classId: string; className: string; week: boolean }> = [];
      const skipped: Array<{ className: string; reason: string }> = [];
      for (const arm of siblings) {
        // MAY THE COPIER AUTHOR IN THAT ARM? Checked per arm rather than assumed
        // from the source: a subject teacher of SS1A does not necessarily teach
        // SS1B, and a bulk action must not become a way to write into a class
        // the caller could not write into one at a time. `canAuthor` is the
        // existing boolean form of that question — a second copy of it here
        // would be one more definition of "may author" to drift.
        const mayWrite = await this.canAuthor(tx, p, arm.id);
        if (!mayWrite) {
          skipped.push({ className: arm.name, reason: "you do not teach this arm" });
          continue;
        }
        // ...AND THE SUBJECT IS CARRIED ONTO THE ARM, so authoring the arm is
        // not enough. Teaching Maths to SS1A and SS1B does not make the Physics
        // item yours to copy into SS1B under Physics. Skipped with a reason
        // rather than thrown: this loop reports per arm, and a throw halfway
        // would leave some arms written and the whole call reported as failed.
        if (!(await this.mayUseSubject(tx, p, arm.id, src.subjectId))) {
          skipped.push({ className: arm.name, reason: "you do not teach this subject in this arm" });
          continue;
        }
        const dup = await tx.lmsContent.findFirst({
          where: { classId: arm.id, title: src.title },
          select: { id: true },
        });
        if (dup) {
          skipped.push({ className: arm.name, reason: "already has content with this title" });
          continue;
        }
        const row = (await tx.lmsContent.create({
          data: {
            schoolId: p.schoolId,
            classId: arm.id,
            type: src.type,
            title: src.title,
            body: bodyForClass(src.type, src.body, false) as Prisma.InputJsonValue,
            dueAt: dueAtOf(src.type, src.body),
            status: "DRAFT",
            authorId: p.userId,
            fileKey: src.fileKey,
            fileName: src.fileName,
            fileUploaded: src.fileUploaded,
            fileSizeBytes: src.fileSizeBytes,
            moduleId: null,
            // The arm's OWN week when the plans demonstrably correspond, null
            // otherwise — never the source's item, which belongs to another
            // arm's plan.
            syllabusItemId: weekByClass.get(arm.id) ?? null,
            subjectId: src.subjectId,
            termId: src.termId,
          },
        })) as ContentRow;
        await this.snapshot(tx, p, row, `Copied from ${source.name}`);
        copied.push({ classId: arm.id, className: arm.name, week: weekByClass.has(arm.id) });
      }
      await this.log(tx, p, "lms.content.copy-to-arms", contentId, {
        sourceClassId: src.classId,
        copied: copied.length,
        skipped: skipped.length,
        weekAttached: copied.filter((c) => c.week).length,
      });
      return { copied, skipped };
    });
  }

  private toRevisionDto(
    r: { id: string; contentId: string; version: number; title: string; note: string | null; createdAt: Date },
    authorName: string,
  ): LmsRevisionDto {
    return {
      id: r.id,
      contentId: r.contentId,
      version: r.version,
      title: r.title,
      authorName,
      note: r.note,
      createdAt: r.createdAt,
    };
  }

  // ---------------------------------------------------------------------------
  // Live classroom — scheduled sessions (Zoom/Meet/Jitsi) + attendance
  // ---------------------------------------------------------------------------
  /** Schedule a live session for a class (teacher-of-class / school-wide). The
   *  join URL is validated to https + host-allowlisted per provider. */
  async createLiveSession(
    p: Principal,
    classId: string,
    input: {
      title: string;
      provider: LiveProvider;
      joinUrl: string;
      startsAt: string;
      durationMinutes?: number;
      subjectId?: string;
    },
  ): Promise<LmsLiveSessionDto> {
    if (!["ZOOM", "MEET", "JITSI", "OTHER"].includes(input.provider)) throw new BadRequestException("invalid provider");
    const joinUrl = normalizeJoinUrl(input.provider, input.joinUrl);
    if (!joinUrl) throw new BadRequestException("Join link must be a valid https URL for the selected provider");
    const title = (input.title ?? "").trim();
    if (!title) throw new BadRequestException("title is required");
    const startsAt = new Date(input.startsAt);
    if (Number.isNaN(startsAt.getTime())) throw new BadRequestException("invalid start time");
    const durationMinutes =
      typeof input.durationMinutes === "number" && input.durationMinutes > 0 ? Math.floor(input.durationMinutes) : 60;
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.assertTeacherOfClass(tx, p, classId);
      const subjectId = await this.assertClassOffers(tx, classId, input.subjectId);
      // AND THAT IT IS THIS CALLER'S SUBJECT. `assertClassOffers` answers "does
      // SS1 Science A do Physics", which is a fact about the timetable and not
      // about who is standing in front of the room — so every one of a class's
      // subject teachers could schedule a live lesson under somebody else's
      // subject. The same rule the lesson notes obey, at the door beside them.
      await this.assertMayUseSubject(tx, p, classId, subjectId);
      const row = await tx.lmsLiveSession.create({
        data: { schoolId: p.schoolId, classId, subjectId, title, provider: input.provider, joinUrl, startsAt, durationMinutes, hostId: p.userId },
      });
      await this.log(tx, p, "lms.live.create", row.id, { classId, provider: input.provider });
      return this.toLiveDto(row, await this.nameOf(tx, row.hostId), 0);
    });
  }

  /**
   * A class's live sessions, newest first. Relationship-scoped like content
   * (staff/teacher-of-class → all + attendee counts; enrolled student/guardian
   * → their own subjects, no counts).
   *
   * A PUPIL'S TIMETABLE IS THEIR OWN SUBJECTS. Content has been narrowed to the
   * subjects a pupil offers since the subject-selection work; the live sessions
   * added later were scoped by CLASS alone, so every pupil in SS1 Science A saw
   * — and could join — the Physics lesson whether or not they take Physics.
   * `lms_live_session.subjectId` existed the whole time to express this and
   * nothing read it as a restriction. Untagged sessions stay visible to
   * everyone, exactly as untagged content does.
   *
   * Returns a TOTAL beside the capped rows. A cap with no count is the defect
   * this repo has found more often than any other: without it a panel showing
   * fifty of four hundred looks exactly like a panel showing all four.
   */
  async listLiveSessions(p: Principal, classId: string): Promise<LmsClassLiveSessionsDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const staff = await this.canAuthor(tx, p, classId);
      if (!staff) await this.assertEnrolledOrGuardian(tx, p, classId);
      const narrowing = await this.narrowToOfferedSubjects(tx, p, staff);
      const where = { classId, ...narrowing.where };
      // Counted in SQL over the SAME predicate the page is drawn from — a total
      // narrowed differently from its list describes a different population.
      const [rows, total] = await Promise.all([
        tx.lmsLiveSession.findMany({
          where,
          orderBy: [{ startsAt: "desc" }, { id: "desc" }],
          take: LIVE_SESSION_PANEL_MAX,
        }),
        tx.lmsLiveSession.count({ where }),
      ]);
      if (rows.length === 0) return { rows: [], total, narrowedToMySubjects: narrowing.narrowed };
      // Named in ONE query each, never one per row. The subject is what the
      // narrowing is ABOUT, so a row that does not say which subject it belongs
      // to leaves the reader unable to see the rule working.
      const [names, subjects] = await Promise.all([
        this.nameMap(tx, rows.map((r) => r.hostId)),
        tx.subject.findMany({
          where: { id: { in: [...new Set(rows.map((r) => r.subjectId).filter((x): x is string => !!x))] } },
          select: { id: true, name: true },
        }),
      ]);
      const subjectName = new Map((subjects as Array<{ id: string; name: string }>).map((c) => [c.id, c.name]));
      const counts = new Map<string, number>();
      if (staff) {
        const grouped = await tx.lmsLiveAttendance.groupBy({
          by: ["sessionId"],
          where: { sessionId: { in: rows.map((r) => r.id) } },
          _count: { _all: true },
        });
        for (const g of grouped) counts.set(g.sessionId, g._count._all);
      }
      return {
        rows: rows.map((r) =>
          this.toLiveDto(r, names.get(r.hostId) ?? "Host", staff ? counts.get(r.id) ?? 0 : 0, {
            subjectName: r.subjectId ? subjectName.get(r.subjectId) ?? null : null,
          }),
        ),
        total,
        narrowedToMySubjects: narrowing.narrowed,
      };
    });
  }

  /** Reveal the join URL (and record attendance for an enrolled student). The
   *  server gates the join window — a link is never handed out before/after. */
  async joinLiveSession(p: Principal, sessionId: string): Promise<{ joinUrl: string }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const s = await tx.lmsLiveSession.findFirst({ where: { id: sessionId } });
      if (!s) throw new NotFoundException("Session not found");
      const staff = await this.canAuthor(tx, p, s.classId);
      const isHost = s.hostId === p.userId;
      if (!staff && !isHost) {
        await this.assertEnrolledOrGuardian(tx, p, s.classId, { studentOnly: true });
        // ...AND IT MUST BE THEIR SUBJECT. Narrowing the panel stopped a pupil
        // SEEING the Physics lesson; without this they could still join it
        // with the id, which is the whole rule undone by a link.
        await this.assertOffersSubject(tx, p, s.subjectId, "Session not found");
      }
      if (!isJoinable(s.status, s.startsAt, s.durationMinutes)) {
        throw new ConflictException("This session isn't open to join right now.");
      }
      // Record attendance for an enrolled STUDENT only (never host/staff/guardian).
      if (!staff && !isHost) {
        const enrolled = await tx.enrollment.findFirst({
          where: { status: "ACTIVE", classId: s.classId, studentId: p.userId },
          select: { id: true },
        });
        if (enrolled) {
          const existing = await tx.lmsLiveAttendance.findFirst({
            where: { sessionId, studentId: p.userId },
            select: { id: true },
          });
          if (!existing) {
            await tx.lmsLiveAttendance.create({ data: { schoolId: p.schoolId, sessionId, studentId: p.userId } });
          }
        }
      }
      await this.log(tx, p, "lms.live.join", sessionId);
      return { joinUrl: s.joinUrl };
    });
  }

  /** Update a session (host or staff-of-class) — reschedule, change link, or
   *  transition status (SCHEDULED→LIVE→ENDED, or CANCELLED). */
  async updateLiveSession(
    p: Principal,
    sessionId: string,
    input: {
      status?: LiveStatus;
      title?: string;
      joinUrl?: string;
      startsAt?: string;
      durationMinutes?: number;
      subjectId?: string | null;
    },
  ): Promise<LmsLiveSessionDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const s = await tx.lmsLiveSession.findFirst({ where: { id: sessionId } });
      if (!s) throw new NotFoundException("Session not found");
      const staff = await this.canAuthor(tx, p, s.classId);
      if (!staff && s.hostId !== p.userId) throw new NotFoundException("Session not found"); // 404, not 403
      const data: Prisma.LmsLiveSessionUpdateInput = {};
      // `null` CLEARS it; `undefined` leaves it alone. Without the distinction a
      // session mis-filed under a subject could never be put back to none.
      //
      // AND THE SAME OWNERSHIP CHECK CREATE MAKES. A guard on one write path is
      // not a guard: create refused a teacher scheduling under somebody else's
      // subject while this door let them schedule it untagged and PATCH the
      // subject on afterwards, which is the identical outcome one request
      // later. The content service already guards both of its doors for exactly
      // this reason, and its comment says so — this pair was the sibling nobody
      // swept.
      if (input.subjectId !== undefined) {
        data.subjectId = input.subjectId === null ? null : await this.assertClassOffers(tx, s.classId, input.subjectId);
        await this.assertMayUseSubject(tx, p, s.classId, data.subjectId as string | null);
      }
      if (input.status && ["SCHEDULED", "LIVE", "ENDED", "CANCELLED"].includes(input.status)) data.status = input.status;
      if (input.title !== undefined) {
        const t = (input.title ?? "").trim();
        if (t) data.title = t;
      }
      if (input.startsAt !== undefined) {
        const d = new Date(input.startsAt);
        if (Number.isNaN(d.getTime())) throw new BadRequestException("invalid start time");
        data.startsAt = d;
      }
      if (typeof input.durationMinutes === "number" && input.durationMinutes > 0) {
        data.durationMinutes = Math.floor(input.durationMinutes);
      }
      if (input.joinUrl !== undefined) {
        const u = normalizeJoinUrl(s.provider as LiveProvider, input.joinUrl);
        if (!u) throw new BadRequestException("Join link must be a valid https URL for the selected provider");
        data.joinUrl = u;
      }
      const row = await tx.lmsLiveSession.update({ where: { id: sessionId }, data });
      await this.log(tx, p, "lms.live.update", sessionId, { status: row.status });
      const count = await tx.lmsLiveAttendance.count({ where: { sessionId } });
      return this.toLiveDto(row, await this.nameOf(tx, row.hostId), count);
    });
  }

  /** The attendance register for a session (host or staff-of-class). */
  async listLiveAttendance(p: Principal, sessionId: string): Promise<LmsLiveAttendanceDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const s = await tx.lmsLiveSession.findFirst({ where: { id: sessionId } });
      if (!s) throw new NotFoundException("Session not found");
      const staff = await this.canAuthor(tx, p, s.classId);
      if (!staff && s.hostId !== p.userId) throw new NotFoundException("Session not found");
      const rows = await tx.lmsLiveAttendance.findMany({ where: { sessionId }, orderBy: { joinedAt: "asc" } });
      const names = await this.nameMap(tx, rows.map((r) => r.studentId));
      return rows.map((r) => ({
        studentId: r.studentId,
        studentName: names.get(r.studentId) ?? "Student",
        joinedAt: r.joinedAt,
      }));
    });
  }

  /**
   * Every live session the caller can see, ACROSS courses — the timetable of
   * live classes and the library of recordings in one list.
   *
   * The per-class listing is still the right view from inside a class. This one
   * answers a different question ("what is on, and what can I go back and
   * watch") which no screen could ask, because it existed only per class.
   *
   * Filtered and counted IN SQL. The rule this repo keeps relearning is that a
   * cap with no count lets a reader mistake a page for the record, and a filter
   * applied in memory only ever sees the rows that survived the cap.
   */
  async listAllLiveSessions(
    p: Principal,
    opts: {
      q?: string;
      from?: string;
      to?: string;
      recorded?: boolean;
      classId?: string;
      subjectId?: string;
      page?: number;
      pageSize?: number;
    } = {},
  ): Promise<LmsLiveSessionPageDto> {
    const pageSize = Math.min(Math.max(opts.pageSize ?? 25, 1), 100);
    const page = Math.max(opts.page ?? 1, 1);
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      // WHOSE sessions. School-wide staff see the school; a teacher sees the
      // classes they teach; anyone else sees the classes they are enrolled in
      // or are a guardian for. One shared definition of "classes I teach"
      // (`classIdsTaughtBy`) rather than a fifth copy of the rule.
      // ASKED ONCE. "Which classes do I teach" is two queries, and it was asked
      // again further down to decide whether attendee counts are this reader's
      // business — four round trips for one answer, on every page.
      const schoolWide = this.isSchoolWide(p);
      const taught = schoolWide ? [] : await classIdsTaughtBy(tx, p.userId);
      let classIds: string[] | null = null;
      if (!schoolWide) {
        const [enrolled, wards] = await Promise.all([
          tx.enrollment.findMany({ where: { studentId: p.userId, status: "ACTIVE" }, select: { classId: true } }),
          tx.parentChild.findMany({ where: { parentId: p.userId }, select: { studentId: true } }),
        ]);
        const ids = new Set<string>(taught);
        for (const e of enrolled as Array<{ classId: string }>) ids.add(e.classId);
        const wardIds = (wards as Array<{ studentId: string }>).map((w) => w.studentId);
        if (wardIds.length) {
          const wardClasses = (await tx.enrollment.findMany({
            where: { studentId: { in: wardIds }, status: "ACTIVE" },
            select: { classId: true },
          })) as Array<{ classId: string }>;
          for (const e of wardClasses) ids.add(e.classId);
        }
        classIds = [...ids];
        // Nothing visible is an empty PAGE, not an unscoped read — a `null`
        // here would have meant "every class in the school".
        // `null`, not `false`: the subject rule is not what is hiding anything
        // here — this reader is in no classes at all, and saying "your choices
        // aren't approved" would be an explanation of the wrong thing.
        if (classIds.length === 0) return { rows: [], total: 0, page, pageSize, narrowedToMySubjects: null };
      }

      const q = (opts.q ?? "").trim();
      const window = dateWindow(opts.from, opts.to);
      // THE SAME NARROWING THE PER-CLASS LIST MAKES, from the same function, or
      // the diary and the class page disagree about what a pupil takes.
      // `opts.subjectId` below is a FILTER the reader chose; this is the RULE,
      // and a filter must never be able to widen a rule.
      const narrowing = await this.narrowToOfferedSubjects(tx, p, schoolWide || taught.length > 0);
      const offeredOnly = narrowing.where;
      // A chosen class NARROWS the reader's own classes; it never replaces
      // them. Spreading `{ classId: opts.classId }` after `{ classId: { in } }`
      // overwrote the key, so any pupil, parent or teacher could read another
      // class's sessions by naming it (finding F37) — the very "a filter must
      // never widen a rule" this function states two lines below.
      if (classIds && opts.classId && !classIds.includes(opts.classId)) {
        return { rows: [], total: 0, page, pageSize, narrowedToMySubjects: null };
      }
      const where = {
        ...(opts.classId ? { classId: opts.classId } : classIds ? { classId: { in: classIds } } : {}),
        ...(opts.subjectId ? { subjectId: opts.subjectId } : {}),
        ...offeredOnly,
        // A DATE WINDOW over the lesson's own date, so "what did we cover in
        // March" is one question rather than a scroll.
        // `dateWindow` is the shared definition — it round-trips each day, makes
        // the `to` end inclusive to the last instant, and REFUSES a window that
        // runs backwards. Building the two ends here by hand is how a filter
        // comes to mean a different date at one end than the other.
        ...(window.from || window.to
          ? { startsAt: { ...(window.from ? { gte: window.from } : {}), ...(window.to ? { lte: window.to } : {}) } }
          : {}),
        // "Show me what I can watch back" — the recordings, not the diary.
        ...(opts.recorded ? { recordingKey: { not: null } } : {}),
        // Search the TOPIC. Case-insensitive, in SQL.
        ...(q ? { title: { contains: likeLiteral(q), mode: "insensitive" as const } } : {}),
      };

      const [rows, total] = await Promise.all([
        tx.lmsLiveSession.findMany({
          where,
          // Newest first: a live-class list is read for what is next and what
          // was most recently taught, and the date filter is what reaches back.
          orderBy: [{ startsAt: "desc" }, { id: "desc" }],
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        tx.lmsLiveSession.count({ where }),
      ]);
      if (rows.length === 0) return { rows: [], total, page, pageSize, narrowedToMySubjects: narrowing.narrowed };

      // Named in ONE query each, never one per row.
      const [hosts, classes, subjects] = await Promise.all([
        this.nameMap(tx, rows.map((r) => r.hostId)),
        tx.class.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.classId))] } }, select: { id: true, name: true } }),
        tx.subject.findMany({
          where: { id: { in: [...new Set(rows.map((r) => r.subjectId).filter((x): x is string => !!x))] } },
          select: { id: true, name: true },
        }),
      ]);
      const className = new Map((classes as Array<{ id: string; name: string }>).map((c) => [c.id, c.name]));
      const subjectName = new Map((subjects as Array<{ id: string; name: string }>).map((c) => [c.id, c.name]));

      // Attendee counts are a STAFF fact, and one grouped query for the page.
      const counts = new Map<string, number>();
      if (schoolWide || taught.length > 0) {
        const grouped = await tx.lmsLiveAttendance.groupBy({
          by: ["sessionId"],
          where: { sessionId: { in: rows.map((r) => r.id) } },
          _count: { _all: true },
        });
        for (const g of grouped as Array<{ sessionId: string; _count: { _all: number } }>) {
          counts.set(g.sessionId, g._count._all);
        }
      }

      return {
        rows: rows.map((r) =>
          this.toLiveDto(r, hosts.get(r.hostId) ?? "Host", counts.get(r.id) ?? 0, {
            className: className.get(r.classId) ?? null,
            subjectName: r.subjectId ? subjectName.get(r.subjectId) ?? null : null,
          }),
        ),
        total,
        page,
        pageSize,
        narrowedToMySubjects: narrowing.narrowed,
      };
    });
  }

  /**
   * A subject a session may be filed under is one this CLASS actually offers.
   *
   * Never trust an id from the body: a uuid that exists is not a uuid that
   * belongs here, and "is this a subject of ours" is a different question from
   * "does this class teach it". Filing a Biology lesson under a class's
   * Mathematics offering would put it in front of the wrong pupils on the one
   * screen that lists recordings by course.
   */
  private async assertClassOffers(tx: TenantTx, classId: string, subjectId?: string | null): Promise<string | null> {
    if (!subjectId) return null;
    const offering = await tx.classSubjectTeacher.findFirst({
      where: { classId, subjectId },
      select: { id: true },
    });
    if (!offering) throw new BadRequestException("That class does not offer that subject.");
    return subjectId;
  }

  // --- class recordings ------------------------------------------------------
  //
  // A recorded lesson is footage of named children, so the posture is narrower
  // than the rest of the LMS: the teachers of that class and the pupils who
  // were IN it. Guardians are deliberately not offered playback — a recording
  // shows other people's children, and a parent watching it is a disclosure
  // those families never agreed to (Golden Rule #5). That is a decision, not an
  // oversight, and it is why this does not simply reuse
  // `assertEnrolledOrGuardian` without `studentOnly`.

  /** The end of the academic session the lesson was taught in — when its bytes
   *  are due to be purged. */
  private async recordingExpiryFor(tx: TenantTx, startsAt: Date): Promise<Date> {
    const session = (await tx.academicSession.findFirst({
      where: { startDate: { lte: startsAt }, endDate: { gte: startsAt } },
      select: { endDate: true },
    })) as { endDate: Date | null } | null;
    // FALL BACK TO BOUNDED, NOT TO FOREVER. A school that has not dated its
    // sessions yet would otherwise keep every recording indefinitely, and the
    // fail-safe for STORING footage of minors points the same way Golden Rule #7
    // does: the more restrictive option. A year is the shape of the thing being
    // kept, and a school that wants longer dates its sessions.
    return session?.endDate ?? new Date(startsAt.getTime() + 365 * 86_400_000);
  }

  /**
   * A URL the teacher's browser can PUT the recording to.
   *
   * Everything checkable before the bytes exist is checked here, and nothing
   * more is claimed: the size is what the caller SAYS, so it is re-checked on
   * confirm against what actually arrived.
   */
  async presignRecording(
    p: Principal,
    sessionId: string,
    input: { fileName: string; contentType: string; sizeBytes: number },
  ): Promise<LmsRecordingPresignDto> {
    const presign = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await tx.lmsLiveSession.findFirst({ where: { id: sessionId } });
      if (!row) throw new NotFoundException("Session not found");
      await this.assertTeacherOfClass(tx, p, row.classId);
      // MP4 only, checked HERE and not just in the browser — this presign hands
      // out a URL that writes to our bucket. One format because every browser
      // plays it; accepting `.mov` besides would store a lesson that silently
      // does not play for the pupil it was recorded for.
      if (!isRecordingUploadType(input.contentType)) {
        throw new BadRequestException("Recordings must be MP4, so every pupil can play it in the browser.");
      }
      if (input.sizeBytes > MAX_RECORDING_BYTES) {
        throw new BadRequestException(recordingTooLargeMessage(input.sizeBytes));
      }
      const safe = (input.fileName ?? "recording.mp4").replace(/[^A-Za-z0-9._-]/g, "_");
      const key = `lms/${p.schoolId}/live-${sessionId}/${Date.now()}_${safe}`;
      await this.log(tx, p, "lms.live.recording.presign", sessionId, { fileName: input.fileName });
      return { key, contentType: input.contentType };
    });
    const signed = await this.storage.presignUpload({ key: presign.key, contentType: presign.contentType, sizeBytes: input.sizeBytes });
    // The key travels back so `confirm` can name what it uploaded. It is not a
    // capability: the confirm re-derives the prefix this school and session are
    // allowed to attach from, so naming somebody else's object is refused.
    return { ...signed, key: presign.key };
  }

  /**
   * The upload says it finished. An upload is a CLAIM until the server looks at
   * the bytes, and this is the only moment it can: they went browser→bucket.
   *
   * `recordingKey` is written HERE and never at presign, so a failed or
   * abandoned PUT leaves the session with no recording rather than one that
   * cannot be played.
   */
  async confirmRecording(p: Principal, sessionId: string, key: string): Promise<LmsLiveSessionDto> {
    await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const row = await tx.lmsLiveSession.findFirst({ where: { id: sessionId } });
      if (!row) throw new NotFoundException("Session not found");
      await this.assertTeacherOfClass(tx, p, row.classId);
    });
    // The key is the one this school's own presign minted for this session —
    // checked rather than trusted, or a teacher could attach any object in the
    // bucket to their own lesson.
    if (!key.startsWith(`lms/${p.schoolId}/live-${sessionId}/`)) {
      throw new BadRequestException("That upload does not belong to this session.");
    }
    // SIZE AND FIRST BYTES ONLY. This read the whole recording into one Buffer
    // — up to 1.5 GB in a single API task's memory, an out-of-memory crash for
    // the first big lesson rather than a check. Checked on a COPY made inside
    // storage (F73), so what pupils play back is what was checked.
    const verified = await sealLargeUpload(this.storage, key, {
      maxBytes: MAX_RECORDING_BYTES,
      accept: "video/mp4",
      tooLarge: recordingTooLargeMessage,
      wrongType: "That file is not an MP4. Pupils can only play an MP4 in the browser.",
      missing: "No recording has arrived yet. Please choose the file again.",
    });
    const bytes = { length: verified.sizeBytes };

    let previousKey: string | null = null;
    const dto = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await tx.lmsLiveSession.findFirst({ where: { id: sessionId } });
      if (!row) throw new NotFoundException("Session not found");
      await this.assertTeacherOfClass(tx, p, row.classId);
      // A REPLACEMENT is a deliberate removal of the old file — the wrong video,
      // usually. It was left in the bucket for ever (nothing referenced it, so
      // not even retention reached it) and on the edge for a day.
      previousKey = row.recordingKey && row.recordingKey !== verified.key ? row.recordingKey : null;
      const updated = await tx.lmsLiveSession.update({
        where: { id: sessionId },
        data: {
          recordingKey: verified.key,
          recordingSizeBytes: bytes.length,
          recordingUploadedAt: new Date(),
          recordingExpiresAt: await this.recordingExpiryFor(tx, row.startsAt),
          // A re-upload replaces a purged one: the row must stop saying it was
          // removed, or the screen tells a pupil there is nothing to watch
          // while offering them a Playback control.
          recordingRemovedAt: null,
        },
      });
      await this.log(tx, p, "lms.live.recording.confirm", sessionId, { sizeBytes: bytes.length, replaced: previousKey !== null });
      return this.toLiveDto(updated, await this.nameOf(tx, updated.hostId), 0);
    });
    // AFTER the commit: the new recording is live before the old one goes, so a
    // failure here can only leave an orphan, never a session with nothing.
    if (previousKey) await this.removeRecordingFile(previousKey);
    return dto;
  }

  /**
   * A short-lived link that PLAYS the recording, and can do nothing else.
   *
   * `inline: "video/mp4"` is not a flag — it is the type the server vouches
   * for, and it selects the one signed operation that serves a video inline.
   * No attachment op is ever minted for a recording, so the URL cannot be
   * edited into a download: the download was never granted.
   *
   * This is not a claim that the video cannot be captured. Anything a browser
   * can play can be recorded off the screen, and this module's own integrity
   * principles say client-side measures are friction rather than enforcement.
   * What it removes is every EASY path, and it makes each watch a recorded fact.
   */
  async playRecording(p: Principal, sessionId: string): Promise<LmsPresignDto> {
    const file = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await tx.lmsLiveSession.findFirst({ where: { id: sessionId } });
      if (!row) throw new NotFoundException("Session not found");
      const staff = await this.canAuthor(tx, p, row.classId);
      // Pupils who were in the class — `studentOnly`, so a guardian is refused
      // here even though they may see the session exists.
      if (!staff) {
        await this.assertEnrolledOrGuardian(tx, p, row.classId, { studentOnly: true });
        // ...and only for a subject they take. The same refusal the join door
        // makes, BEFORE the "is there a recording" fork — otherwise the two
        // messages tell a pupil whether a lesson they may not reach was
        // recorded, which is a fact about it they should not be given.
        await this.assertOffersSubject(tx, p, row.subjectId, "Session not found");
      }
      if (!row.recordingKey) {
        throw new NotFoundException(
          row.recordingRemovedAt
            ? "This recording has been removed at the end of the academic session it was taught in."
            : "No recording available",
        );
      }
      // AUDITED PER WATCH. A recording is footage of children; who opened it and
      // when is exactly the fact an investigation would need, and it cannot be
      // reconstructed from a signed URL after the event.
      await this.log(tx, p, "lms.live.recording.play", sessionId);
      return { key: row.recordingKey };
    });
    // FROM THE EDGE when the recordings CDN is configured: a signed CloudFront
    // URL, cached once per edge and shared by every signed viewer, instead of a
    // presigned S3 GET that paid full egress per watch. Same expiry window, and
    // only ever signed after the access check above.
    const cdn = cdnConfig();
    if (cdn) return { url: signCdnUrl(cdn, file.key, RECORDING_URL_TTL_SECONDS), expiresInSeconds: RECORDING_URL_TTL_SECONDS };
    return this.storage.presignDownload({ key: file.key, inline: "video/mp4" });
  }

  /** Delete a recording's bytes and clear the CDN's copy — both best-effort,
   *  both reported. Used by every DELIBERATE removal: the teacher's Remove and
   *  a replacement upload. */
  private async removeRecordingFile(key: string): Promise<{ fileDeleted: boolean; cdnPurge: CdnPurgeOutcome }> {
    const fileDeleted = await this.storage.delete(key).then(
      () => true,
      (e: unknown) => {
        this.logger.error(`Recording ${key} could not be deleted from storage: ${(e as Error).message}`);
        return false;
      },
    );
    return { fileDeleted, cdnPurge: await purgeFromCdn([key]) };
  }

  /** Remove a recording early — the teacher's own undo, before retention. */
  async deleteRecording(p: Principal, sessionId: string): Promise<LmsLiveSessionDto> {
    const key = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      const row = await tx.lmsLiveSession.findFirst({ where: { id: sessionId } });
      if (!row) throw new NotFoundException("Session not found");
      await this.assertTeacherOfClass(tx, p, row.classId);
      return row.recordingKey;
    });
    // A DELIBERATE removal, so the edge copy is cleared too (cdn-purge.ts says
    // why a retention purge is not). Neither step can fail the removal, and the
    // audit row records what actually happened to each — it used to swallow a
    // failed delete and say nothing.
    const removal = key ? await this.removeRecordingFile(key) : null;
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const updated = await tx.lmsLiveSession.update({
        where: { id: sessionId },
        data: {
          recordingKey: null,
          recordingSizeBytes: null,
          recordingUploadedAt: null,
          recordingExpiresAt: null,
          recordingRemovedAt: new Date(),
        },
      });
      await this.log(tx, p, "lms.live.recording.delete", sessionId, removal ?? undefined);
      return this.toLiveDto(updated, await this.nameOf(tx, updated.hostId), 0);
    });
  }

  private toLiveDto(
    row: {
      id: string;
      classId: string;
      subjectId: string | null;
      title: string;
      provider: string;
      startsAt: Date;
      durationMinutes: number;
      status: string;
      createdAt: Date;
      recordingKey: string | null;
      recordingSizeBytes: number | null;
      recordingUploadedAt: Date | null;
      recordingExpiresAt: Date | null;
      recordingRemovedAt: Date | null;
    },
    hostName: string,
    attendeeCount: number,
    names: { className?: string | null; subjectName?: string | null } = {},
  ): LmsLiveSessionDto {
    return {
      id: row.id,
      classId: row.classId,
      className: names.className ?? null,
      subjectId: row.subjectId,
      subjectName: names.subjectName ?? null,
      title: row.title,
      provider: row.provider as LiveProvider,
      startsAt: row.startsAt,
      durationMinutes: row.durationMinutes,
      status: row.status as LiveStatus,
      hostName,
      joinable: isJoinable(row.status, row.startsAt, row.durationMinutes),
      attendeeCount,
      createdAt: row.createdAt,
      // DERIVED, never the key. A storage key on the wire is half a link, and
      // the other half is a signature anything can ask for — so the key stays
      // server-side and playback is its own audited, short-lived grant.
      hasRecording: !!row.recordingKey,
      recordingSizeBytes: row.recordingSizeBytes,
      recordingUploadedAt: row.recordingUploadedAt,
      recordingExpiresAt: row.recordingExpiresAt,
      recordingRemovedAt: row.recordingRemovedAt,
    };
  }


  // ---------------------------------------------------------------------------
  // Gradebook tagging + "pull LMS scores into the report card"
  // ---------------------------------------------------------------------------
  /**
   * Validate/normalise the (subject, term) tag. Both-null = untagged.
   *
   * `subjectId` now answers TWO questions, and they have different rules:
   *
   *   subject ALONE  -> WHO MAY SEE IT. Any content type. A pupil sees content
   *                     for the subjects they offer, so an SS3 Physics handout
   *                     reaches the physicists and nobody else.
   *   subject + term -> COUNTS TOWARD THE REPORT CARD. Quizzes and assignments
   *                     only, exactly as before.
   *
   * Requiring a term for the first case was what blocked it: a MATERIAL could
   * not carry a subject at all, so the scoping rule had nothing to act on. A
   * term alone is still an error — it says "grade this" without saying as what.
   */
  private async validateGradeTag(
    tx: TenantTx,
    type: LmsContentType,
    classId: string,
    subjectId?: string | null,
    termId?: string | null,
  ): Promise<{ subjectId: string | null; termId: string | null }> {
    const sid = subjectId ?? null;
    const tid = termId ?? null;
    if (!sid && !tid) return { subjectId: null, termId: null };
    if (!sid) {
      throw new BadRequestException("Both a subject and a term are required to count this toward the report card");
    }
    // The subject must be one the class actually offers, whichever job it is
    // doing — otherwise the tag names a subject no pupil here can be offering,
    // and the content would be invisible to everyone.
    const offering = await tx.classSubjectTeacher.findFirst({
      where: { classId, subjectId: sid },
      select: { id: true },
    });
    if (!offering) throw new NotFoundException("That subject is not offered by this class");

    // Subject alone: an access tag. Nothing more to check.
    if (!tid) return { subjectId: sid, termId: null };

    // Subject + term: report-card tagging, unchanged.
    if (!GRADABLE_TYPES.has(type)) {
      throw new BadRequestException("Only quizzes and assignments can be tagged for the report card");
    }
    const term = await tx.term.findFirst({ where: { id: tid }, select: { id: true } });
    if (!term) throw new NotFoundException("Term not found");
    return { subjectId: sid, termId: tid };
  }

  /** Max achievable points on a quiz — the possible-score denominator when a
   *  student hasn't attempted (a question-bank draw takes the top-valued Qs). */
  private quizFullTotal(quiz: QuizDefDto): number {
    const pts = quiz.questions.map((q) => (typeof q.points === "number" && q.points > 0 ? q.points : 1));
    const n = quiz.drawCount && quiz.drawCount > 0 && quiz.drawCount < pts.length ? Math.floor(quiz.drawCount) : pts.length;
    return [...pts].sort((a, b) => b - a).slice(0, n).reduce((a, b) => a + b, 0);
  }

  /** Aggregate every roster student's score across the class's tagged, PUBLISHED
   *  quizzes + assignments for (subjectId, termId). SIGNALS only — nothing is
   *  written to the report card here (Golden Rule #8). Scope + student set + the
   *  current SubjectResult come from the gradebook roster, so this matches the
   *  grading screen exactly (404 if the caller can't grade the class-subject). */
  async lmsGradebook(p: Principal, classId: string, subjectId: string, termId: string): Promise<LmsGradebookDto> {
    const roster = await this.termResults.getGradingRoster(p, { classId, subjectId, termId });
    // The SCHOOL's assignment maximum, off the roster we just read — not the
    // platform's. Scaling to a maximum the school does not use puts every pushed
    // mark on the wrong scale, silently and for everyone.
    const componentMax =
      roster.components.find((c) => c.key === "assignment")?.max ?? gradeComponentMax("assignment");
    const rows = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const contents = (await tx.lmsContent.findMany({
        where: {
          AND: [{ classId, subjectId, termId, status: "PUBLISHED", type: { in: ["QUIZ", "ASSIGNMENT"] } }, releasedWhere(new Date())],
        },
      })) as ContentRow[];
      const contentIds = contents.map((c) => c.id);
      const studentIds = roster.students.map((s) => s.studentId);
      const attempts =
        contentIds.length && studentIds.length
          ? await tx.quizAttempt.findMany({
              where: { contentId: { in: contentIds }, studentId: { in: studentIds } },
              select: { contentId: true, studentId: true, score: true, total: true, attemptNo: true },
              orderBy: { attemptNo: "asc" },
            })
          : [];
      const submissions =
        contentIds.length && studentIds.length
          ? await tx.lmsSubmission.findMany({
              where: { contentId: { in: contentIds }, studentId: { in: studentIds }, status: "GRADED" },
              select: { contentId: true, studentId: true, grade: true, penaltyPercent: true, penaltyWaived: true },
            })
          : [];

      const quizMeta = new Map<string, { scoring: string; fullTotal: number }>();
      const assignmentMax = new Map<string, number>();
      for (const c of contents) {
        if (c.type === "QUIZ") {
          const quiz = (c.body as unknown as { quiz?: QuizDefDto }).quiz;
          if (quiz) quizMeta.set(c.id, { scoring: quiz.scoring ?? "BEST", fullTotal: this.quizFullTotal(quiz) });
        } else {
          const pts = (c.body as unknown as { points?: number }).points;
          if (typeof pts === "number" && pts > 0) assignmentMax.set(c.id, pts);
        }
      }
      const attemptsByKey = new Map<string, { score: number; total: number; attemptNo: number }[]>();
      for (const a of attempts) {
        const k = `${a.contentId}:${a.studentId}`;
        const arr = attemptsByKey.get(k);
        if (arr) arr.push(a);
        else attemptsByKey.set(k, [a]);
      }
      const gradeByKey = new Map<string, number>();
      // The mark that COUNTS — less any late penalty a teacher did not waive.
      for (const s of submissions) {
        gradeByKey.set(`${s.contentId}:${s.studentId}`, effectiveGrade(s.grade ?? 0, s.penaltyPercent, s.penaltyWaived) ?? 0);
      }

      return roster.students.map((st): LmsGradeRowDto => {
        let quizEarned = 0;
        let quizPossible = 0;
        let assignmentEarned = 0;
        let assignmentPossible = 0;
        // Did they do ANY of it? A non-attempt is shown as 0-of-full below, which
        // is what tells a teacher who has not done the work — but that zero is
        // not a mark, and `applyLmsGrades` must not file it as one.
        let participated = false;
        for (const c of contents) {
          // Work set for OTHER pupils is not zero for this one — it is not theirs.
          if (!isSetFor(c, [st.studentId])) continue;
          const k = `${c.id}:${st.studentId}`;
          if (c.type === "QUIZ") {
            const meta = quizMeta.get(c.id);
            if (!meta) continue;
            const list = attemptsByKey.get(k) ?? [];
            if (list.length === 0) {
              quizPossible += meta.fullTotal; // not attempted → 0 earned, full weight
              continue;
            }
            participated = true;
            const chosen =
              meta.scoring === "LATEST" ? list[list.length - 1] : list.reduce((a, b) => (b.score > a.score ? b : a));
            quizEarned += chosen.score;
            quizPossible += chosen.total > 0 ? chosen.total : meta.fullTotal;
          } else {
            const max = assignmentMax.get(c.id);
            if (max === undefined) continue; // ungradable (no points) → excluded
            assignmentPossible += max;
            assignmentEarned += gradeByKey.get(k) ?? 0;
            if (gradeByKey.has(k)) participated = true;
          }
        }
        const earned = quizEarned + assignmentEarned;
        const possible = quizPossible + assignmentPossible;
        const percent = possible > 0 ? Math.round((earned / possible) * 100) : null;
        return {
          studentId: st.studentId,
          studentName: st.studentName,
          quizEarned,
          quizPossible,
          assignmentEarned,
          assignmentPossible,
          earned,
          possible,
          percent,
          suggestedMark: scaleToComponent(percent, componentMax),
          appliedMark: st.result?.assignment ?? null,
          resultStatus: st.result?.status ?? null,
          participated,
        };
      });
    });
    return {
      classId,
      subjectId,
      subjectName: roster.subjectName,
      termId,
      termName: roster.termName,
      componentMax,
      rows,
    };
  }

  /**
   * TOPIC MASTERY for a class-subject-term: per pupil, per syllabus topic,
   * marks earned of marks available across the class's quizzes. Scoped exactly
   * as the gradebook push is — through the grading roster, so a teacher who
   * cannot grade the subject gets the same 404 — and a SIGNAL for re-teaching,
   * never a mark (Golden Rule #8): it is recomputed on every read and written
   * nowhere.
   */
  async masteryReport(p: Principal, classId: string, subjectId: string, termId: string): Promise<MasteryReportDto> {
    const roster = await this.termResults.getGradingRoster(p, { classId, subjectId, termId });
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const syllabus = (await tx.subjectSyllabus.findFirst({
        where: { classId, subjectId, termId },
        select: { id: true },
      })) as { id: string } | null;
      const items = syllabus
        ? ((await tx.subjectSyllabusItem.findMany({
            where: { syllabusId: syllabus.id },
            orderBy: [{ week: "asc" }, { id: "asc" }],
            select: { id: true, topic: true, week: true },
          })) as Array<{ id: string; topic: string; week: number }>)
        : [];
      const topics = new Set(items.map((i) => i.id));
      const term = (await tx.term.findFirst({
        where: { id: termId },
        select: { startDate: true, endDate: true },
      })) as { startDate: Date | null; endDate: Date | null } | null;
      const untaggedInTerm =
        term?.startDate
          ? {
              termId: null,
              createdAt: {
                gte: term.startDate,
                // The end DAY is included (a @db.Date is midnight UTC); an open
                // term runs to now.
                ...(term.endDate ? { lt: new Date(term.endDate.getTime() + 86_400_000) } : {}),
              },
            }
          : null;
      const rows = (await tx.lmsContent.findMany({
        where: {
          AND: [
            { classId, subjectId, type: "QUIZ", status: "PUBLISHED" },
            // This term's quizzes, and untagged-term ones made DURING the term
            // (fail open, as the gradebook does for an untagged assessment).
            // Bounded by the term's dates: "every untagged quiz this class ever
            // had" grows with the school's age, and the class row is permanent.
            // A term with no dates admits tagged quizzes only.
            untaggedInTerm ? { OR: [{ termId }, untaggedInTerm] } : { termId },
            releasedWhere(new Date()),
          ],
        },
        select: { id: true, body: true, syllabusItemId: true, audienceStudentIds: true },
      })) as Array<{ id: string; body: Prisma.JsonValue; syllabusItemId: string | null; audienceStudentIds: string[] }>;
      const quizzes: MasteryQuiz[] = rows
        .map((r) => ({ contentId: r.id, syllabusItemId: r.syllabusItemId, quiz: (r.body as unknown as { quiz?: QuizDefDto }).quiz }))
        .filter((q): q is MasteryQuiz => !!q.quiz);
      const studentIds = roster.students.map((st) => st.studentId);
      const attempts =
        quizzes.length && studentIds.length
          ? ((await tx.quizAttempt.findMany({
              where: { contentId: { in: quizzes.map((q) => q.contentId) }, studentId: { in: studentIds } },
              select: { contentId: true, studentId: true, answers: true, essayGrades: true, score: true, attemptNo: true },
            })) as Array<{ contentId: string; studentId: string; answers: Prisma.JsonValue; essayGrades: Prisma.JsonValue; score: number; attemptNo: number }>)
          : [];
      const { cells, questionCount, untagged } = computeMastery(
        topics,
        quizzes,
        attempts.map((a) => ({
          ...a,
          answers: (a.answers ?? {}) as Record<string, string>,
          essayGrades: (a.essayGrades ?? {}) as Record<string, number>,
        })),
        (qz, sid) => this.pickForStudent(qz.quiz, sid, qz.contentId).questions,
      );
      const topicDtos = items.map((i) => {
        const pcts = studentIds.map((sid) => toCell(cells.get(sid)?.get(i.id)).percent).filter((v): v is number => v !== null);
        return {
          topicId: i.id,
          topic: i.topic,
          week: i.week,
          classPercent: pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : null,
          questionCount: questionCount.get(i.id) ?? 0,
        };
      });
      await this.log(tx, p, "lms.mastery.read", classId, { subjectId, termId, pupils: studentIds.length });
      return {
        classId,
        subjectId,
        termId,
        topics: topicDtos,
        pupils: roster.students.map((st) => ({
          studentId: st.studentId,
          studentName: st.studentName,
          cells: Object.fromEntries(items.map((i) => [i.id, toCell(cells.get(st.studentId)?.get(i.id))])),
        })),
        untaggedQuestions: untagged,
      };
    });
  }

  /**
   * ONE CHILD'S COURSEWORK, for their guardian: what is set for them, what is
   * due, what is overdue or missed, and what came back marked. Not a to-do for
   * the parent — the work is the child's — so it is a read of the child's
   * state, computed by the SAME predicate the child's own feed uses
   * (`pupilVisibleWhere`) and the same unlock rule.
   *
   * Who may read it: a guardian of the child, the child, or school-wide staff.
   * 404 to anybody else, never 403. Audited: a minor's record (Golden Rule #5).
   */
  async childWork(p: Principal, studentId: string): Promise<ChildWorkDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const allowed =
        studentId === p.userId || this.isSchoolWide(p) || (await this.isGuardianOf(tx, p.userId, studentId));
      if (!allowed) throw new NotFoundException("Not found");
      const student = (await tx.user.findFirst({ where: { id: studentId }, select: { name: true } })) as { name: string } | null;
      if (!student) throw new NotFoundException("Not found");
      const enrolled = (await tx.enrollment.findMany({
        where: { studentId, status: "ACTIVE" },
        select: { classId: true, enrolledAt: true },
      })) as Array<{ classId: string; enrolledAt: Date }>;
      const classIds = [...new Set(enrolled.map((e) => e.classId))];
      const counts = { TO_DO: 0, OVERDUE: 0, SUBMITTED: 0, MARKED: 0, DONE: 0, MISSED: 0, LOCKED: 0 } as Record<ChildWorkState, number>;
      const empty: ChildWorkDto = { studentId, studentName: student.name, counts, items: [], truncated: false };
      if (classIds.length === 0) return empty;

      const rows = (await tx.lmsContent.findMany({
        where: { AND: [this.tenureWhere(enrolled), await this.pupilVisibleWhere(tx, studentId, new Date())] },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: CHILD_WORK_MAX + 1,
      })) as ContentRow[];
      const truncated = rows.length > CHILD_WORK_MAX;
      if (truncated) rows.length = CHILD_WORK_MAX;
      const ids = rows.map((r) => r.id);
      const [done, attempts, subs, classes, locks] = await Promise.all([
        this.completedSet(tx, studentId, ids),
        tx.quizAttempt.findMany({
          where: { studentId, contentId: { in: ids } },
          select: { contentId: true, score: true, total: true, attemptNo: true },
        }) as Promise<Array<{ contentId: string; score: number; total: number; attemptNo: number }>>,
        tx.lmsSubmission.findMany({ where: { studentId, contentId: { in: ids } } }) as Promise<SubmissionRow[]>,
        tx.class.findMany({ where: { id: { in: classIds } }, select: { id: true, name: true } }) as Promise<Array<{ id: string; name: string }>>,
        this.locksForPupil(tx, studentId, rows),
      ]);
      const className = new Map(classes.map((c) => [c.id, c.name]));
      const subBy = new Map(subs.map((x) => [x.contentId, x]));
      const now = Date.now();
      const items: ChildWorkItemDto[] = rows.map((r) => {
        const due = r.dueAt ? r.dueAt.getTime() : null;
        const past = due !== null && now > due;
        const base = {
          id: r.id,
          classId: r.classId,
          className: className.get(r.classId) ?? "—",
          type: r.type as LmsContentType,
          title: r.title,
          dueAt: r.dueAt ? r.dueAt.toISOString() : null,
          score: null as number | null,
          outOf: null as number | null,
          late: false,
          penaltyPercent: 0,
          feedback: null as string | null,
          locked: locks.get(r.id) ?? null,
          submission: null as { id: string; fileName: string | null } | null,
        };
        if (base.locked) return { ...base, state: "LOCKED" as const };
        if (r.type === "QUIZ") {
          const mine = attempts.filter((a) => a.contentId === r.id);
          if (mine.length === 0) return { ...base, state: past ? ("MISSED" as const) : ("TO_DO" as const) };
          const scoring = (r.body as unknown as { quiz?: QuizDefDto }).quiz?.scoring;
          const pick = scoring === "LATEST"
            ? mine.reduce((a, b) => (b.attemptNo > a.attemptNo ? b : a))
            : mine.reduce((a, b) => (b.score > a.score ? b : a));
          return { ...base, state: "DONE" as const, score: pick.score, outOf: pick.total };
        }
        if (r.type === "ASSIGNMENT") {
          const sub = subBy.get(r.id);
          const a = r.body as unknown as { points?: number; allowLate?: boolean };
          if (!sub) return { ...base, state: past ? (a.allowLate ? ("OVERDUE" as const) : ("MISSED" as const)) : ("TO_DO" as const) };
          const common = {
            ...base,
            late: sub.late,
            penaltyPercent: sub.penaltyWaived ? 0 : sub.penaltyPercent,
            submission: { id: sub.id, fileName: sub.fileKey && sub.fileUploaded ? (sub.fileName ?? "submission") : null },
          };
          if (sub.status === "GRADED") {
            return {
              ...common,
              state: "MARKED" as const,
              score: effectiveGrade(sub.grade, sub.penaltyPercent, sub.penaltyWaived),
              outOf: typeof a.points === "number" ? a.points : null,
              feedback: sub.feedback,
            };
          }
          return { ...common, state: "SUBMITTED" as const };
        }
        return { ...base, state: done.has(r.id) ? ("DONE" as const) : ("TO_DO" as const) };
      });
      for (const it of items) counts[it.state] += 1;
      // What needs attention first: overdue, then to-do by deadline, then the rest.
      const rank: Record<ChildWorkState, number> = { OVERDUE: 0, TO_DO: 1, LOCKED: 2, SUBMITTED: 3, MISSED: 4, MARKED: 5, DONE: 6 };
      items.sort(
        (a, b) =>
          rank[a.state] - rank[b.state] ||
          (a.dueAt ?? "9999").localeCompare(b.dueAt ?? "9999") ||
          a.title.localeCompare(b.title),
      );
      await this.audit.record(
        { actorId: p.userId, action: "lms.child_work.read", entity: "user", entityId: studentId, schoolId: p.schoolId, metadata: { items: items.length } },
        tx,
      );
      return { studentId, studentName: student.name, counts, items, truncated };
    });
  }

  /** Apply each (or selected) student's suggested CA mark into the report card's
   *  assignment component — as DRAFT, MERGED with existing exam/midterm/note
   *  marks, through the guarded grading path. The teacher then PUBLISHES via the
   *  normal maker-checker chain; nothing here is auto-final (Golden Rule #8). */
  async applyLmsGrades(
    p: Principal,
    classId: string,
    subjectId: string,
    termId: string,
    studentIds?: string[],
  ): Promise<LmsGradebookDto> {
    const gb = await this.lmsGradebook(p, classId, subjectId, termId);
    const targetSet = studentIds && studentIds.length ? new Set(studentIds) : null;
    // WHO A BULK PRESS MAY MARK.
    //
    // A pupil who attempted nothing scores 0 of full weight in the table — that
    // is how a teacher sees who has not done the work. Writing that 0 onto the
    // report card is a different act entirely, and this used to do it for the
    // whole class from one press:
    //
    //   * it is an automated score penalty on a child (Golden Rule #8), decided
    //     by a batch rather than by a person;
    //   * "did not attempt" is indistinguishable here from absent, newly
    //     arrived, or exempt;
    //   * and it OVERWROTE marks the teacher had already entered by hand —
    //     verified live, an assignment mark of 7 became 0 because the pupil had
    //     never opened an LMS quiz.
    //
    // It also disagreed with the CBT push beside it, which writes only for the
    // candidates who actually sat the paper.
    //
    // Naming pupils explicitly still applies to exactly those pupils, so a
    // considered zero remains one press away — it is just somebody's decision
    // now rather than a side effect.
    const toApply = gb.rows.filter(
      (r) =>
        r.suggestedMark !== null &&
        (targetSet ? targetSet.has(r.studentId) : r.participated),
    );
    if (toApply.length === 0) {
      throw new BadRequestException(
        "No LMS scores to apply — students need at least one graded quiz or assignment first.",
      );
    }
    // Each write is individually scope-guarded, merged, and audited by the
    // gradebook service; a loop of small txs keeps each within the interactive cap.
    //
    // ONE PUPIL'S REFUSAL MUST NOT END THE PRESS. This loop had no guard, so the
    // first pupil the grading service turned away — marks away at head-teacher
    // review (409), or no longer in the class (404) — threw out of the whole
    // press, AFTER writing everyone before them. The teacher saw a single
    // pupil's error message and had no way to learn that eleven marks had
    // already landed; a class whose grades were under review failed on pupil one
    // and applied nothing at all, with an error that never said so.
    //
    // The CBT push beside it, writing to the SAME row through the SAME guards,
    // had counted and explained its skips all along. Same shape here now, in the
    // same words, so a teacher reads one sentence whichever button they pressed.
    const outcome: GradesheetPushOutcome = {
      recorded: 0,
      skipped: 0,
      revertedFromPublished: 0,
      reasons: { awaitingApproval: 0, notInClass: 0, unmarked: 0, failed: 0 },
    };
    for (const r of toApply) {
      try {
        const { revertedFromPublished } = await this.termResults.applyAssignmentComponent(p, {
          classId,
          subjectId,
          termId,
          studentId: r.studentId,
          assignment: r.suggestedMark as number,
        });
        outcome.recorded += 1;
        if (revertedFromPublished) outcome.revertedFromPublished += 1;
      } catch (err) {
        outcome.skipped += 1;
        if (err instanceof ConflictException) outcome.reasons.awaitingApproval += 1;
        else if (err instanceof NotFoundException) outcome.reasons.notInClass += 1;
        else outcome.reasons.failed += 1;
      }
    }
    return { ...(await this.lmsGradebook(p, classId, subjectId, termId)), outcome };
  }

  // --- forum (published thread; enrolled students + staff reply) ------------
  async listForum(p: Principal, contentId: string): Promise<ForumPostDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      if (row.type !== "FORUM_THREAD") throw new BadRequestException("Not a forum thread");
      await this.assertCanRead(tx, p, row);
      // A TOTAL order: two replies in the same millisecond otherwise come back
      // in whatever order Postgres likes, and swap places between reloads.
      const posts = await tx.forumPost.findMany({
        where: { contentId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      const names = await this.nameMap(tx, posts.map((x: { authorId: string }) => x.authorId));
      return posts.map((x: { id: string; authorId: string; body: string; createdAt: Date }) => ({
        id: x.id,
        authorName: names.get(x.authorId) ?? "User",
        body: x.body,
        createdAt: x.createdAt,
      }));
    });
  }

  async postForum(p: Principal, contentId: string, body: string): Promise<ForumPostDto> {
    const text = (body ?? "").trim();
    if (!text) throw new BadRequestException("Message is required");
    if (text.length > 5000) throw new BadRequestException("Message too long");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const row = await this.requireContent(tx, contentId);
      if (row.type !== "FORUM_THREAD") throw new BadRequestException("Not a forum thread");
      if (row.status !== "PUBLISHED") throw new ConflictException("Thread is not published");
      // Staff-of-class or enrolled student may post — a pupil only on a thread
      // they could OPEN (released, set for them, their subject, unlocked).
      if (!(await this.canAuthor(tx, p, row.classId))) {
        await this.assertCanRead(tx, p, row);
        await this.assertEnrolledOrGuardian(tx, p, row.classId, { studentOnly: true });
      }
      const post = await tx.forumPost.create({
        data: { schoolId: p.schoolId, contentId, authorId: p.userId, body: text },
      });
      await this.log(tx, p, "lms.forum.post", contentId, { postId: post.id });
      const names = await this.nameMap(tx, [p.userId]);
      return { id: post.id, authorName: names.get(p.userId) ?? "User", body: text, createdAt: post.createdAt };
    });
  }

  // =========================================================================
  // internals
  // =========================================================================
  /** Validate the body for its type and return the NORMALISED body to persist
   *  (VIDEO embed URLs are canonicalised + host-allowlisted here). */
  private validateBody(type: LmsContentType, body: LmsContentBody): LmsContentBody {
    if (!body || (body as { kind?: string }).kind !== type) {
      throw new BadRequestException("body.kind must match the content type");
    }
    if (type === "QUIZ") {
      const q = (body as { quiz?: unknown }).quiz;
      if (!isValidQuiz(q)) throw new BadRequestException("invalid quiz definition");
      const quiz = q as QuizDefDto;
      // KNOWN FIELDS ONLY. The questions used to be stored exactly as sent, so
      // anything a client added rode along into the answer key's own row —
      // including `optionOrder`, which is computed per pupil and never stored.
      const norm: QuizDefDto = {
        questions: quiz.questions.map((x) => ({
          id: x.id,
          type: x.type,
          prompt: x.prompt,
          ...(Array.isArray(x.options) ? { options: x.options.map((o) => String(o)) } : {}),
          answer: x.answer ?? "",
          ...(typeof x.points === "number" && x.points > 0 ? { points: x.points } : {}),
          ...(typeof x.topicId === "string" && x.topicId ? { topicId: x.topicId } : {}),
        })),
      };
      const isoOrThrow = (v: unknown, label: string) => {
        const d = new Date(String(v));
        if (Number.isNaN(d.getTime())) throw new BadRequestException(`invalid ${label}`);
        return d.toISOString();
      };
      if (quiz.opensAt != null) norm.opensAt = isoOrThrow(quiz.opensAt, "opensAt");
      if (quiz.closesAt != null) norm.closesAt = isoOrThrow(quiz.closesAt, "closesAt");
      if (typeof quiz.maxAttempts === "number" && quiz.maxAttempts > 0) norm.maxAttempts = Math.floor(quiz.maxAttempts);
      if (typeof quiz.drawCount === "number" && quiz.drawCount > 0) norm.drawCount = Math.floor(quiz.drawCount);
      if (typeof quiz.timeLimitMinutes === "number" && quiz.timeLimitMinutes > 0) {
        norm.timeLimitMinutes = Math.floor(quiz.timeLimitMinutes);
      }
      if (quiz.scoring === "LATEST" || quiz.scoring === "BEST") norm.scoring = quiz.scoring;
      if (quiz.shuffleOptions === true) norm.shuffleOptions = true;
      if (quiz.shuffleQuestions === true) norm.shuffleQuestions = true;
      return { kind: "QUIZ", quiz: norm };
    }
    if (type === "LESSON") {
      // SECURITY: a lesson is stored as normalised, plain-text blocks — never
      // raw HTML — so it can't carry a script/handler through the approval gate.
      const blocks = normalizeBlocks((body as { blocks?: unknown }).blocks);
      if (blocks.length === 0) throw new BadRequestException("lesson requires at least one content block");
      return { kind: "LESSON", blocks };
    }
    if (type === "FORUM_THREAD" && typeof (body as { intro?: unknown }).intro !== "string") {
      throw new BadRequestException("forum thread requires intro");
    }
    if (type === "VIDEO") {
      const v = body as { provider?: unknown; url?: unknown; description?: unknown };
      const description =
        typeof v.description === "string" && v.description.trim() ? { description: v.description.trim() } : {};
      // AN UPLOADED VIDEO stores no URL at all — the file is attached to the
      // item afterwards (presign → PUT → confirm) and played through a signed,
      // short-lived link. Nothing a teacher types becomes a src.
      if (v.provider === "UPLOAD") return { kind: "VIDEO", provider: "UPLOAD", ...description };
      if (v.provider !== "YOUTUBE" && v.provider !== "VIMEO") {
        throw new BadRequestException("video provider must be YOUTUBE, VIMEO or UPLOAD");
      }
      if (typeof v.url !== "string") throw new BadRequestException("video requires a url");
      // SECURITY: never persist an arbitrary URL — parse to the canonical, host-
      // allowlisted embed form so the client can only ever render a safe iframe.
      const url = this.normalizeEmbedUrl(v.provider, v.url);
      return {
        kind: "VIDEO",
        provider: v.provider,
        url,
        ...(typeof v.description === "string" && v.description.trim()
          ? { description: v.description.trim() }
          : {}),
      };
    }
    if (type === "ASSIGNMENT") {
      const a = body as {
        instructions?: unknown;
        dueAt?: unknown;
        allowLate?: unknown;
        points?: unknown;
        latePenalty?: unknown;
        allowFile?: unknown;
      };
      if (typeof a.instructions !== "string" || !a.instructions.trim()) {
        throw new BadRequestException("assignment requires instructions");
      }
      let dueAt: string | undefined;
      if (a.dueAt != null) {
        const d = new Date(String(a.dueAt));
        if (Number.isNaN(d.getTime())) throw new BadRequestException("invalid due date");
        dueAt = d.toISOString();
      }
      const points = typeof a.points === "number" && a.points > 0 ? Math.floor(a.points) : undefined;
      // ITS OWN LATE RULE, when stated — whole percents, 0–100. Absent means
      // "the school's rule"; {0,0} is an explicit "no penalty for this one".
      let latePenalty: LatePenaltyRule | undefined;
      if (a.latePenalty != null) {
        const r = a.latePenalty as { percentPerDay?: unknown; maxPercent?: unknown };
        const pct = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 100 ? v : null);
        const perDay = pct(r.percentPerDay);
        const max = pct(r.maxPercent);
        if (perDay === null || max === null) {
          throw new BadRequestException("A late penalty needs a whole percent per day and a whole maximum percent, each 0 to 100.");
        }
        latePenalty = { percentPerDay: perDay, maxPercent: max };
      }
      if (latePenalty && latePenalty.percentPerDay > 0 && a.allowLate !== true) {
        throw new BadRequestException("A late penalty only applies to an assignment that accepts late work — tick “allow late submissions”.");
      }
      return {
        kind: "ASSIGNMENT",
        instructions: a.instructions.trim(),
        ...(dueAt ? { dueAt } : {}),
        ...(a.allowLate === true ? { allowLate: true } : {}),
        ...(points ? { points } : {}),
        ...(latePenalty ? { latePenalty } : {}),
        ...(a.allowFile === false ? { allowFile: false } : {}),
      };
    }
    return body;
  }

  /** Canonicalise + host-allowlist a video embed URL, or 400 if unrecognised. */
  private normalizeEmbedUrl(provider: "YOUTUBE" | "VIMEO", raw: string): string {
    const url = canonicalEmbedUrl(provider, raw);
    if (!url) throw new BadRequestException(`could not read a ${provider === "YOUTUBE" ? "YouTube" : "Vimeo"} video from that link`);
    return url;
  }

  /**
   * Safety net: if a PENDING_APPROVAL item's linked workflow request was decided
   * elsewhere (e.g. the principal approved it in the generic /workflows inbox),
   * reconcile the content status from the request state. Mutates the rows in place
   * and persists the change so students see published content either way.
   */
  private async reconcile(tx: TenantTx, rows: ContentRow[]): Promise<void> {
    const pending = rows.filter((r) => r.status === "PENDING_APPROVAL" && r.approvalRequestId);
    if (pending.length === 0) return;
    const reqs = await tx.workflowRequest.findMany({
      where: { id: { in: pending.map((r) => r.approvalRequestId as string) } },
      select: { id: true, state: true },
    });
    const stateById = new Map(reqs.map((x: { id: string; state: string }) => [x.id, x.state]));
    const MAP: Record<string, LmsContentStatus> = {
      APPROVED: "PUBLISHED",
      REJECTED: "REJECTED",
      REVISION_REQUESTED: "REVISION_REQUESTED",
    };
    for (const r of pending) {
      const next = MAP[stateById.get(r.approvalRequestId as string) ?? ""];
      if (next && next !== r.status) {
        await tx.lmsContent.update({ where: { id: r.id }, data: { status: next } });
        r.status = next;
      }
    }
  }

  private async requireContent(tx: TenantTx, id: string): Promise<ContentRow> {
    const row = (await tx.lmsContent.findFirst({ where: { id } })) as ContentRow | null;
    if (!row) throw new NotFoundException("Content not found");
    return row;
  }

  /** True if the caller may author/manage content for this class (teacher/admin). */
  private async canAuthor(tx: TenantTx, p: Principal, classId: string): Promise<boolean> {
    if (this.isSchoolWide(p)) return true;
    // `teachesClass` is the UNION — supervising the class OR holding any
    // subject offering in it — so this is the whole answer. It used to ask the
    // union and then, on a false, re-ask for an offering; that second read
    // could never return anything the first had not already found. What keeps
    // a subject teacher to their OWN subject is `assertMayUseSubject` at each
    // door that accepts a subjectId, not this one, which only answers "do you
    // teach here at all".
    return teachesClass(tx, p.userId, classId);
  }

  /**
   * The subjects this teacher personally teaches in the class, or null if they
   * are class-wide (a form teacher, or staff) and may tag anything.
   *
   * Authoring is not the same as authoring FOR ANY SUBJECT. Now that holding an
   * offering grants authorship, the Physics teacher must not be able to publish
   * something tagged Literature to the Literature set.
   */
  /**
   * A teacher may TAG only a subject they teach in this class.
   *
   * They may also leave it UNTAGGED, which addresses the whole class. That is
   * correct for how senior classes are actually organised: SS3 Science is a
   * cohort where everyone offers the science set, so the Physics teacher
   * addressing "SS3 Science" is addressing exactly their pupils. An earlier
   * version refused this and forced a subject to be named — which was modelling
   * the class as a mixed group whose members happen to share some subjects. It
   * is the other way round: the class IS the subject set, and per-pupil
   * selection refines the elective margin within it.
   *
   * What stays refused is publishing AS another teacher's subject — that would
   * put one teacher's material into another's stream.
   */
  /**
   * MAY THIS CALLER PUT THIS SUBJECT'S NAME ON SOMETHING, in this class?
   *
   * One guard for every door that accepts a `subjectId` here — lesson notes and
   * materials, and the live class that is scheduled against the same offering.
   *
   * THIS REPLACES A CHECK THAT COULD NOT FIRE. It used to ask
   * `subjectsTaughtBy`, which returned "unrestricted" whenever `teachesClass`
   * was true — and since the `teaches.ts` consolidation `teachesClass` is the
   * UNION, satisfied by holding any one offering in the class. So the branch
   * that built the allowed-subject set was unreachable for anybody who had got
   * past the author check, and its own comment ("keeps them to their own
   * subject") described behaviour that no longer existed.
   *
   * Measured live before the fix, on a real school: Akinlabi Alex, who teaches
   * MATHEMATICS to SS1 Science A, created a PHYSICS lesson and a PHYSICS live
   * class in that room — 201 both times. Physics is Ehimen Success's.
   *
   * // GOTCHA that hid it: the spec asserting "cannot publish for a subject they
   * // do not teach" PASSED throughout, because its double answered a query
   * // selecting `classId` with rows shaped `{ subjectId }`. `classIdsTaughtBy`
   * // therefore collected `[undefined]`, `teachesClass` was false in the test
   * // and true in production, and the assertion held for the one reason that
   * // does not generalise. A double must model the CONTRACT.
   *
   * `null` subject is untagged — general class material, addressed to the whole
   * room — and stays open to any teacher of the class, which is what a form
   * tutor posts.
   */
  private async assertMayUseSubject(
    tx: TenantTx,
    p: Principal,
    classId: string,
    subjectId: string | null,
    act = "publish content for",
  ): Promise<void> {
    if (await this.mayUseSubject(tx, p, classId, subjectId)) return;
    throw new BadRequestException(`You can only ${act} a subject you teach in this class.`);
  }

  /**
   * The same question as a BOOLEAN, for the door that must not throw.
   *
   * `copyToArms` walks the arms of a stream and already SKIPS each one it
   * cannot write to, naming the reason — throwing halfway through would leave
   * some arms copied and some not, reported as a failure. So the rule needs
   * both shapes, and they are the same function rather than two, because a
   * predicate written twice is how the assert and the skip come to disagree
   * about who owns a subject.
   */
  private async mayUseSubject(
    tx: TenantTx,
    p: Principal,
    classId: string,
    subjectId: string | null,
  ): Promise<boolean> {
    if (!subjectId) return true;
    if (this.isSchoolWide(p)) return true;
    return teachesSubjectInClass(tx, p.userId, classId, subjectId);
  }

  /**
   * Can this caller SEE everything in the class — including drafts and quiz answer
   * keys — without necessarily being able to author it?
   *
   * The approver could not. `canAuthor` conflated "may write" with "sees
   * everything", and a principal is deliberately not in SCHOOL_WIDE_ROLES here
   * (CLAUDE.md: "Principal authors nothing by default but is the content APPROVER"),
   * so listing a class's content 404'd for them. `review()` delegates to the
   * workflow engine and never called this, which is why approving still worked —
   * the principal could approve content they had no way to open and read.
   *
   * Approving something you cannot see is the actual defect. So visibility follows
   * the APPROVAL permission, and authoring stays exactly where it was: every write
   * path goes through assertTeacherOfClass -> canAuthor, which this does not touch.
   */
  private async canSeeAll(tx: TenantTx, p: Principal, classId: string): Promise<boolean> {
    if (p.permissions.includes(LMS_PERMISSIONS.CONTENT_APPROVE)) return true;
    return this.canAuthor(tx, p, classId);
  }

  private async assertTeacherOfClass(tx: TenantTx, p: Principal, classId: string): Promise<void> {
    const cls = await tx.class.findFirst({ where: { id: classId }, select: { id: true } });
    if (!cls) throw new NotFoundException("Class not found");
    if (!(await this.canAuthor(tx, p, classId))) throw new NotFoundException("Class not found");
  }

  private async assertEnrolledOrGuardian(
    tx: TenantTx,
    p: Principal,
    classId: string,
    opts: { studentOnly?: boolean } = {},
  ): Promise<void> {
    await this.viewerOf(tx, p, classId, opts);
  }

  /**
   * WHO is reading a class they do not author: school-wide oversight, a PUPIL
   * on its roll, or a GUARDIAN of one or more pupils on it (and which). The
   * release / audience / unlock rules all need the answer, and it was being
   * computed and thrown away. 404 for anybody else, never 403.
   */
  private async viewerOf(
    tx: TenantTx,
    p: Principal,
    classId: string,
    opts: { studentOnly?: boolean } = {},
  ): Promise<{ kind: "wide" } | { kind: "pupil"; studentId: string } | { kind: "guardian"; childIds: string[] }> {
    if (this.isSchoolWide(p)) return { kind: "wide" };
    const enrolled = await tx.enrollment.findFirst({
      where: { status: "ACTIVE", classId, studentId: p.userId },
      select: { id: true },
    });
    if (enrolled) return { kind: "pupil", studentId: p.userId };
    if (!opts.studentOnly) {
      // A guardian of an enrolled child may read.
      const children = await tx.parentChild.findMany({
        where: { parentId: p.userId },
        select: { studentId: true },
      });
      if (children.length > 0) {
        const onRoll = (await tx.enrollment.findMany({
          where: { status: "ACTIVE", classId, studentId: { in: children.map((c: { studentId: string }) => c.studentId) } },
          select: { studentId: true },
        })) as Array<{ studentId: string }>;
        if (onRoll.length > 0) return { kind: "guardian", childIds: [...new Set(onRoll.map((e) => e.studentId))] };
      }
    }
    throw new NotFoundException("Content not found"); // 404, not 403
  }

  /** Assert the caller may READ this content; returns whether they are staff. */
  private async assertCanRead(tx: TenantTx, p: Principal, row: ContentRow): Promise<boolean> {
    const staff = await this.canSeeAll(tx, p, row.classId);
    if (staff) return true;
    // Non-staff: must be enrolled/guardian AND the content must be published.
    const viewer = await this.viewerOf(tx, p, row.classId);
    if (row.status !== "PUBLISHED") throw new NotFoundException("Content not found");

    // RELEASED, and SET FOR THIS READER. Scheduled work is not there yet and
    // work set for a classmate is not theirs — both 404 by id exactly as they
    // are absent from the list, or the list is cosmetic for anyone holding a
    // link. Oversight ("wide") sees what the school published, as before.
    if (viewer.kind !== "wide") {
      const who = viewer.kind === "pupil" ? [viewer.studentId] : viewer.childIds;
      if (!isReleased(row, new Date()) || !isSetFor(row, who)) throw new NotFoundException("Content not found");
    }

    // ...and a PUPIL must offer the subject it is tagged with. This is the
    // choke point the item read, the PDF download and the quiz endpoints all
    // pass through, so the rule lives here once rather than in three places —
    // otherwise hiding a row from the list while still serving it by id would
    // make the filter cosmetic for anyone holding a link.
    // 404, not 403: the existing convention, and it says nothing about whether
    // the material exists.
    // The rule decides for itself whom it applies to — this door used to
    // re-test `p.roles.includes("student")` on its own, which is the third
    // spelling of a condition that belongs in one place.
    await this.assertOffersSubject(tx, p, row.subjectId, "Content not found");

    // UNLOCK IN ORDER — a pupil only. 409 naming what to finish, not 404: the
    // pupil can see the item in their list, and denying what the screen has
    // already shown is a refusal that says something untrue.
    if (viewer.kind === "pupil") {
      const lock = (await this.locksForPupil(tx, viewer.studentId, [row])).get(row.id);
      if (lock) throw new ConflictException(lock);
    }
    return false;
  }

  /**
   * What ONE PUPIL can see: published, released, set for them, and a subject
   * they take (untagged always; every subject when no selection is approved —
   * the existing fail-open). The SAME predicate drives their to-do feed, the
   * unlock calculation and their guardian's view of them, so "can see",
   * "counts towards the lock" and "shown to the parent" cannot disagree.
   */
  private async pupilVisibleWhere(tx: TenantTx, studentId: string, now: Date): Promise<Record<string, unknown>> {
    const offered = await this.offeredSubjectIds(tx, studentId);
    return {
      AND: [
        { status: "PUBLISHED" },
        releasedWhere(now),
        audienceWhere([studentId]),
        ...(offered ? [{ OR: [{ subjectId: null }, { subjectId: { in: [...offered] } }] }] : []),
      ],
    };
  }

  /**
   * WORK FROM THIS PUPIL'S OWN TIME IN EACH CLASS.
   *
   * A class row is permanent — JSS2 is JSS2 every year — so its content
   * accumulates for the life of the school. Without this, a pupil promoted
   * into JSS2 in September was shown last year's JSS2 homework as MISSED, work
   * set before they arrived; and every to-do, progress and analytics read grew
   * with the school's AGE rather than its size. An item belongs to a pupil's
   * time in a class if it was created, released, announced or falls due since
   * their enrolment there began (`enrolledAt` is reset by the span trigger when
   * a pupil returns to a class).
   */
  private tenureWhere(enrolments: Array<{ classId: string; enrolledAt: Date }>): Record<string, unknown> {
    return {
      OR: enrolments.map((e) => ({
        classId: e.classId,
        // The INDEXABLE bound: (classId, createdAt) makes this a range read of
        // the pupil's own time in the class, not a scan of everything the class
        // ever held. Measured at 20,000 items in one class: a full scan of the
        // class without it. Nothing is prepared more than a year before a pupil
        // arrives and still meant for them.
        createdAt: { gte: new Date(e.enrolledAt.getTime() - PREPARED_AHEAD_MAX_MS) },
        OR: [
          { createdAt: { gte: e.enrolledAt } },
          { publishAt: { gte: e.enrolledAt } },
          { releaseNotifiedAt: { gte: e.enrolledAt } },
          { dueAt: { gte: e.enrolledAt } },
        ],
      })),
    };
  }

  /**
   * WHAT THIS PUPIL HAS DONE, by the one rule: a quiz when attempted, an
   * assignment when handed in, anything else when marked complete. Returned as
   * a predicate (to COUNT beyond a capped page) and a test (for each row).
   * Their activity is read from `since` on — their time in the class — so the
   * id lists stay the size of a pupil's year, not their schooling.
   */
  private async doneFor(
    tx: TenantTx,
    studentId: string,
    since: Date,
  ): Promise<{ where: Record<string, unknown>; has: (row: { id: string; type: string }) => boolean }> {
    const [prog, att, sub] = await Promise.all([
      tx.lmsProgress.findMany({ where: { studentId, status: "COMPLETED", completedAt: { gte: since } }, select: { contentId: true } }),
      tx.quizAttempt.findMany({ where: { studentId, createdAt: { gte: since } }, select: { contentId: true }, distinct: ["contentId"] }),
      tx.lmsSubmission.findMany({ where: { studentId, submittedAt: { gte: since } }, select: { contentId: true } }),
    ]);
    const ids = (rows: Array<{ contentId: string }>) => [...new Set(rows.map((r) => r.contentId))];
    const progress = new Set(ids(prog));
    const attempted = new Set(ids(att));
    const submitted = new Set(ids(sub));
    return {
      where: {
        OR: [
          { type: { notIn: ["QUIZ", "ASSIGNMENT"] }, id: { in: [...progress] } },
          { type: "QUIZ", id: { in: [...attempted] } },
          { type: "ASSIGNMENT", id: { in: [...submitted] } },
        ],
      },
      has: (row) =>
        row.type === "QUIZ" ? attempted.has(row.id) : row.type === "ASSIGNMENT" ? submitted.has(row.id) : progress.has(row.id),
    };
  }

  /** The same rule for one row, in memory (progress and analytics). */
  private inTenure(
    row: { createdAt: Date; publishAt: Date | null; releaseNotifiedAt: Date | null; dueAt: Date | null },
    enrolledAt: Date | undefined,
  ): boolean {
    if (!enrolledAt) return false;
    const t = enrolledAt.getTime();
    // The same bound the query uses, so the list and the count cannot differ.
    if (row.createdAt.getTime() < t - PREPARED_AHEAD_MAX_MS) return false;
    return [row.createdAt, row.publishAt, row.releaseNotifiedAt, row.dueAt].some((d) => !!d && d.getTime() >= t);
  }

  /** The evidence the unlock rule reads, for one pupil over some items. */
  private async evidenceFor(tx: TenantTx, studentId: string, contentIds: string[]): Promise<PupilEvidence> {
    if (contentIds.length === 0) return { completed: new Set(), quizBestPercent: new Map(), submitted: new Set() };
    const [done, attempts, subs] = await Promise.all([
      this.completedSet(tx, studentId, contentIds),
      tx.quizAttempt.findMany({
        where: { studentId, contentId: { in: contentIds } },
        select: { contentId: true, score: true, total: true },
      }) as Promise<Array<{ contentId: string; score: number; total: number }>>,
      tx.lmsSubmission.findMany({
        where: { studentId, contentId: { in: contentIds } },
        select: { contentId: true },
      }) as Promise<Array<{ contentId: string }>>,
    ]);
    const quizBestPercent = new Map<string, number>();
    for (const a of attempts) {
      const pct = a.total > 0 ? (a.score / a.total) * 100 : 0;
      quizBestPercent.set(a.contentId, Math.max(quizBestPercent.get(a.contentId) ?? 0, pct));
    }
    return { completed: done, quizBestPercent, submitted: new Set(subs.map((x) => x.contentId)) };
  }

  /**
   * Why each of `rows` is locked for this pupil, batched: one read of the
   * sequential modules involved, one of the items in them this pupil can see,
   * one evidence read. A row outside a sequential module is never locked.
   */
  private async locksForPupil(tx: TenantTx, studentId: string, rows: ContentRow[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const moduleIds = [...new Set(rows.map((r) => r.moduleId).filter((m): m is string => !!m))];
    if (moduleIds.length === 0) return out;
    const modules = (await tx.lmsModule.findMany({
      where: { id: { in: moduleIds }, sequential: true },
      select: { id: true, passPercent: true },
    })) as Array<{ id: string; passPercent: number | null }>;
    if (modules.length === 0) return out;
    const visible = await this.pupilVisibleWhere(tx, studentId, new Date());
    const items = (await tx.lmsContent.findMany({
      where: { AND: [visible, { moduleId: { in: modules.map((m) => m.id) } }] },
      select: { id: true, type: true, title: true, moduleId: true, moduleOrder: true, createdAt: true },
    })) as Array<{ id: string; type: string; title: string; moduleId: string; moduleOrder: number; createdAt: Date }>;
    const ev = await this.evidenceFor(tx, studentId, items.map((i) => i.id));
    for (const m of modules) {
      const reasons = lockReasons(items.filter((i) => i.moduleId === m.id), ev, m.passPercent);
      for (const [id, why] of reasons) out.set(id, why);
    }
    return out;
  }

  private async nameMap(tx: TenantTx, ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const users = await tx.user.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(users.map((u: { id: string; name: string }) => [u.id, u.name]));
  }

  /** Which of these content ids the student has marked complete. */
  private async completedSet(tx: TenantTx, studentId: string, contentIds: string[]): Promise<Set<string>> {
    if (contentIds.length === 0) return new Set();
    const rows = await tx.lmsProgress.findMany({
      where: { studentId, contentId: { in: contentIds }, status: "COMPLETED" },
      select: { contentId: true },
    });
    return new Set(rows.map((r: { contentId: string }) => r.contentId));
  }

  /** Draw the student's deterministic question subset (question-bank randomisation). */
  private pickForStudent(quiz: QuizDefDto, studentId: string, contentId: string): QuizDefDto {
    const seed = `${studentId}:${contentId}`;
    let questions = quiz.questions;
    // A drawn subset already comes back in the pupil's own order; a full paper
    // is reordered only when the teacher asked for it.
    if (quiz.drawCount && quiz.drawCount > 0) questions = pickQuestions(questions, seed, quiz.drawCount);
    else if (quiz.shuffleQuestions) questions = pickQuestions(questions, seed);
    // OPTIONS are shuffled for DISPLAY only: each MCQ carries the order to show
    // them in, as original indices, and the pupil answers with the original
    // index — so the answer key, the marking and every stored attempt are
    // exactly what they were.
    if (quiz.shuffleOptions) {
      questions = questions.map((q) =>
        q.type === "MCQ" && Array.isArray(q.options) && q.options.length > 1
          ? { ...q, optionOrder: shuffledIndices(`${seed}:${q.id}`, q.options.length) }
          : q,
      );
    }
    return questions === quiz.questions ? quiz : { ...quiz, questions };
  }

  /** Build the response DTO (author name pre-resolved by the caller). */
  private toDto(
    row: ContentRow,
    staff: boolean,
    authorName: string,
    completed = false,
    viewerId?: string,
    locked: string | null = null,
  ): LmsContentDto {
    let body = row.body as unknown as LmsContentBody;
    // LESSON: always emit normalised blocks. New lessons store `blocks`; legacy
    // `{html}` lessons are converted to plain-text paragraph blocks on read so
    // the wire (and the client) never receives raw HTML. // SECURITY
    if (row.type === "LESSON") {
      const raw = row.body as unknown as { blocks?: unknown; html?: unknown };
      const blocks = Array.isArray(raw.blocks)
        ? normalizeBlocks(raw.blocks)
        : htmlToBlocks(typeof raw.html === "string" ? raw.html : "");
      body = { kind: "LESSON", blocks };
    }
    // Redact the quiz answer key for non-staff, and draw their question subset.
    if (!staff && row.type === "QUIZ") {
      let quiz = (row.body as unknown as { quiz?: QuizDefDto }).quiz;
      if (quiz) {
        if (viewerId) quiz = this.pickForStudent(quiz, viewerId, row.id);
        body = { kind: "QUIZ", quiz: redactQuiz(quiz) };
      }
    }
    return {
      id: row.id,
      classId: row.classId,
      type: row.type as LmsContentType,
      title: row.title,
      status: row.status as LmsContentStatus,
      authorName,
      body,
      fileName: row.fileUploaded ? row.fileName : null,
      fileReady: row.fileUploaded,
      approvalRequestId: row.approvalRequestId,
      moduleId: row.moduleId,
      subjectId: row.subjectId,
      termId: row.termId,
      completed,
      publishAt: row.publishAt ?? null,
      dueAt: row.dueAt ?? null,
      // Staff only: a pupil is never shown who else was (or was not) given it.
      audienceStudentIds: staff ? (row.audienceStudentIds ?? []) : [],
      moduleOrder: row.moduleOrder ?? 0,
      locked,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /** A single author's display name within the current tx. */
  private async nameOf(tx: TenantTx, id: string): Promise<string> {
    return (await this.nameMap(tx, [id])).get(id) ?? "User";
  }

  private async log(
    tx: TenantTx,
    p: Principal,
    action: string,
    entityId: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.record(
      { actorId: p.userId, action, entity: "lms_content", entityId, schoolId: p.schoolId, metadata },
      tx,
    );
  }
}
