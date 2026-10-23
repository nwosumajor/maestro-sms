// =============================================================================
// TaskService — assign + track tasks
// =============================================================================
// Tenant-scoped (RLS). Managers/teachers (task.assign) create tasks, assign them
// to staff/students, change task status, and comment. Assignees (task.participate)
// see only tasks they created or are assigned to, update THEIR assignment status,
// upload a document (via the pluggable StorageProvider), and comment. Audited.
// =============================================================================

import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import type { PageDto, TaskAttachmentPresignDto, TaskDto } from "@sms/types";
import { decodeCursor, pageLimit, seekWhere, toPage } from "../common/keyset-cursor";
import { STORAGE_PROVIDER, type StorageProvider } from "../documents/storage.provider";
import { assertClaimedUpload, verifyAndSealUpload } from "../documents/verify-upload";
import { downloadFilename } from "../documents/safe-content-type";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantContext,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { whoHasLeft } from "../common/still-here";

const TASK_STATUSES = ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"];
const ASSIGNEE_STATUSES = ["ASSIGNED", "IN_PROGRESS", "SUBMITTED", "DONE"];

@Injectable()
export class TaskService {
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  // --- create / assign (managers) -------------------------------------------

  async createTask(
    p: Principal,
    input: { title: string; description?: string; dueAt?: string | null; assigneeIds: string[] },
  ): Promise<TaskDto> {
    if (input.assigneeIds.length === 0) throw new BadRequestException("at least one assignee is required");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const uniqueAssignees = [...new Set(input.assigneeIds)];
      const found = await tx.user.findMany({ where: { id: { in: uniqueAssignees } }, select: { id: true } });
      if (found.length !== uniqueAssignees.length) throw new BadRequestException("one or more assignees are not in this school");
      // Named all at once: refusing twelve people one at a time makes somebody
      // resubmit twelve times to discover the same list.
      const left = await whoHasLeft(tx, uniqueAssignees);
      if (left.length > 0) {
        throw new BadRequestException(
          `${left.join(", ")} ${left.length === 1 ? "has" : "have"} left the school and cannot be given a task.`,
        );
      }
      const task = await tx.task.create({
        data: {
          schoolId: p.schoolId,
          title: input.title,
          description: input.description ?? null,
          createdById: p.userId,
          status: "OPEN",
          dueAt: input.dueAt ? new Date(input.dueAt) : null,
        },
      });
      for (const assigneeId of uniqueAssignees) {
        await tx.taskAssignment.create({ data: { schoolId: p.schoolId, taskId: task.id, assigneeId, status: "ASSIGNED" } });
      }
      await this.log(tx, p, "task.create", task.id, { title: input.title, assignees: uniqueAssignees.length });
      return this.taskDto(tx, task.id, p.userId);
    });
  }

  /** Manager changes the overall task status (e.g. close it). */
  async setStatus(p: Principal, taskId: string, status: string): Promise<TaskDto> {
    if (!TASK_STATUSES.includes(status)) throw new BadRequestException("invalid status");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const task = await tx.task.findFirst({ where: { id: taskId } });
      if (!task) throw new NotFoundException("Task not found");
      // The creator, as the message says. `|| this.canAssign(p)` made that test
      // dead — task.assign is held school-wide by every teacher and manager —
      // so anybody could change (and read back) anybody's task (F77's sibling).
      // A task the caller cannot see is a 404, never a confirmation it exists.
      if (task.createdById !== p.userId) {
        if (!(await this.canSeeTask(tx, p, taskId))) throw new NotFoundException("Task not found");
        throw new ForbiddenException("Only the creator can change the task status");
      }
      await tx.task.update({ where: { id: taskId }, data: { status } });
      await this.log(tx, p, "task.status", taskId, { status });
      return this.taskDto(tx, taskId, p.userId);
    });
  }

  // --- assignee updates -----------------------------------------------------

  /** An assignee updates THEIR assignment status / note. */
  async updateMyAssignment(p: Principal, taskId: string, input: { status?: string; note?: string }): Promise<TaskDto> {
    if (input.status && !ASSIGNEE_STATUSES.includes(input.status)) throw new BadRequestException("invalid status");
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const assignment = await tx.taskAssignment.findFirst({ where: { taskId, assigneeId: p.userId } });
      if (!assignment) throw new NotFoundException("Task not found"); // 404, not 403 (no leak)
      await tx.taskAssignment.update({
        where: { id: assignment.id },
        data: { ...(input.status ? { status: input.status } : {}), ...(input.note !== undefined ? { note: input.note } : {}) },
      });
      await this.log(tx, p, "task.assignment.update", assignment.id, { status: input.status });
      return this.taskDto(tx, taskId, p.userId);
    });
  }

  /** Presign an upload URL for the caller's own assignment attachment. */
  async presignAttachment(
    p: Principal,
    taskId: string,
    input: { fileName: string; contentType: string; sizeBytes: number },
  ): Promise<TaskAttachmentPresignDto> {
    // The SAME rule as approval attachments and discipline evidence (PDF, JPEG
    // or PNG, 10 MB), refused before a link is minted. This accepted ANY type
    // and any size, and the confirm below never looked at the bytes.
    assertClaimedUpload(input);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const assignment = await tx.taskAssignment.findFirst({ where: { taskId, assigneeId: p.userId }, select: { id: true } });
      if (!assignment) throw new NotFoundException("Task not found");
      await this.assertTaskOpen(tx, taskId);
      const safe = input.fileName.replace(/[^A-Za-z0-9._-]/g, "_");
      const key = `tasks/${p.schoolId}/${taskId}/${p.userId}/${Date.now()}_${safe}`;
      const { url } = await this.storage.presignUpload({ key, contentType: input.contentType, sizeBytes: input.sizeBytes });
      return { url, key };
    });
  }

  /** Confirm the upload finished — record the key + name on the assignment. */
  async confirmAttachment(p: Principal, taskId: string, input: { key: string; fileName: string }): Promise<TaskDto> {
    const prefix = `tasks/${p.schoolId}/${taskId}/${p.userId}/`;
    if (!input.key.startsWith(prefix) || input.key.includes("..")) throw new BadRequestException("key does not match this assignment");
    // AN UPLOAD IS A CLAIM UNTIL THE SERVER LOOKS AT THE BYTES. This recorded
    // the key on the caller's word — a failed PUT still read as attached. The
    // shared verifier settles that the bytes arrived, fit, and are the type
    // they claim, OUTSIDE the transaction (it reads up to 10 MB).
    const assigned = await this.db.runAsTenant(this.ctx(p), (tx) =>
      tx.taskAssignment.findFirst({ where: { taskId, assigneeId: p.userId }, select: { id: true } }),
    );
    if (!assigned) throw new NotFoundException("Task not found");
    const verified = await verifyAndSealUpload(this.storage, input.key);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const assignment = await tx.taskAssignment.findFirst({ where: { taskId, assigneeId: p.userId } });
      if (!assignment) throw new NotFoundException("Task not found");
      await this.assertTaskOpen(tx, taskId);
      // The NAME is the browser's; the extension is the sniffed type's (F73), so a
      // PDF sent as `work.pdf.exe` is filed and offered as `work.pdf`.
      const attachmentName = downloadFilename(input.fileName, verified.contentType);
      await tx.taskAssignment.update({ where: { id: assignment.id }, data: { attachmentKey: verified.key, attachmentName } });
      // The trail names WHICH file — its sniffed type, size and fingerprint.
      await this.log(tx, p, "task.attachment", assignment.id, {
        fileName: attachmentName,
        contentType: verified.contentType,
        sizeBytes: verified.sizeBytes,
        sha256: verified.sha256,
      });
      return this.taskDto(tx, taskId, p.userId);
    });
  }

  /** A closed task's work is what was handed in: a file is not added to, or
   *  swapped on, a task its creator has already completed or cancelled. The
   *  board hides the control; this is the rule. */
  private async assertTaskOpen(tx: TenantTx, taskId: string): Promise<void> {
    const task = await tx.task.findFirst({ where: { id: taskId }, select: { status: true } });
    if (!task) throw new NotFoundException("Task not found");
    if (task.status === "COMPLETED" || task.status === "CANCELLED") {
      throw new ConflictException("This task has been closed, so its files can no longer change.");
    }
  }

  /** A signed download URL for an assignment's attachment (creator or the assignee). */
  async downloadAttachment(p: Principal, taskId: string, assignmentId: string): Promise<{ url: string }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const task = await tx.task.findFirst({ where: { id: taskId }, select: { createdById: true } });
      const assignment = await tx.taskAssignment.findFirst({ where: { id: assignmentId, taskId } });
      if (!task || !assignment || !assignment.attachmentKey) throw new NotFoundException("Attachment not found");
      // The person it was assigned to, or whoever set the task — the rule the
      // docs state (finding F77). `|| this.canAssign(p)` let any task.assign
      // holder — every teacher — download anybody's uploaded document by id.
      const allowed = assignment.assigneeId === p.userId || task.createdById === p.userId;
      if (!allowed) throw new NotFoundException("Attachment not found");
      // Offered under the name it was filed with, which already carries the
      // extension of what the bytes are; it used to download as "download".
      const { url } = await this.storage.presignDownload({
        key: assignment.attachmentKey,
        filename: assignment.attachmentName ?? undefined,
      });
      return { url };
    });
  }

  // --- comments -------------------------------------------------------------

  async comment(p: Principal, taskId: string, body: string): Promise<TaskDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const visible = await this.canSeeTask(tx, p, taskId);
      if (!visible) throw new NotFoundException("Task not found");
      await tx.taskComment.create({ data: { schoolId: p.schoolId, taskId, authorId: p.userId, body } });
      await this.log(tx, p, "task.comment", taskId, {});
      return this.taskDto(tx, taskId, p.userId);
    });
  }

  // --- reads ----------------------------------------------------------------

  /** Tasks the caller created or is assigned to, keyset-paginated. */
  async listTasks(p: Principal, opts: { cursor?: string; limit?: number } = {}): Promise<PageDto<TaskDto>> {
    const limit = pageLimit(opts.limit);
    const cursor = decodeCursor(opts.cursor);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const mine = await tx.taskAssignment.findMany({ where: { assigneeId: p.userId }, select: { taskId: true } });
      const assignedTaskIds = mine.map((a: { taskId: string }) => a.taskId);
      // The visibility rule is itself an OR, so the cursor's OR must be AND-ed
      // alongside it rather than spread (which would widen visibility).
      const rows = await tx.task.findMany({
        where: { AND: [{ OR: [{ createdById: p.userId }, { id: { in: assignedTaskIds } }] }, seekWhere(cursor)] },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      });
      const page = toPage(rows as Array<{ id: string; createdAt: Date }>, limit);
      const tasks = page.items as unknown as TaskRow[];
      if (tasks.length === 0) return { items: [], nextCursor: null };
      // Batch assignments/comments/names into ONE query each (was 4 queries per
      // task via taskDto — ~800 for a full 200-task board).
      const taskIds = tasks.map((t: { id: string }) => t.id);
      const assignments = (await tx.taskAssignment.findMany({
        where: { taskId: { in: taskIds } },
        orderBy: { createdAt: "asc" },
      })) as AssignmentRow[];
      const comments = (await tx.taskComment.findMany({
        where: { taskId: { in: taskIds } },
        orderBy: { createdAt: "asc" },
      })) as CommentRow[];
      const userIds = [
        ...new Set([
          ...tasks.map((t: { createdById: string }) => t.createdById),
          ...assignments.map((a) => a.assigneeId),
          ...comments.map((c) => c.authorId),
        ]),
      ];
      const users = await tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } });
      const nameOf = new Map(users.map((u: { id: string; name: string }) => [u.id, u.name]));
      const byTask = <T extends { taskId: string }>(rows: T[]) => {
        const m = new Map<string, T[]>();
        for (const r of rows) m.set(r.taskId, [...(m.get(r.taskId) ?? []), r]);
        return m;
      };
      const aByTask = byTask(assignments);
      const cByTask = byTask(comments);
      return {
        items: tasks.map((t) => mapTaskDto(t, aByTask.get(t.id) ?? [], cByTask.get(t.id) ?? [], nameOf, p.userId)),
        nextCursor: page.nextCursor,
      };
    });
  }

  // --- helpers --------------------------------------------------------------

  private async canSeeTask(tx: TenantTx, p: Principal, taskId: string): Promise<boolean> {
    const task = await tx.task.findFirst({ where: { id: taskId }, select: { createdById: true } });
    if (!task) return false;
    if (task.createdById === p.userId) return true;
    const a = await tx.taskAssignment.findFirst({ where: { taskId, assigneeId: p.userId }, select: { id: true } });
    return Boolean(a);
  }

  private async taskDto(tx: TenantTx, taskId: string, viewerId: string): Promise<TaskDto> {
    const t = await tx.task.findFirstOrThrow({ where: { id: taskId } });
    const assignments = await tx.taskAssignment.findMany({ where: { taskId }, orderBy: { createdAt: "asc" } });
    const comments = await tx.taskComment.findMany({ where: { taskId }, orderBy: { createdAt: "asc" } });
    const userIds = [
      ...new Set([
        t.createdById,
        ...assignments.map((a: { assigneeId: string }) => a.assigneeId),
        ...comments.map((c: { authorId: string }) => c.authorId),
      ]),
    ];
    const users = await tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } });
    const nameOf = new Map(users.map((u: { id: string; name: string }) => [u.id, u.name]));
    return mapTaskDto(t as TaskRow, assignments as AssignmentRow[], comments as CommentRow[], nameOf, viewerId);
  }

  private log(tx: TenantTx, p: Principal, action: string, entityId: string, metadata: Record<string, unknown>) {
    return this.audit.record(
      { actorId: p.userId, action, entity: "task", entityId, schoolId: p.schoolId, metadata },
      tx,
    );
  }
}

type TaskRow = {
  id: string;
  title: string;
  description: string | null;
  createdById: string;
  status: string;
  dueAt: Date | null;
  createdAt: Date;
};
type AssignmentRow = {
  id: string;
  taskId: string;
  assigneeId: string;
  status: string;
  note: string | null;
  attachmentName: string | null;
  attachmentKey: string | null;
};
type CommentRow = { id: string; taskId: string; authorId: string; body: string; createdAt: Date };

/**
 * Pure task-row → DTO. Assignments, comments and display names are supplied by
 * the caller — fetched once for a single task (taskDto) or batched across the
 * board (listTasks) — so listing never fans out into a per-task query storm.
 */
function mapTaskDto(
  t: TaskRow,
  assignments: AssignmentRow[],
  comments: CommentRow[],
  nameOf: Map<string, string>,
  viewerId: string,
): TaskDto {
  const myAssignment = assignments.find((a) => a.assigneeId === viewerId);
  return {
    id: t.id,
    title: t.title,
    description: t.description,
    createdById: t.createdById,
    createdByName: nameOf.get(t.createdById) ?? "",
    status: t.status,
    dueAt: t.dueAt,
    assignees: assignments.map((a) => ({
      id: a.id,
      assigneeId: a.assigneeId,
      assigneeName: nameOf.get(a.assigneeId) ?? "",
      status: a.status,
      note: a.note,
      attachmentName: a.attachmentName,
      hasAttachment: Boolean(a.attachmentKey),
    })),
    comments: comments.map((c) => ({
      id: c.id,
      authorId: c.authorId,
      authorName: nameOf.get(c.authorId) ?? "",
      body: c.body,
      createdAt: c.createdAt,
    })),
    myStatus: myAssignment?.status ?? null,
    createdAt: t.createdAt,
  };
}
