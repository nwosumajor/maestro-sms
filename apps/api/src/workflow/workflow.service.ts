// =============================================================================
// WorkflowService — the approval state machine (single- AND multi-stage)
// =============================================================================
// Deterministic transitions only (WORKFLOW_TRANSITIONS). Every transition writes
// an immutable WorkflowAuditLog row (old/new state, initiator, approver,
// comments). Tenant-isolated (RLS); reviewers cannot act on their OWN request
// (separation of duties); not-visible -> 404.
//
// MULTI-STAGE: a request may carry an ordered `stages` chain (e.g. the staff
// leave chain head → HR → principal). An APPROVE advances `currentStage` and
// stays PENDING_REVIEW until the LAST stage finalizes to APPROVED. Each stage's
// approver must hold that stage's granular permission AND must not have acted on
// the request before (so every stage is decided by a different person). On the
// terminal state a finalized-hook fan-out runs IN-TX (HR leave reacts there).
// =============================================================================

import {
  BadRequestException,
  ConflictException,
  GoneException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@sms/db";
import { randomUUID } from "node:crypto";
import { NotificationService } from "../notifications/notification.service";
import { STORAGE_PROVIDER, type StorageProvider } from "../documents/storage.provider";
import { assertClaimedUpload, safeFileSegment, verifyAndSealUpload, verifyUploadedFile } from "../documents/verify-upload";
import { clearPendingUpload, recordPendingUpload } from "../documents/pending-upload";
import {
  CUSTOM_CHAIN_MAX_STAGES,
  CUSTOM_CHAIN_MIN_STAGES,
  STAGED_WORKFLOW_TYPES,
  WORKFLOW_PAGE_SIZE,
  canDecideWorkflowNow,
  workflowSubjectHref,
  STAFF_REQUEST_CHAIN,
  WORKFLOW_PERMISSIONS,
  WORKFLOW_TRANSITIONS,
  MAX_WORKFLOW_ATTACHMENTS,
  RESTRICTED_ATTACHMENT_TYPES,
  attachmentRetainUntil,
  WORKFLOW_ATTACHMENT_RETENTION_YEARS,
  HR_PERMISSIONS,
  WORKFLOW_ATTACHMENT_EDITABLE_STATES,
  type WorkflowAttachmentDto,
  type WorkflowAttachmentPresignDto,
  type WorkflowAction,
  type WorkflowApproverOptionDto,
  type WorkflowPageDto,
  type RecordedApproval,
  type WorkflowDetailDto,
  type WorkflowStage,
  type WorkflowState,
  type WorkflowType,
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
import { holdersOf, noApproverAtAllMessage, noSecondApproverMessage } from "../common/approvers";
import { WorkflowHooksService } from "./workflow-hooks.service";
import { likeLiteral } from "../common/like-literal";

/**
 * How many pending requests the `mine` queue reads at a time, and the point at
 * which it stops and says the total is a floor.
 *
 * The queue used to read one capped window of 500 and call what it found "the
 * total". A school in its fourth year with 666 undecided requests was told 500,
 * and the 166 oldest — the people who had waited longest — were unreachable at
 * any page. Scanning replaces the cap; these bound the scan itself, and hitting
 * the second one is REPORTED rather than rounded away.
 */
const MINE_SCAN_BATCH = 500;
const MINE_SCAN_MAX = 20_000;

const REVIEW_PERMS = new Set(["workflow.review", "workflow.veto"]);

interface StageApproval {
  stageKey: string;
  approverId: string;
  at: string;
  /** True when the approver's authority for this stage came from an elevation
   *  grant rather than their role — the cover case. Recorded because the trail
   *  should show that a stand-in decided it, not merely who. */
  viaElevation?: boolean;
  /** SHA-256 of each attachment present when the stage was decided. */
  attachmentHashes?: string[];
}

interface RequestRow {
  id: string;
  type: string;
  /** Named so the notice can say WHICH request is waiting. */
  title: string;
  state: WorkflowState;
  initiatorId: string;
  payload: unknown;
  stages: unknown;
  currentStage: number;
  approvals: unknown;
  createdAt: Date;
  /** Bumped by every transition; on a decided request, when it was decided. */
  updatedAt: Date;
}

@Injectable()
export class WorkflowService {
  private readonly logger = new Logger("Workflow");
  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    private readonly hooks: WorkflowHooksService,
    // The engine tells whoever must act next. NotificationModule imports only
    // BullModule and PaymentsModule, and neither reaches Workflow, so this
    // cannot close a cycle — the failure a cycle causes is Nest refusing to
    // boot, which no unit test would catch.
    private readonly notifications: NotificationService,
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
  ) {}

  private ctx(p: Principal): TenantContext {
    return { schoolId: p.schoolId, userId: p.userId };
  }
  private isReviewer(p: Principal): boolean {
    return p.permissions.some((perm) => REVIEW_PERMS.has(perm));
  }

  /**
   * WHO MAY READ A REQUEST — and therefore its attachments. One rule for the
   * request and its files, so an approver can never be shown a request whose
   * documents then refuse them.
   *
   * The initiator; a general reviewer (`workflow.review` / `workflow.veto`);
   * whoever holds the CURRENT stage's permission (a stage lent by an elevation
   * grant need not come with `workflow.review`, and a stage-holder must be able
   * to open its own door); and anyone who has already decided a stage.
   */
  /**
   * `canReadRequest`, as a WHERE clause, for a caller who is not a general
   * reviewer. The current stage lives inside the `stages` JSON at the index
   * `currentStage`, which Prisma cannot address — so the ids awaiting one of
   * the caller's permissions come from one raw query (RLS confines it to the
   * tenant; PENDING_REVIEW only, so it is bounded by live work, not history).
   */
  private async stageHolderScope(tx: TenantTx, p: Principal): Promise<Prisma.WorkflowRequestWhereInput> {
    const perms = [...new Set(p.permissions)];
    const awaiting = perms.length
      ? await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM "workflow_request"
          WHERE state = 'PENDING_REVIEW'
            AND jsonb_typeof(stages) = 'array'
            AND (stages -> "currentStage") ->> 'permission' = ANY(${perms}::text[])`
      : [];
    return {
      OR: [
        { initiatorId: p.userId },
        ...(awaiting.length ? [{ id: { in: awaiting.map((r) => r.id) } }] : []),
        { approvals: { array_contains: [{ approverId: p.userId }] } },
      ],
    };
  }

  private canReadRequest(p: Principal, req: { initiatorId: string; stages: unknown; currentStage: number; approvals: unknown }): boolean {
    if (req.initiatorId === p.userId || this.isReviewer(p)) return true;
    const stages = (req.stages as WorkflowStage[] | null) ?? [];
    const current = stages[req.currentStage];
    if (current && p.permissions.includes(current.permission)) return true;
    return ((req.approvals as StageApproval[] | null) ?? []).some((a) => a.approverId === p.userId);
  }

  /**
   * Refuse a chain that nobody could ever decide.
   *
   * EVERY stage, not just the first: dying at stage two is just as dead, and
   * the point is to say so while the person is still standing there. A ROUTED
   * stage names its approver, but `review` already falls back to the permission
   * once that person has left, so the permission is the question either way.
   * The INITIATOR does not count — separation of duties makes "the only holder
   * is the person asking" the same dead end as an empty stage.
   *
   * The two messages are different facts and the wrong one sends an
   * administrator hunting for somebody who does not exist.
   */
  private async assertChainCanBeDecided(
    tx: TenantTx,
    stages: WorkflowStage[],
    initiatorId: string,
  ): Promise<void> {
    for (const stage of stages) {
      const holders = await holdersOf(tx, stage.permission);
      if (!holders.some((id) => id !== initiatorId)) {
        const what = `The "${stage.label}" stage`;
        throw new BadRequestException(
          holders.length === 0
            ? noApproverAtAllMessage(what, stage.permission)
            : noSecondApproverMessage(what, stage.permission),
        );
      }
    }
  }

  async createRequest(
    p: Principal,
    input: {
      type: WorkflowType;
      title: string;
      payload: unknown;
      stages?: WorkflowStage[];
      /** Initiator-routed chain: 2–3 named senior staff (workflow.review
       *  holders). Ignored when a system caller supplies `stages` — fixed
       *  system chains (GRADE_PUBLISH, FEE_SCHEDULE) can never be re-routed. */
      approverIds?: string[];
    },
  ) {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // Precedence: explicit system chain > initiator-routed chain > the
      // standard chain for staged types > single-stage.
      let stages: WorkflowStage[];
      if (input.stages) {
        stages = input.stages;
      } else if (input.approverIds && input.approverIds.length > 0) {
        stages = await this.buildCustomChain(tx, p, input.approverIds);
      } else {
        stages = STAGED_WORKFLOW_TYPES.has(input.type) ? STAFF_REQUEST_CHAIN : [];
      }
      // CHECKED HERE, BEFORE ANYTHING IS WRITTEN.
      //
      // The check used to live only at SUBMIT. But all eleven callers create
      // and then submit in SEPARATE transactions — `requestLeave` is three —
      // so a refusal at submit left behind a DRAFT request AND the caller's own
      // row: the teacher saw an error AND a leave application sitting at
      // "Pending", which nobody could review and nobody could even submit. The
      // guard against silence was creating some.
      //
      // Refusing at create makes that impossible for every caller at once, and
      // the submit check stays as the backstop for a DRAFT that was raised
      // while the school still had a head teacher.
      if (stages.length > 0) await this.assertChainCanBeDecided(tx, stages, p.userId);

      const req = await tx.workflowRequest.create({
        data: {
          schoolId: p.schoolId,
          type: input.type,
          title: input.title,
          payload: (input.payload ?? {}) as Prisma.InputJsonValue,
          state: "DRAFT",
          stages: stages as unknown as Prisma.InputJsonValue,
          currentStage: 0,
          approvals: [] as unknown as Prisma.InputJsonValue,
          initiatorId: p.userId,
        },
      });
      await this.writeAudit(tx, {
        schoolId: p.schoolId,
        requestId: req.id,
        initiatorId: p.userId,
        // NAMES ITS ACTOR. This column feeds ONLY `trail[].actorName` — it is
        // read in exactly one place and the maker-checker EVIDENCE comes from
        // the separate `approvals` JSON — so leaving it null on the rows the
        // initiator writes bought nothing and cost the trail a name.
        approverId: p.userId,
        oldState: null,
        newState: "DRAFT",
        comments: "created",
      });
      return req;
    });
  }

  /** Build an initiator-routed chain from named senior staff. Each pick must be
   *  a DIFFERENT in-tenant holder of workflow.review, and never the initiator
   *  (separation of duties starts at routing time). */
  private async buildCustomChain(
    tx: TenantTx,
    p: Principal,
    approverIds: string[],
  ): Promise<WorkflowStage[]> {
    if (
      approverIds.length < CUSTOM_CHAIN_MIN_STAGES ||
      approverIds.length > CUSTOM_CHAIN_MAX_STAGES
    ) {
      throw new BadRequestException(
        `Pick ${CUSTOM_CHAIN_MIN_STAGES} or ${CUSTOM_CHAIN_MAX_STAGES} approvers for a routed request`,
      );
    }
    if (new Set(approverIds).size !== approverIds.length) {
      throw new BadRequestException("Each approval stage must be a different person");
    }
    if (approverIds.includes(p.userId)) {
      throw new BadRequestException("You cannot route an approval stage to yourself");
    }
    // Every pick must be reviewer-capable (role carrying workflow.review) —
    // RLS scopes the lookup to the caller's school, so a cross-tenant id
    // simply doesn't resolve (404-equivalent: rejected as not eligible).
    const eligible = await tx.user.findMany({
      where: {
        id: { in: approverIds },
        // ON ROLL. Routing a stage to somebody who has already left creates a
        // request that is stuck the moment it is submitted. The review path
        // now falls back when an approver leaves AFTER routing, but there is
        // no reason to allow it at the outset.
        status: "ACTIVE",
        roles: {
          some: {
            role: {
              permissions: {
                some: { permission: { key: WORKFLOW_PERMISSIONS.REVIEW } },
              },
            },
          },
        },
      },
      select: { id: true, name: true },
    });
    const byId = new Map(eligible.map((u) => [u.id, u.name]));
    const missing = approverIds.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new BadRequestException(
        "Every approver must be a senior staff member with review rights",
      );
    }
    // Order is the initiator's chosen route; the stage gate is the NAMED person
    // (permission stays the coarse review gate they already hold).
    return approverIds.map((id, i) => ({
      key: `ROUTE_${i + 1}`,
      label: byId.get(id)!,
      permission: WORKFLOW_PERMISSIONS.REVIEW,
      approverId: id,
      approverName: byId.get(id)!,
    }));
  }

  /** Senior staff the caller may route approval stages to: in-tenant holders of
   *  workflow.review (principal, school_admin, head_teacher, head_admin,
   *  hr_manager), excluding the caller themselves. */
  async listEligibleApprovers(p: Principal): Promise<WorkflowApproverOptionDto[]> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const users = await tx.user.findMany({
        where: {
          id: { not: p.userId },
          // Never offer somebody who has left as an approver — the picker is
          // where the bad choice would be made.
          status: "ACTIVE",
          roles: {
            some: {
              role: {
                permissions: {
                  some: { permission: { key: WORKFLOW_PERMISSIONS.REVIEW } },
                },
              },
            },
          },
        },
        select: {
          id: true,
          name: true,
          roles: { select: { role: { select: { name: true } } } },
        },
        orderBy: { name: "asc" },
      });
      return users.map((u) => ({
        id: u.id,
        name: u.name,
        roles: u.roles.map((r) => r.role.name),
      }));
    });
  }

  /** Initiator submits (DRAFT|REVISION_REQUESTED -> PENDING_REVIEW). */
  async submit(p: Principal, id: string, comments?: string) {
    return this.transition(p, id, "SUBMIT", comments, { mustBeInitiator: true });
  }

  /** Reviewer approves / rejects / requests revision on a PENDING_REVIEW request. */
  async review(p: Principal, id: string, action: WorkflowAction, comments?: string) {
    if (action !== "APPROVE" && action !== "REJECT" && action !== "REQUEST_REVISION") {
      throw new BadRequestException("Invalid review action");
    }
    // A REVISION REQUEST IS AN INSTRUCTION, so it has to say something.
    //
    // The other decisions are complete without a comment: an approval speaks for
    // itself and a rejection ends the matter. Sending something BACK does not —
    // it asks the initiator to change something, and only the reviewer knows
    // what. Without a reason the notice reads "your request was sent back for
    // changes" and the person who must act next has to go and ask.
    //
    // Same rule, and the same sentence, as declining a parent's meeting request:
    // "Say why, so the parent knows what to do next."
    if (action === "REQUEST_REVISION" && !comments?.trim()) {
      throw new BadRequestException(
        "Say what needs to change, so the person who raised this knows what to do next.",
      );
    }
    return this.transition(p, id, action, comments, { mustNotBeInitiator: true });
  }

  /** Board veto: override an APPROVED request to REJECTED. */
  async veto(p: Principal, id: string, comments?: string) {
    return this.transition(p, id, "VETO", comments, {});
  }

  // --- reads (scoped) --------------------------------------------------------
  /**
   * One page of the approvals register — filtered, searchable, paged.
   *
   * It used to return the 500 most recent, unfiltered: fine for a queue of live
   * work, wrong for the register a school reads its maker-checker record from.
   * At 702 requests the oldest reachable was three weeks old and nothing could
   * reach what came before it.
   *
   * `mine` is served differently on purpose. Whether a request awaits YOU
   * depends on the current stage's permission, which lives inside a JSON column
   * — not something to filter on in SQL. But it only ever applies to
   * PENDING_REVIEW rows, and those are bounded by what the school is actually
   * working on rather than by its history, so that set is read (still capped)
   * and narrowed in memory. History is paged in the database, where it grows.
   */
  async listRequests(
    p: Principal,
    opts: { type?: string; state?: string; q?: string; page?: number; mine?: boolean | undefined } = {},
  ): Promise<WorkflowPageDto> {
    // Pure read → replica path (Phase 1). scale: reviewers see the whole tenant's
    // requests, which grows without bound over time — cap to the most-recent page.
    return this.db.runAsTenantReadOnly(this.ctx(p), async (tx) => {
      // Reviewers/board see all in-tenant. Everyone else sees what `canReadRequest`
      // lets them open — and nothing narrower: what they RAISED, every pending
      // request whose CURRENT stage they hold, and every request they already
      // decided a stage of.
      //
      // This read `{ initiatorId }` alone, so a stage holder without
      // `workflow.review` — the bursar, whose `fee.approve` IS the stage on the
      // money-control and fee-schedule chains — had a queue that never showed
      // them the requests waiting on them: decidable by id through the API, and
      // invisible on the one screen that offers the decision. A stage-holder must
      // open its own door, and first it has to be able to SEE it.
      const scope = this.isReviewer(p) ? {} : await this.stageHolderScope(tx, p);
      const q = opts.q?.trim();
      const where = {
        ...scope,
        ...(opts.type ? { type: opts.type } : {}),
        // `mine` is only ever about live work; an explicit state still wins for
        // anyone browsing history.
        ...(opts.mine ? { state: "PENDING_REVIEW" } : opts.state ? { state: opts.state } : {}),
        ...(q ? { title: { contains: likeLiteral(q), mode: "insensitive" as const } } : {}),
      };
      const page = Math.max(1, Math.floor(opts.page ?? 1));
      // THE CAP WAS THE ANSWER, AND IT WAS WRONG.
      //
      // `mine` used to read the 500 most-recent PENDING_REVIEW rows and narrow
      // them in memory, on the reasoning that live work is "bounded by what the
      // school is actually working on rather than by its history". Three years
      // of data says otherwise: a request leaves PENDING_REVIEW only when
      // somebody DECIDES it, and some never are — a leave request overtaken by
      // events, a fee schedule nobody finished. The undecided pile up.
      //
      // Measured on a school in its fourth year with 666 pending, all of them
      // at this approver's stage: the queue reported a total of **500** — the
      // cap, presented as a count — and 166 requests awaiting them could not be
      // reached at any page. They were the OLDEST, which is exactly the row a
      // review queue exists to surface, and each one answered 200 when asked
      // for by id. The data was there; only the queue dropped it.
      //
      // So it SCANS instead, oldest-first, in batches, applying the one shared
      // predicate to each — no second copy of the rule in SQL, and no cap
      // standing in for a count. A school's undecided work is finite by nature;
      // if it ever were not, `scanExhausted` says so rather than rounding down
      // in silence.
      const rows = opts.mine
        ? []
        : await tx.workflowRequest.findMany({
            where,
            orderBy: { createdAt: "desc" },
            skip: (page - 1) * WORKFLOW_PAGE_SIZE,
            take: WORKFLOW_PAGE_SIZE as number,
          });
      const total = opts.mine ? 0 : await tx.workflowRequest.count({ where });

      /**
       * Turn a batch of rows into items, including `awaitingMe` and `stalled`.
       *
       * A FUNCTION OF A BATCH, because the `mine` queue now scans rather than
       * reading one capped window — and its two lookups (who is still here, who
       * holds each pending stage) must be asked per batch rather than once for
       * a page that no longer exists.
       */
      const enrich = async (batch: typeof rows) => {
        // A ROUTED stage names one approver, and the engine lets anyone eligible
        // act once that person has LEFT. Deciding `awaitingMe` needs to know
        // which of them are still here — asked ONCE for the whole page rather
        // than per row, and only for rows where it can change the answer.
        const routedElsewhere = [
          ...new Set(
            batch
              .filter((r) => r.state === "PENDING_REVIEW")
              .map((r) => ((r.stages as WorkflowStage[] | null) ?? [])[r.currentStage]?.approverId)
              .filter((id): id is string => !!id && id !== p.userId),
          ),
        ];
        const stillHere = new Set<string>(
          routedElsewhere.length
            ? (
                (await tx.user.findMany({
                  where: { id: { in: routedElsewhere }, status: "ACTIVE" },
                  select: { id: true },
                })) as Array<{ id: string }>
              ).map((u) => u.id)
            : [],
        );

        // WHICH PENDING REQUESTS CAN NOBODY MOVE.
        //
        // Raising a request into an undecidable chain is refused now. That says
        // nothing about the ones already in flight: a school whose head teacher
        // leaves in October strands every request sitting at that stage, and the
        // applicant goes on seeing "pending" with nothing anywhere — no person,
        // page or sweep — to say otherwise. The guard prevents new dead ends; a
        // school still needs to be able to SEE the ones it already has.
        //
        // One query per DISTINCT stage permission on the page, which in practice
        // is two or three, rather than one per row.
        const pendingPermissions = [
          ...new Set(
            batch
              .filter((r) => r.state === "PENDING_REVIEW")
              .map((r) => ((r.stages as WorkflowStage[] | null) ?? [])[r.currentStage]?.permission)
              .filter((k): k is NonNullable<typeof k> => !!k),
          ),
        ];
        const holdersByPermission = new Map<string, string[]>();
        for (const permission of pendingPermissions) {
          holdersByPermission.set(permission, await holdersOf(tx, permission));
        }

        // Files per request — ONE grouped count for the batch, never one per row.
        const fileCounts = new Map<string, number>(
          batch.length
            ? (
                (await tx.workflowAttachment.groupBy({
                  by: ["requestId"],
                  where: { requestId: { in: batch.map((r) => r.id) } },
                  _count: { _all: true },
                })) as unknown as Array<{ requestId: string; _count: { _all: number } }>
              ).map((g) => [g.requestId, g._count._all] as [string, number])
            : [],
        );

        return batch.map((r) => {
          const stages = (r.stages as WorkflowStage[] | null) ?? [];
          const pending = r.state === "PENDING_REVIEW" ? (stages[r.currentStage]?.label ?? null) : null;
          return {
            id: r.id,
            type: r.type,
            title: r.title,
            state: r.state,
            initiatorId: r.initiatorId,
            createdAt: r.createdAt,
            currentStage: r.currentStage,
            stageCount: stages.length,
            stageLabel: pending,
            // ONE named field, never the raw payload. An approver needs the facts
            // behind a request — a title alone is not enough to decide on, least
            // of all one that ends a child's access — but payloads carry ids and
            // whatever a future type puts there, so only a summary a service
            // deliberately wrote for the approver is surfaced.
            summary: (r.payload as { summary?: unknown } | null)?.summary
              ? String((r.payload as { summary: unknown }).summary).slice(0, 300)
              : null,
            link: workflowSubjectHref(r.type, r.payload),
            attachmentCount: fileCounts.get(r.id) ?? 0,
            // Whether this caller can act on it NOW — the same rule the engine
            // enforces, so the page stops offering buttons that 403.
            awaitingMe: canDecideWorkflowNow(
              {
                state: r.state,
                initiatorId: r.initiatorId,
                currentStage: r.currentStage,
                stages,
                approvals: (r.approvals as RecordedApproval[] | null) ?? [],
              },
              p,
              !stages[r.currentStage]?.approverId || stillHere.has(stages[r.currentStage]?.approverId ?? ""),
            ),
            // Nobody can move this one. Its current stage's permission is held by
            // nobody still at the school — or only by the person who raised it,
            // which separation of duties makes the same thing.
            stalled:
              !!pending &&
              !(holdersByPermission.get(stages[r.currentStage]?.permission ?? "") ?? []).some(
                (id) => id !== r.initiatorId,
              ),
          };
        });
      };

      if (opts.mine) {
        // OLDEST FIRST, and every one of them.
        //
        // A queue is worked oldest-first — the request that has waited longest
        // is the one somebody is waiting on — and the old order made the cap
        // drop precisely those. Scanned in batches until the pending work runs
        // out, applying the SAME predicate the engine enforces.
        const waiting: Awaited<ReturnType<typeof enrich>> = [];
        let scanned = 0;
        let scanExhausted = false;
        for (;;) {
          const batch = await tx.workflowRequest.findMany({
            where,
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            skip: scanned,
            take: MINE_SCAN_BATCH,
          });
          if (batch.length === 0) {
            scanExhausted = true;
            break;
          }
          scanned += batch.length;
          waiting.push(...(await enrich(batch)).filter((i) => i.awaitingMe));
          if (batch.length < MINE_SCAN_BATCH) {
            scanExhausted = true;
            break;
          }
          // A school with more undecided work than this has a problem no queue
          // can fix, and the count below says the total is a FLOOR rather than
          // quietly rounding it down.
          if (scanned >= MINE_SCAN_MAX) break;
        }
        return {
          items: waiting.slice((page - 1) * WORKFLOW_PAGE_SIZE, page * WORKFLOW_PAGE_SIZE),
          total: waiting.length,
          page,
          pageSize: WORKFLOW_PAGE_SIZE,
          // False only where the scan stopped short: the caller is told the
          // total is at least this, never handed a cap dressed as a count.
          totalIsExact: scanExhausted,
        };
      }
      return { items: await enrich(rows), total, page, pageSize: WORKFLOW_PAGE_SIZE, totalIsExact: true };
    });
  }

  /**
   * The whole story of one request: the chain as designed, who decided each
   * stage, and the immutable trail.
   *
   * It used to return the raw row and the raw trail, and NO PAGE CALLED IT — so
   * a school could see a request was pending and act on it, but could never
   * afterwards see who approved which stage. A maker-checker record that cannot
   * be read is most of the way to not having one.
   *
   * The field this was really missing is `viaElevation`. The engine records it
   * on every approval — "the trail should show that a stand-in decided it, not
   * merely who", says the comment where it is written — into a JSON column
   * nothing read, so a stage approved under a temporary grant looked identical
   * to one approved by the person who holds that authority every day.
   *
   * Same scope as before: a reviewer, or the initiator of this request. 404 for
   * anyone else, never 403.
   */
  async getRequest(p: Principal, id: string): Promise<WorkflowDetailDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const req = (await tx.workflowRequest.findFirst({ where: { id } })) as RequestRow | null;
      if (!req) throw new NotFoundException("Request not found");
      if (!this.canReadRequest(p, req)) {
        throw new NotFoundException("Request not found"); // 404, not 403
      }
      const mayOpen = this.canReadAttachments(p, req);
      const attachments = mayOpen ? await this.attachmentDtos(tx, id) : [];
      const attachmentsRestricted =
        !mayOpen && (await tx.workflowAttachment.count({ where: { requestId: id } })) > 0;
      const trail = (await tx.workflowAuditLog.findMany({
        where: { requestId: id },
        orderBy: { timestamp: "asc" },
      })) as Array<{
        timestamp: Date;
        approverId: string | null;
        initiatorId: string;
        oldState: string;
        newState: string;
        comments: string | null;
      }>;

      const stages = (req.stages as WorkflowStage[] | null) ?? [];
      const approvals = (req.approvals as StageApproval[] | null) ?? [];
      // One lookup for every person named anywhere in the story.
      const ids = [
        ...new Set(
          [
            req.initiatorId,
            ...approvals.map((a) => a.approverId),
            ...stages.map((st) => st.approverId).filter(Boolean),
            ...trail.map((t) => t.approverId).filter(Boolean),
          ].filter((v): v is string => !!v),
        ),
      ];
      const people = (await tx.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true },
      })) as Array<{ id: string; name: string }>;
      const nameOf = new Map(people.map((u) => [u.id, u.name]));

      const approvalByStage = new Map(approvals.map((a) => [a.stageKey, a]));
      return {
        id: req.id,
        type: req.type,
        state: req.state,
        initiatorId: req.initiatorId,
        initiatorName: nameOf.get(req.initiatorId) ?? "Unknown",
        createdAt: req.createdAt,
        // Same rule as the inbox list: only a summary a SERVICE wrote, never
        // the raw payload, whatever a future type puts in there.
        summary: (req.payload as { summary?: unknown } | null)?.summary
          ? String((req.payload as { summary: unknown }).summary).slice(0, 300)
          : null,
        currentStage: req.currentStage,
        stageCount: stages.length,
        stages: stages.map((st) => {
          const decided = approvalByStage.get(st.key);
          return {
            key: st.key,
            label: st.label,
            routedToName: st.approverId ? nameOf.get(st.approverId) ?? st.approverName ?? null : null,
            decidedBy: decided
              ? {
                  stageKey: decided.stageKey,
                  stageLabel: st.label,
                  approverId: decided.approverId,
                  approverName: nameOf.get(decided.approverId) ?? "Unknown",
                  at: new Date(decided.at),
                  viaElevation: decided.viaElevation === true,
                  attachmentHashes: decided.attachmentHashes ?? [],
                }
              : null,
          };
        }),
        trail: trail.map((t) => ({
          at: t.timestamp,
          actorName: t.approverId ? nameOf.get(t.approverId) ?? null : null,
          oldState: t.oldState,
          newState: t.newState,
          comments: t.comments,
        })),
        attachments,
        attachmentsRestricted,
        attachmentsRetainUntil: attachmentRetainUntil(req.state, req.updatedAt),
        canEditAttachments: this.attachmentsEditable(p, req),
      };
    });
  }

  // --- attachments ------------------------------------------------------------
  //
  // A file the INITIATOR attaches for the approvers to see. Flow: presign
  // (browser PUTs straight to storage) → confirm (the server reads the bytes:
  // arrived, fit, the type they claim — `verifyUploadedFile`) → a row. Frozen
  // once under review; the record of each approval carries the files' hashes.

  /**
   * WHO MAY OPEN A REQUEST'S FILES. For most types, whoever may read the
   * request. For a RESTRICTED type (leave — a sick note is health data) the
   * circle is the people the decision actually belongs to: the applicant, the
   * CURRENT stage's decider while it is under review, anyone who already
   * decided a stage of this request, and HR. A school-wide reviewer outside
   * the chain, or the board, may read the request and is told a file exists.
   */
  private canReadAttachments(
    p: Principal,
    req: { type: string; state: string; initiatorId: string; stages: unknown; currentStage: number; approvals: unknown },
  ): boolean {
    if (!this.canReadRequest(p, req)) return false;
    if (!RESTRICTED_ATTACHMENT_TYPES.includes(req.type)) return true;
    if (req.initiatorId === p.userId) return true;
    if (p.permissions.includes(HR_PERMISSIONS.HR_LEAVE_MANAGE)) return true;
    if (((req.approvals as StageApproval[] | null) ?? []).some((a) => a.approverId === p.userId)) return true;
    const current = ((req.stages as WorkflowStage[] | null) ?? [])[req.currentStage];
    return req.state === "PENDING_REVIEW" && !!current && p.permissions.includes(current.permission);
  }

  private attachmentsEditable(p: Principal, req: { initiatorId: string; state: string }): boolean {
    return (
      req.initiatorId === p.userId &&
      (WORKFLOW_ATTACHMENT_EDITABLE_STATES as readonly string[]).includes(req.state)
    );
  }

  /** The request, refused as NOT FOUND unless the caller is its initiator and it
   *  is still editable — with a reason when it is theirs but frozen. */
  private async editableRequest(tx: TenantTx, p: Principal, id: string): Promise<RequestRow> {
    const req = (await tx.workflowRequest.findFirst({ where: { id } })) as RequestRow | null;
    if (!req || req.initiatorId !== p.userId) throw new NotFoundException("Request not found");
    if (!this.attachmentsEditable(p, req)) {
      throw new ConflictException(
        "Files can only be added or removed before the request is submitted, or after it is sent back for revision — the approvers are deciding on the files as they are.",
      );
    }
    return req;
  }

  private async attachmentDtos(tx: TenantTx, requestId: string): Promise<WorkflowAttachmentDto[]> {
    const rows = (await tx.workflowAttachment.findMany({
      where: { requestId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    })) as Array<{
      id: string;
      fileName: string;
      contentType: string;
      sizeBytes: number;
      sha256: string;
      uploadedById: string;
      createdAt: Date;
      bytesRemovedAt: Date | null;
    }>;
    if (rows.length === 0) return [];
    const people = (await tx.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.uploadedById))] } },
      select: { id: true, name: true },
    })) as Array<{ id: string; name: string }>;
    const nameOf = new Map(people.map((u) => [u.id, u.name]));
    return rows.map((r) => ({
      id: r.id,
      fileName: r.fileName,
      contentType: r.contentType,
      sizeBytes: r.sizeBytes,
      sha256: r.sha256,
      uploadedByName: nameOf.get(r.uploadedById) ?? "Unknown",
      createdAt: r.createdAt,
      removedAt: r.bytesRemovedAt,
    }));
  }

  async presignAttachment(
    p: Principal,
    id: string,
    input: { fileName: string; contentType: string; sizeBytes: number },
  ): Promise<WorkflowAttachmentPresignDto> {
    // The CLAIM is checked here so a 40 MB scan is refused before an upload,
    // not after one. The bytes are checked again on confirm.
    assertClaimedUpload(input);
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.editableRequest(tx, p, id);
      const count = await tx.workflowAttachment.count({ where: { requestId: id } });
      if (count >= MAX_WORKFLOW_ATTACHMENTS) {
        throw new ConflictException(`A request can carry at most ${MAX_WORKFLOW_ATTACHMENTS} files. Remove one first.`);
      }
      const key = `workflow/${p.schoolId}/${id}/${randomUUID()}_${safeFileSegment(input.fileName)}`;
      // Written down BEFORE the link exists, so an upload that is never
      // confirmed is found and removed by the abandoned-upload sweep.
      await recordPendingUpload(tx, { schoolId: p.schoolId, fileKey: key, purpose: "WORKFLOW_ATTACHMENT", createdById: p.userId });
      const { url } = await this.storage.presignUpload({ key, contentType: input.contentType, sizeBytes: input.sizeBytes });
      return { url, key };
    });
  }

  async confirmAttachment(p: Principal, id: string, input: { key: string; fileName: string }): Promise<WorkflowAttachmentDto> {
    // The key must be one THIS request minted; a key from another request (or
    // another school) is refused before any bytes are read.
    const prefix = `workflow/${p.schoolId}/${id}/`;
    if (!input.key.startsWith(prefix) || input.key.includes("..")) {
      throw new BadRequestException("That upload does not belong to this request.");
    }
    await this.db.runAsTenantReadOnly(this.ctx(p), (tx) => this.editableRequest(tx, p, id));
    // Read the bytes OUTSIDE a transaction — up to 10 MB from storage must not
    // hold a pooled connection open.
    const verified = await verifyAndSealUpload(this.storage, input.key);
    return this.recordVerified(p, id, verified.key, input.fileName, verified, input.key);
  }

  /**
   * Check bytes ALREADY in storage — a file uploaded through another feature
   * (the leave form's sick note goes to the Document Vault). Same checks as a
   * confirm; called BEFORE the request is raised, so a bad file refuses the
   * whole application instead of leaving a stray draft behind.
   */
  verifyStoredFile(key: string): Promise<{ contentType: string; sizeBytes: number; sha256: string }> {
    return verifyUploadedFile(this.storage, key);
  }

  /** Attach a file already verified by `verifyStoredFile` — for a service that
   *  raises a request on the initiator's behalf (leave). Not a route. */
  attachVerified(
    p: Principal,
    id: string,
    key: string,
    fileName: string,
    verified: { contentType: string; sizeBytes: number; sha256: string },
  ): Promise<WorkflowAttachmentDto> {
    return this.recordVerified(p, id, key, fileName, verified, key);
  }

  private recordVerified(
    p: Principal,
    id: string,
    key: string,
    fileNameIn: string,
    verified: { contentType: string; sizeBytes: number; sha256: string },
    // The key the upload link was issued for — what `pending_upload` names. It
    // differs from `key` once the bytes are sealed (F73), so it is asked for
    // rather than assumed: clearing the sealed key crossed nothing off.
    uploadKey: string,
  ): Promise<WorkflowAttachmentDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      // RE-ASSERTED INSIDE THE WRITE: the check above is a snapshot, and the
      // request may have been submitted while the bytes were being read.
      await this.editableRequest(tx, p, id);
      const count = await tx.workflowAttachment.count({ where: { requestId: id } });
      if (count >= MAX_WORKFLOW_ATTACHMENTS) {
        throw new ConflictException(`A request can carry at most ${MAX_WORKFLOW_ATTACHMENTS} files. Remove one first.`);
      }
      const fileName = (fileNameIn || "file").slice(0, 200);
      const row = (await tx.workflowAttachment.create({
        data: {
          schoolId: p.schoolId,
          requestId: id,
          uploadedById: p.userId,
          fileKey: key,
          fileName,
          contentType: verified.contentType,
          sizeBytes: verified.sizeBytes,
          sha256: verified.sha256,
        },
      })) as { id: string; createdAt: Date };
      // Confirmed in the same transaction that records it — never swept.
      await clearPendingUpload(tx, uploadKey);
      await this.audit.record(
        {
          actorId: p.userId,
          action: "workflow.attachment.add",
          entity: "workflow_request",
          entityId: id,
          schoolId: p.schoolId,
          metadata: { attachmentId: row.id, fileName, contentType: verified.contentType, sizeBytes: verified.sizeBytes, sha256: verified.sha256 },
        },
        tx,
      );
      const me = (await tx.user.findFirst({ where: { id: p.userId }, select: { name: true } })) as { name: string } | null;
      return {
        id: row.id,
        fileName,
        contentType: verified.contentType,
        sizeBytes: verified.sizeBytes,
        sha256: verified.sha256,
        uploadedByName: me?.name ?? "Unknown",
        createdAt: row.createdAt,
        removedAt: null,
      };
    });
  }

  async removeAttachment(p: Principal, id: string, attachmentId: string): Promise<{ removed: true }> {
    const key = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      await this.editableRequest(tx, p, id);
      const row = (await tx.workflowAttachment.findFirst({
        where: { id: attachmentId, requestId: id },
        select: { fileKey: true, fileName: true, sha256: true },
      })) as { fileKey: string; fileName: string; sha256: string } | null;
      if (!row) throw new NotFoundException("Attachment not found");
      await tx.workflowAttachment.delete({ where: { id: attachmentId } });
      await this.audit.record(
        {
          actorId: p.userId,
          action: "workflow.attachment.remove",
          entity: "workflow_request",
          entityId: id,
          schoolId: p.schoolId,
          metadata: { attachmentId, fileName: row.fileName, sha256: row.sha256 },
        },
        tx,
      );
      return row.fileKey;
    });
    // The row is gone either way; a storage hiccup leaves an unreferenced
    // object, never a reference to a missing one. Bytes are deleted only when
    // THIS feature owns them (`workflow/…`): a leave sick note lives in the
    // Document Vault and is that record's to keep.
    if (key.startsWith("workflow/")) {
      await this.storage.delete(key).catch((err) =>
        this.logger.warn(`attachment bytes not deleted for ${attachmentId}: ${(err as Error).message}`),
      );
    }
    return { removed: true };
  }

  /**
   * Open one file — for anyone who may read the request (the same rule), and
   * AUDITED, because a sick note or a receipt is personal data. Served INLINE
   * with the type the SERVER found, never the uploader's claim, so a file
   * cannot be served as something it is not.
   */
  async attachmentUrl(p: Principal, id: string, attachmentId: string): Promise<{ url: string }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const req = (await tx.workflowRequest.findFirst({ where: { id } })) as RequestRow | null;
      // The FILE rule, not the request rule: a restricted type's sick note is
      // refused to a reviewer who may read the request itself — as NOT FOUND,
      // in the same words as an id that does not exist.
      if (!req || !this.canReadAttachments(p, req)) throw new NotFoundException("Attachment not found");
      const row = (await tx.workflowAttachment.findFirst({
        where: { id: attachmentId, requestId: id },
        select: { fileKey: true, fileName: true, contentType: true, bytesRemovedAt: true },
      })) as { fileKey: string; fileName: string; contentType: string; bytesRemovedAt: Date | null } | null;
      if (!row) throw new NotFoundException("Attachment not found");
      // GONE, and said so: the file existed and was deliberately removed under
      // the retention rule — not "not found", which would read as a fault.
      if (row.bytesRemovedAt) {
        throw new GoneException(
          `This file was removed on ${row.bytesRemovedAt.toISOString().slice(0, 10)}, ${WORKFLOW_ATTACHMENT_RETENTION_YEARS} years after the request was decided. Its name and fingerprint remain on the record.`,
        );
      }
      await this.audit.record(
        {
          actorId: p.userId,
          action: "workflow.attachment.read",
          entity: "workflow_request",
          entityId: id,
          schoolId: p.schoolId,
          metadata: { attachmentId },
        },
        tx,
      );
      const inline =
        row.contentType === "application/pdf" || row.contentType === "image/png" || row.contentType === "image/jpeg"
          ? row.contentType
          : undefined;
      const { url } = await this.storage.presignDownload({ key: row.fileKey, filename: row.fileName, inline });
      return { url };
    });
  }

  // --- the one place a state actually changes --------------------------------
  private async transition(
    p: Principal,
    id: string,
    action: WorkflowAction,
    comments: string | undefined,
    rules: { mustBeInitiator?: boolean; mustNotBeInitiator?: boolean },
  ) {
    const out = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const req = (await tx.workflowRequest.findFirst({ where: { id } })) as RequestRow | null;
      if (!req) throw new NotFoundException("Request not found");

      // Relationship rules (separation of duties).
      if (rules.mustBeInitiator && req.initiatorId !== p.userId) {
        throw new NotFoundException("Request not found");
      }
      if (rules.mustNotBeInitiator && req.initiatorId === p.userId) {
        throw new ForbiddenException("You cannot review your own request");
      }

      // Deterministic transition check.
      const baseNext = WORKFLOW_TRANSITIONS[req.state]?.[action];
      if (!baseNext) {
        throw new ConflictException(`Cannot ${action} from ${req.state}`);
      }

      const stages = (req.stages as WorkflowStage[] | null) ?? [];
      const isStaged = stages.length > 0;
      const approvals = (req.approvals as StageApproval[] | null) ?? [];

      // A CHAIN NOBODY CAN DECIDE IS A DEAD END, NOT A CONTROL.
      //
      // Submitting only moved the request to PENDING_REVIEW; nothing asked
      // whether the stages it would pass through have anybody in them. A school
      // with no head teacher raises a leave request that dies at stage one and
      // says "pending" for ever — and six chains start there (leave, staff
      // requests, grade publish, content publish, exam schedule, CBT answer
      // release). On the live database one of the three schools has NO holder
      // of workflow.review.head and none of workflow.review.hr.
      //
      // Checked at SUBMIT rather than at create, because that is when the chain
      // is fixed and when the person is present to be told. EVERY stage, not
      // just the first: dying at stage two is just as dead, and the point is to
      // say so now. The INITIATOR does not count — separation of duties means
      // the only holder being the person asking is the same dead end.
      //
      // The same guard `requestAdjustment` and the salary change already apply,
      // and the same sentence, which names the fix rather than the refusal.
      if (action === "SUBMIT" && isStaged) {
        await this.assertChainCanBeDecided(tx, stages, req.initiatorId);
      }

      let nextState: WorkflowState = baseNext;
      let nextStage = req.currentStage;
      let nextApprovals = approvals;
      let stageNote: string | undefined;
      // Set when a routed stage was acted on by somebody OTHER than its named
      // approver, because that approver has left. Recorded on the audit entry —
      // a stage that quietly changed hands must be visible afterwards.
      let routedApproverGone: string | undefined;

      // A ROUTED stage names its approver: only that person may act on it —
      // including REQUEST_REVISION, so a bystander reviewer can't bounce a
      // request that was routed past them.
      if (
        isStaged &&
        (action === "APPROVE" || action === "REJECT" || action === "REQUEST_REVISION")
      ) {
        const named = stages[req.currentStage]?.approverId;
        if (named && named !== p.userId) {
          // …UNLESS THE NAMED APPROVER HAS LEFT THE SCHOOL.
          //
          // A routed stage names ONE person, and every exit from PENDING_REVIEW
          // — approve, reject, even bouncing it back — is gated to them. There
          // is no cancel, no withdraw and no reassign. So when that person
          // left, the request was stuck FOREVER, and silently: the initiator
          // saw "pending", the principal was refused, and nothing anywhere said
          // the approver no longer existed. Confirmed by exiting a routed
          // approver and finding all six escape routes closed.
          //
          // Falling back to the stage's PERMISSION gate is the fix that
          // self-heals. The routing is honoured while the person is there, and
          // when they are gone the stage becomes an ordinary one that any
          // eligible reviewer can act on — still a different person from the
          // initiator, still holding the right permission, still recorded. A
          // reassign button would have been more machinery AND would have
          // needed somebody to notice the deadlock first, which is precisely
          // what nobody does.
          const stillHere = await tx.user.findFirst({
            where: { id: named, status: "ACTIVE" },
            select: { id: true },
          });
          if (stillHere) {
            throw new ForbiddenException(
              `This stage is routed to ${stages[req.currentStage]?.approverName ?? "a designated approver"}`,
            );
          }
          routedApproverGone = stages[req.currentStage]?.approverName ?? "the routed approver";
        }
      }

      // A SINGLE-STAGE request is decided on `workflow.review` itself, and the
      // engine now says so rather than relying on the route: the review route
      // also admits a STAGE permission (`fee.approve`, so a bursar can decide a
      // money-control stage named for it), and without this a bursar could
      // decide any unstaged request at all — an admin appointment among them.
      if (
        !isStaged &&
        (action === "APPROVE" || action === "REJECT" || action === "REQUEST_REVISION") &&
        !p.permissions.includes(WORKFLOW_PERMISSIONS.REVIEW)
      ) {
        throw new ForbiddenException("You are not a reviewer for this request");
      }

      // SENDING BACK IS A DECISION TOO (finding F68). It resets the chain to
      // stage one and DISCARDS every approval already recorded, so it needs the
      // same authority as approving or rejecting at this stage — before, any
      // holder of the route-level workflow.review could wipe a principal's and
      // an HR manager's signatures off a request they had no part in.
      if (isStaged && action === "REQUEST_REVISION") {
        const stage = stages[req.currentStage];
        if (!stage) throw new ConflictException("No active approval stage");
        if (!p.permissions.includes(stage.permission)) {
          throw new ForbiddenException(`Only the ${stage.label} approver can send this back at this stage`);
        }
        if (approvals.some((a) => a.approverId === p.userId)) {
          throw new ForbiddenException("You have already acted on this request");
        }
      }

      if (isStaged && (action === "APPROVE" || action === "REJECT")) {
        const stage = stages[req.currentStage];
        if (!stage) throw new ConflictException("No active approval stage");
        // The actor must hold THIS stage's granular permission.
        if (!p.permissions.includes(stage.permission)) {
          throw new ForbiddenException(`You are not the ${stage.label} approver`);
        }
        // …and must not have already acted on this request (distinct approver/stage).
        if (approvals.some((a) => a.approverId === p.userId)) {
          throw new ForbiddenException("You have already acted on this request");
        }
        // THE DOCUMENTS DECIDED ON. Attachments are frozen under review, so
        // these are the files this approver could see; recording their hashes
        // makes the decision name WHAT was approved, not merely that it was.
        const decidedOn = (await tx.workflowAttachment.findMany({
          where: { requestId: id },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { sha256: true },
        })) as Array<{ sha256: string }>;
        const record: StageApproval = {
          stageKey: stage.key,
          approverId: p.userId,
          at: new Date().toISOString(),
          ...(p.elevated?.includes(stage.permission) ? { viaElevation: true } : {}),
          ...(decidedOn.length ? { attachmentHashes: decidedOn.map((a) => a.sha256) } : {}),
        };
        if (action === "APPROVE") {
          nextApprovals = [...approvals, record];
          if (req.currentStage < stages.length - 1) {
            // Not the last stage → advance, remain pending.
            nextState = "PENDING_REVIEW";
            nextStage = req.currentStage + 1;
            stageNote = `stage ${stage.key} approved (${req.currentStage + 1}/${stages.length})`;
          } else {
            nextState = "APPROVED"; // final stage → finalize
            stageNote = `stage ${stage.key} approved (final)`;
          }
        } else {
          // REJECT at any stage is terminal.
          nextApprovals = [...approvals, record];
          stageNote = `rejected at stage ${stage.key}`;
        }
      } else if (isStaged && action === "REQUEST_REVISION") {
        // Send back to the initiator; restart the chain on resubmission.
        nextStage = 0;
        nextApprovals = [];
      }

      // OPTIMISTIC CONCURRENCY: only write if the row is STILL in the exact
      // state/stage we read. A concurrent reviewer who advanced or finalized the
      // request changes `state`/`currentStage`, so this matches 0 rows and we
      // reject — preventing a lost approval or a double stage-advance (which
      // would break the separation-of-duties guarantee). No version column
      // needed: (state, currentStage) is the version for a staged workflow.
      const written = await tx.workflowRequest.updateMany({
        where: { id, state: req.state, currentStage: req.currentStage },
        data: {
          state: nextState,
          currentStage: nextStage,
          approvals: nextApprovals as unknown as Prisma.InputJsonValue,
        },
      });
      if (written.count === 0) {
        throw new ConflictException("This request was just updated by someone else — reload and try again.");
      }
      await this.writeAudit(tx, {
        schoolId: p.schoolId,
        requestId: id,
        initiatorId: req.initiatorId,
        // SUBMIT names its actor too. It used to be nulled, unexplained, and it
        // matters now that a resubmission can carry the initiator's REPLY to a
        // revision instruction: the reviewer's words were attributed and the
        // answer to them was not, in a trail that is meant to read as one
        // conversation. Only `mustBeInitiator` may submit, so this is always the
        // person named on the request — which is exactly why recording it is
        // safe, and why the trail reading "?" was a loss with no compensation.
        approverId: p.userId,
        oldState: req.state,
        newState: nextState,
        // The reviewer's words AND what the system knows — never one instead of
        // the other.
        //
        // This was `comments ?? [notes]`, so anything the reviewer typed
        // replaced all three notes. Which stage was decided, that it was decided
        // under a TEMPORARY ELEVATION, and that the routed approver had left the
        // school are facts the reviewer cannot write and would have no reason
        // to; the comment box is for their own reasoning, and the UI invites
        // them to use it. So the more a reviewer explained themselves, the less
        // the record said about how the decision was reached.
        //
        // It went exactly the wrong way round: the approvals JSON kept
        // `viaElevation` while THIS row — the one that exists because "the
        // detail view can be changed and this row cannot" — lost it. Verified
        // live before the fix: a school_admin finalised a leave chain under an
        // elevation grant and the trail read only "acting for the principal".
        comments:
          [
            comments,
            stageNote,
            p.elevated?.includes(stages[req.currentStage]?.permission ?? "") &&
              "decided under a temporary elevation grant",
            routedApproverGone && `routed approver ${routedApproverGone} has left the school`,
          ]
            .filter(Boolean)
            .join("; ") || null,
      });

      // Fan out to reactors (e.g. HR leave) on a terminal state, in-tx.
      if (nextState === "APPROVED" || nextState === "REJECTED") {
        await this.hooks.runFinalized(tx, {
          id: req.id,
          schoolId: p.schoolId,
          type: req.type,
          state: nextState,
          payload: req.payload,
          initiatorId: req.initiatorId,
        });
      }
      return {
        id,
        state: nextState,
        // The state it came FROM. A veto cast on a PENDING_REVIEW request stops
        // it; one cast on an APPROVED request cannot, and the two notices must
        // not say the same thing.
        priorState: req.state as WorkflowState,
        currentStage: nextStage,
        initiatorId: req.initiatorId,
        title: req.title,
        stages: stages as WorkflowStage[],
        // For the after-commit reactors, which act on WHAT was decided.
        type: req.type,
        payload: req.payload,
      };
    });
    // TELL WHOEVER HAS TO ACT NEXT. Outside the transaction and never fatal:
    // the transition is already real, and a notification commits in its own
    // transaction, so sending it from inside would announce a state a later
    // failure rolled back.
    await this.announce(p, out, action, comments);
    // Then the reactors' own after-commit work (e.g. telling families their
    // results are out) — same reasoning, same place.
    if (out.state === "APPROVED" || out.state === "REJECTED") {
      await this.hooks.runCommitted({
        id: out.id,
        schoolId: p.schoolId,
        type: out.type,
        state: out.state,
        payload: out.payload,
        initiatorId: out.initiatorId,
      });
    }
    return { id: out.id, state: out.state, currentStage: out.currentStage };
  }

  /**
   * The engine sent nothing at all — 0 notification calls in the whole module.
   *
   * Every maker-checker control on this platform rests on a SECOND person
   * acting: leave, grade publication, salary changes, fee schedules, admin
   * appointments, stale-register amendments, student exits. That person was
   * never told a request existed. Proven against the running system: a leave
   * request left the engine PENDING_REVIEW at stage 0 and the notification count
   * did not move. The approval sat until somebody happened to open the approvals
   * page, and the requester was never told the outcome either.
   *
   * Placed on `transition` rather than on each caller because that is the single
   * funnel every action passes through — submit, approve, reject, request
   * revision, veto — so one change covers every workflow type, including any
   * added later.
   */
  private async announce(
    p: Principal,
    out: {
      id: string;
      state: string;
      priorState: WorkflowState;
      currentStage: number;
      initiatorId: string;
      title: string;
      stages: WorkflowStage[];
    },
    action: WorkflowAction,
    comments?: string,
  ): Promise<void> {
    try {
      // A VETO IS NOT A REJECTION, and saying "rejected" was the whole problem.
      //
      // A veto is only reachable FROM APPROVED (`WORKFLOW_TRANSITIONS`), so by
      // the time it lands the approval's reactor has already run in-tx: the role
      // was granted, the charges are on families' invoices, the register was
      // amended, the marks were published. Every reactor then opens with
      // `if (state !== "APPROVED") return`, and several are additionally guarded
      // on the pre-approval state (`status: "PENDING_APPROVAL"`, leave that is
      // still PENDING) — so the REJECTED fan-out a veto produces is a no-op by
      // construction, in every module.
      //
      // Proven live on the sharpest case: a school_admin appointed a
      // junior_admin, the principal approved it (role granted), the board
      // vetoed it — request REJECTED, and the pupil-facing effect of that
      // appointment, the ROLE, was still on the account afterwards.
      //
      // Making the veto UNDO things is a decision per module with money in it
      // (reversing an invoice is not the same act as removing a role) and is
      // not taken here. What is fixed is the silence: the board's own screen and
      // the people who can act are told, in one sentence that is true for every
      // type and therefore cannot rot into a stale per-type list.
      if (action === "VETO") {
        const approvers = await this.approversFor(p, out.stages, out.currentStage, "");
        const to = [...new Set([out.initiatorId, ...approvers])].filter((id) => id !== p.userId);
        if (to.length > 0) {
          // TWO VETOES, TWO SENTENCES, and the difference is whether anything
          // happened. Vetoing a PENDING_REVIEW request STOPS it — no reactor has
          // run and there is nothing to unwind. Vetoing an APPROVED one cannot,
          // and telling somebody "this has been stopped" when the role is
          // already granted and the charges are already on families' invoices
          // would be the same false statement the old single message made.
          const stopped = out.priorState === "PENDING_REVIEW";
          await this.notifications.enqueueMany(this.ctx(p), to, {
            type: "WORKFLOW_UPDATE",
            title: stopped ? "The board has stopped a request" : "A decision was overturned by the board",
            body: stopped
              ? `${out.title} — the board has vetoed this before it was approved. ` +
                `It will not go ahead, and nothing has taken effect.`
              : `${out.title} — the board has vetoed this AFTER it was approved. ` +
                `The approval has already taken effect and a veto does not undo it: ` +
                `reverse it in the module it belongs to.`,
            data: { requestId: out.id },
          });
        }
        return;
      }
      if (out.state === "PENDING_REVIEW") {
        const to = await this.approversFor(p, out.stages, out.currentStage, out.initiatorId);
        if (to.length === 0) return;
        await this.notifications.enqueueMany(this.ctx(p), to, {
          type: "WORKFLOW_UPDATE",
          title: "A request is waiting for your approval",
          body: out.title,
          data: { requestId: out.id },
        });
        return;
      }
      // The other direction, which was equally silent: the person who raised it
      // learns what happened to it.
      // REVISION_REQUESTED, not DRAFT.
      //
      // `WORKFLOW_TRANSITIONS` can produce exactly four states — PENDING_REVIEW,
      // APPROVED, REJECTED and REVISION_REQUESTED — and `announce` is only ever
      // called from `transition`. So the DRAFT arm that used to be here was
      // UNREACHABLE, and the one state it was plainly meant to cover was handled
      // by nothing: a reviewer pressed "Request revision" and the person who
      // raised it was never told. Measured live — head teacher sent a staff
      // request back, state REVISION_REQUESTED, and the initiator's notification
      // count did not move (14 -> 14).
      //
      // It matters more than a missed notice usually would, because ONLY the
      // initiator can resubmit (`mustBeInitiator`). Nobody else can move it on,
      // so an unannounced revision request stops the chain until they happen to
      // open the page — which is the exact failure the rest of this block was
      // written to fix, left in the one state it did not name.
      if (out.state === "APPROVED" || out.state === "REJECTED" || out.state === "REVISION_REQUESTED") {
        if (out.initiatorId === p.userId) return; // they just did it themselves
        const said =
          out.state === "APPROVED" ? "approved" : out.state === "REJECTED" ? "rejected" : "sent back for changes";
        // THE REVIEWER'S REASON IS THE ACTIONABLE PART of a revision request:
        // "your request was sent back" tells somebody to go and find out why,
        // and the reviewer has already typed the answer.
        const why = out.state === "REVISION_REQUESTED" && comments?.trim() ? ` — ${comments.trim()}` : "";
        await this.notifications.enqueueMany(this.ctx(p), [out.initiatorId], {
          type: "WORKFLOW_UPDATE",
          title: `Your request was ${said}`,
          body: `${out.title}${why}`,
          data: { requestId: out.id },
        });
      }
    } catch (e) {
      this.logger.warn(`workflow notice for ${out.id} failed: ${(e as Error).message}`);
    }
  }

  /**
   * Who may act at the stage the request is now sitting on.
   *
   * A stage names a PERMISSION, and an initiator-routed chain may also name one
   * specific person. Both are honoured, in that order — a named approver is the
   * only one who may act, so telling anybody else would be noise pointing at a
   * button they do not have.
   *
   * An EMPTY chain is the documented legacy single-stage shape, reviewed by any
   * `workflow.review` holder.
   *
   * // SECURITY: the initiator is filtered out. Separation of duties means they
   * // cannot approve their own request, and a notice inviting them to do so
   * // would be telling somebody to attempt something the engine refuses.
   */
  private async approversFor(
    p: Principal,
    stages: WorkflowStage[],
    currentStage: number,
    initiatorId: string,
  ): Promise<string[]> {
    const stage = stages[currentStage];
    if (stage?.approverId) return stage.approverId === initiatorId ? [] : [stage.approverId];
    const key = stage?.permission ?? WORKFLOW_PERMISSIONS.REVIEW;
    const rows = await this.db.runAsTenantReadOnly(this.ctx(p), async (tx) =>
      // ONE query: users whose role carries the stage's permission. Tenant-scoped
      // by RLS, so this is the school's own reviewers and nobody else's.
      (await tx.userRole.findMany({
        where: { role: { permissions: { some: { permission: { key } } } } },
        select: { userId: true },
        distinct: ["userId"],
      })) as Array<{ userId: string }>,
    );
    return [...new Set(rows.map((r) => r.userId))].filter((id) => id !== initiatorId);
  }

  private async writeAudit(
    tx: TenantTx,
    row: {
      schoolId: string;
      requestId: string;
      initiatorId: string;
      approverId: string | null;
      oldState: string | null;
      newState: string;
      comments: string | null;
    },
  ) {
    // Immutable: the RLS migration permits INSERT only on workflow_audit_log.
    await tx.workflowAuditLog.create({ data: row });
  }
}
