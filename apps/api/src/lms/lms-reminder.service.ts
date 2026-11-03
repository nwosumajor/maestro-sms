// =============================================================================
// The LMS notice sweep: "now available" at a scheduled release, "due soon" the
// day before a deadline, and "overdue" (to the pupil AND their guardians) once
// it has passed.
// =============================================================================
// Cross-tenant only to FIND the work, through the privileged client on the
// worker. Each item is then handled by LmsContentService inside its own
// school's tenant transaction, so the audience, the claim and every read are
// RLS-confined and use the same rules as the screens.
// =============================================================================
import { Injectable, Logger } from "@nestjs/common";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
import { LmsContentService } from "./lms-content.service";
import { DUE_SOON_WINDOW_MS, LMS_REMINDER_BATCH, OVERDUE_LOOKBACK_MS } from "./lms-reminder.constants";

export type LmsReminderResult = {
  /** Release notices sent (items, not people). */
  released: number;
  dueSoon: number;
  overdue: number;
  /** People told, across all three. */
  told: number;
  /** Messages that could not be enqueued, plus items that threw. */
  failed: number;
  /** Due notices still waiting behind the cap — work, not a fault. */
  backlog: number;
  skipped?: boolean;
};

const EMPTY: LmsReminderResult = { released: 0, dueSoon: 0, overdue: 0, told: 0, failed: 0, backlog: 0 };

@Injectable()
export class LmsReminderService {
  private readonly logger = new Logger(LmsReminderService.name);

  constructor(
    private readonly db: PrivilegedDatabaseService,
    private readonly content: LmsContentService,
  ) {}

  /**
   * One tick. `onlySchoolId` scopes a manual run to the caller's own school —
   * a teacher pressing "run now" must not reach the fleet (the defect
   * `a-fleet-sweep-one-school-could-fire` exists for).
   */
  @RunsPrivileged({ timeoutMs: 600_000 })
  async run(onlySchoolId?: string): Promise<LmsReminderResult> {
    const client = this.db.client;
    if (!client) {
      this.logger.warn("LMS reminders requested but no privileged DB — skipping. No notice was sent.");
      return { ...EMPTY, skipped: true };
    }
    const now = new Date();
    const scope = {
      ...(onlySchoolId ? { schoolId: onlySchoolId } : {}),
      school: { status: "ACTIVE" },
    };
    const released = { OR: [{ publishAt: null }, { publishAt: { lte: now } }] };
    // THE PAGE IS DRAWN FROM THE WORK: each predicate names its own marker as
    // null, and handling an item sets that marker, so every run advances.
    const kinds = [
      {
        kind: "RELEASE" as const,
        where: { ...scope, status: "PUBLISHED", releaseNotifiedAt: null, publishAt: { lte: now } },
        orderBy: { publishAt: "asc" as const },
      },
      {
        kind: "DUE_SOON" as const,
        where: {
          ...scope,
          status: "PUBLISHED",
          type: { in: ["ASSIGNMENT", "QUIZ"] },
          dueSoonNotifiedAt: null,
          dueAt: { gt: now, lte: new Date(now.getTime() + DUE_SOON_WINDOW_MS) },
          AND: [released],
        },
        orderBy: { dueAt: "asc" as const },
      },
      {
        kind: "OVERDUE" as const,
        where: {
          ...scope,
          status: "PUBLISHED",
          type: { in: ["ASSIGNMENT", "QUIZ"] },
          overdueNotifiedAt: null,
          dueAt: { lte: now, gte: new Date(now.getTime() - OVERDUE_LOOKBACK_MS) },
          AND: [released],
        },
        orderBy: { dueAt: "asc" as const },
      },
    ];

    const out: LmsReminderResult = { ...EMPTY };
    for (const k of kinds) {
      const page = (await client.lmsContent.findMany({
        where: k.where,
        orderBy: k.orderBy,
        take: LMS_REMINDER_BATCH,
        select: { id: true, schoolId: true },
      })) as Array<{ id: string; schoolId: string }>;
      if (page.length === LMS_REMINDER_BATCH) {
        out.backlog += Math.max(0, (await client.lmsContent.count({ where: k.where })) - page.length);
      }
      for (const item of page) {
        try {
          if (k.kind === "RELEASE") {
            const r = await this.content.sendReleaseNotice(item.schoolId, item.id);
            if (r.claimed) out.released += 1;
            out.told += r.told;
            out.failed += r.failed;
          } else {
            const r = await this.content.sendDueReminder(item.schoolId, item.id, k.kind);
            if (r.claimed) out[k.kind === "DUE_SOON" ? "dueSoon" : "overdue"] += 1;
            out.told += r.told;
            out.failed += r.failed;
          }
        } catch (err) {
          // PER ITEM, and COUNTED: one bad row must not end the fleet's sweep.
          out.failed += 1;
          this.logger.error(`LMS ${k.kind} notice failed for content ${item.id} (school ${item.schoolId}): ${String(err)}`);
        }
      }
    }
    const line =
      `LMS notices: released=${out.released} dueSoon=${out.dueSoon} overdue=${out.overdue} ` +
      `told=${out.told} failed=${out.failed} backlog=${out.backlog}`;
    if (out.failed || out.backlog) this.logger.warn(line);
    else this.logger.log(line);
    return out;
  }
}
