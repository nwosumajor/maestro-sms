// =============================================================================
// Did the background jobs actually run?
// =============================================================================
// Thirteen jobs run on timers, and every one that moves money is among them:
// dunning, payment reconciliation, mobile-money recovery, late fees. Nothing
// recorded that any of them had run. The only trace was a log line — which needs
// shell access to read and is gone on rotation.
//
// That is the failure this platform was least equipped to notice, because it
// produces no error. A scheduler that stops (a Redis flush, a deploy that drops
// the repeatable job, a worker that never boots) simply goes quiet: dunning
// stops charging, reconciliation stops recovering lost payments, the
// overdue-boarder check stops looking, and the first sign is a complaint months
// later.
//
// Recording a run is therefore not telemetry. It is the difference between "this
// swept and found nothing" and "this has not swept since March", which are the
// same silence from outside.
// =============================================================================

import { Inject, Injectable, Logger } from "@nestjs/common";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";

export type JobTrigger = "SCHEDULE" | "MANUAL";

/**
 * Every scheduled job, with the cadence it is supposed to keep.
 *
 * ONE catalogue, so the console can say "this job has not run" rather than only
 * listing runs that happened — a job missing from the history because it never
 * fired looks identical to one that does not exist, unless something knows it
 * ought to be there.
 *
 * `everyMinutes` is what the console judges lateness against. Deliberately
 * generous: a daily job is not in trouble at 25 hours, and an alert that cries
 * wolf is one people turn off.
 *
 * `manual` is the endpoint that runs the job by hand, and the SCOPE matters more
 * than the path. A PLATFORM sweep is cross-tenant and privileged — running it
 * from the operator console does what the timer would have done. A SCHOOL sweep
 * runs inside ONE tenant, so pressing it from the operator console would sweep
 * the PLATFORM's own org and report "0 found" — an answer that looks like
 * success and means nothing. Those are named here so the console can say where
 * their control actually lives rather than offering a button that lies.
 */
/**
 * One entry in the catalogue. Declared as a TYPE and applied with `satisfies`
 * below, because the catalogue was a bare `as const` and nothing checked it:
 * `documents.submissionRetention` carried a manual trigger with NO `scope` at
 * all, so the console's scope split simply did not apply to it and no compiler
 * or test noticed. `satisfies` keeps the literal key types `JobKey` is built
 * from while still requiring the shape.
 */
export interface ScheduledJob {
  key: string;
  label: string;
  everyMinutes: number;
  manual?: {
    path: string;
    permission: string;
    /** See `JobStatusDto.manual` for what the three mean. */
    scope: "PLATFORM" | "SCHOOL" | "CALLER";
    where?: string;
  };
}

export const SCHEDULED_JOBS = [
  {
    key: "billing.dunning",
    label: "Subscription dunning",
    everyMinutes: 1440,
    manual: { path: "billing/dunning/run", permission: "billing.dunning.run", scope: "PLATFORM" },
  },
  {
    key: "fees.reconciliation",
    label: "Payment reconciliation",
    everyMinutes: 1440,
    manual: { path: "fees/reconciliation/run", permission: "fee.reconcile.run", scope: "PLATFORM" },
  },
  {
    key: "fees.ops",
    // Three schedules on one queue, one entry: daily late fees, weekly overdue
    // reminders, and (stage 8e) the daily "due soon" notice, once per bill.
    label: "Late fees + overdue reminders + due-soon notices",
    everyMinutes: 1440,
    // Per-school: the fees page has the button, and it bills THAT school.
    manual: { path: "fees/reminders/run", permission: "fee.manage", scope: "SCHOOL", where: "Fees → reports" },
  },
  {
    key: "fees.ledgerIntegrity",
    label: "Invoice status vs ledger",
    // DAILY at 04:40 (`DEFAULT_LEDGER_INTEGRITY_CRON`), after reconciliation has
    // posted anything it recovered. Finds invoices whose status label disagrees
    // with their payments; reports, never moves money.
    everyMinutes: 1440,
    manual: { path: "operator/ledger-integrity/run", permission: "fee.reconcile.run", scope: "PLATFORM" },
  },
  {
    key: "operator.financeRollup",
    label: "Revenue & cost rollup",
    // DAILY at 05:10 (`DEFAULT_FINANCE_ROLLUP_CRON`). Aggregates the running
    // month's income, usage and cost per school for /operator/finance, and
    // closes a month that has ended. Reports only; moves no money.
    everyMinutes: 1440,
    manual: { path: "operator/finance/rollup/run", permission: "platform.pricing.manage", scope: "PLATFORM" },
  },
  {
    key: "fees.settlementSync",
    label: "Paystack settlements pulled",
    // DAILY at 05:40 (`DEFAULT_SETTLEMENT_SYNC_CRON`). Does nothing unless
    // PAYSTACK_SETTLEMENT_SYNC=on (=dry-run reports and writes nothing); a
    // settlement with another school's charge in it is HELD for the operator,
    // never shown to a school.
    everyMinutes: 1440,
    manual: { path: "fees/settlements/sync/run", permission: "fee.reconcile.run", scope: "PLATFORM" },
  },
  {
    key: "fees.settlementAccountApply",
    label: "Settlement accounts being applied",
    // HOURLY at :07 (`DEFAULT_SETTLEMENT_APPLY_CRON`). An approved settlement
    // account is applied to Paystack as soon as the approval commits, and the
    // school can Retry now; this is the fallback for a provider call that did
    // not land — never creating a second subaccount (the change id rides in its
    // metadata).
    everyMinutes: 60,
    manual: { path: "fees/settlement/apply/run", permission: "fee.reconcile.run", scope: "PLATFORM" },
  },
  {
    key: "fees.refundRecovery",
    label: "Card refunds in flight",
    // HOURLY at :23 (`DEFAULT_REFUND_RECOVERY_CRON`). A card refund the provider
    // took but has not settled — or whose answer never arrived — is asked about
    // until it is processed or failed; never assumed either way.
    everyMinutes: 60,
    manual: { path: "fees/refunds/recovery/run", permission: "fee.reconcile.run", scope: "PLATFORM" },
  },
  {
    key: "payments.mobileMoneyRecovery",
    label: "Mobile-money recovery",
    everyMinutes: 60,
    manual: {
      path: "payments/mobile-money/recovery/run",
      permission: "fee.reconcile.run",
      scope: "PLATFORM",
    },
  },
  {
    key: "notifications.deliveryRecovery",
    label: "Stranded notification deliveries",
    // HOURLY (`DEFAULT_NOTIFICATION_RECOVERY_CRON` = "7 * * * *"). A delivery row
    // is only ever read by the job that performs it, so one whose job was never
    // queued is invisible for ever — an alert a school believes it sent and
    // never did. An hour, not a day: the commonest case is an absence alert.
    everyMinutes: 60,
    manual: {
      path: "notifications/deliveries/recovery/run",
      permission: "notification.send",
      // CALLER: `notification.send` is a per-school permission every TEACHER
      // holds, and this used to sweep the fleet — one teacher's press re-queued
      // and abandoned other schools' deliveries. A hand-press is now the
      // presser's own school; an operator still gets the fleet.
      scope: "CALLER",
      where: "Notifications → delivery problems",
    },
  },
  {
    key: "maintenance.indexBloat",
    label: "Index space reclaim",
    // WEEKLY (`DEFAULT_INDEX_BLOAT_CRON` = "10 2 * * 0"). VACUUM reclaims the
    // heap and never shrinks a btree, so every retention sweep and every
    // invoice status change leaves index pages that are kept for ever. Measured
    // on a real database: one attendance index held 409MB for 8.4MB of data.
    everyMinutes: 10080,
    manual: {
      path: "operator/maintenance/index-bloat/run",
      permission: "platform.operate",
      scope: "PLATFORM",
    },
  },
  {
    key: "payments.health",
    label: "Payment rail health",
    // DAILY at 06:15 (`DEFAULT_PAYMENT_HEALTH_CRON` = "15 6 * * *"). Declared
    // hourly when this catalogue was written, so the console called a perfectly
    // healthy job LATE every day — and a console that cries wolf is one nobody
    // reads. Found by the over-run check flagging the disagreement.
    everyMinutes: 1440,
    manual: {
      path: "operator/payment-channels/health/run",
      permission: "platform.pricing.manage",
      scope: "PLATFORM",
    },
  },
  {
    key: "hostel.exeatOverdue",
    label: "Boarders late back",
    everyMinutes: 60,
    manual: { path: "hostels/exeats/overdue/run", permission: "hostel.manage", scope: "SCHOOL", where: "Hostel" },
  },
  {
    key: "hr.staffReminders",
    label: "Staff document expiry",
    everyMinutes: 1440,
    manual: {
      path: "hr/staff/documents/reminders/run",
      permission: "hr.write",
      scope: "SCHOOL",
      where: "HR → a staff member's lifecycle panel",
    },
  },
  {
    key: "sis.nudge",
    label: "Incomplete profile nudges",
    everyMinutes: 1440,
    manual: { path: "admin/sis/nudge/run", permission: "rbac.manage", scope: "SCHOOL", where: "Admin" },
  },
  {
    key: "lms.progression",
    label: "Term / session roll-over",
    everyMinutes: 1440,
    manual: { path: "academic/progression/run", permission: "platform.operate", scope: "PLATFORM" },
  },
  {
    key: "integrity.retention",
    label: "Integrity telemetry purge",
    everyMinutes: 1440,
    manual: {
      path: "integrity/retention/run",
      permission: "integrity.retention.run",
      scope: "SCHOOL",
      where: "Admin → privacy",
    },
  },
  {
    key: "privacy.breachDeadline",
    label: "Breach notification deadline",
    // HOURLY. The window is 72 hours (Art. 33(1)), so a daily sweep could first
    // warn with four hours left, or notice a school was late a day after it
    // happened. Every other statutory-ish clock here is chased on a timer — a
    // staff certificate gets thirty days' notice — and this one, the only one
    // actually in law, was computed only when somebody opened the screen.
    everyMinutes: 60,
    manual: {
      path: "privacy/compliance/breach-deadlines/run",
      permission: "privacy.compliance.manage",
      // CALLER, for the same reason: the permission is principal's and
      // school_admin's, so their press is their own school's.
      scope: "CALLER",
      where: "Admin → compliance",
    },
  },
  {
    key: "privacy.archive",
    label: "End-of-term archive sweep",
    everyMinutes: 1440,
    // Step-up gated, so it stays where the operator can re-authenticate for it.
    manual: {
      path: "privacy/archives/run-term-sweep",
      permission: "privacy.archive.manage",
      // CALLER: held by principal and school_admin, and it swept the fleet —
      // one principal's press wrote 500 archives into 500 other schools.
      scope: "CALLER",
      where: "Admin → long-term archives",
    },
  },
  {
    // No manual endpoint: rolling a partition forward by hand outside its
    // window would create an empty future partition, so it is timer-only.
    key: "maintenance.auditPartition",
    label: "Audit-log partitioning",
    everyMinutes: 1440,
  },
  {
    key: "lms.recordingRetention",
    label: "Class recordings past their year",
    // NIGHTLY, for the same reason as the declined-applicant purge beside it:
    // this is the platform letting go of footage of named children once the
    // year it was taught in has ended, and a sweep that stops running is a
    // retention promise quietly going unkept.
    everyMinutes: 1440,
    manual: {
      path: "live-recordings/retention/run",
      permission: "lms.content.write",
      // CALLER: the fleet for a platform operator, this school's own recordings
      // for anyone else. A teacher's press must never reach another school's
      // recordings — the fleet-sweep-one-school-could-fire defect this
      // catalogue exists to make visible.
      scope: "CALLER",
      where: "Live classes",
    },
  },
  {
    key: "lms.reminders",
    label: "Lesson releases and homework deadlines",
    // EVERY FIFTEEN MINUTES. A scheduled lesson is VISIBLE at its release time
    // whatever this does (that is decided when it is read); this sends the
    // notice, the "due within a day" nudge to pupils who have not done the
    // work, and the "overdue" one to them and their guardians.
    everyMinutes: 15,
    manual: {
      path: "lms-reminders/run",
      permission: "lms.content.write",
      // CALLER: this school's own notices for its teaching staff, the fleet for
      // a platform operator. A teacher's press must never message another
      // school's families.
      scope: "CALLER",
      where: "Class content",
    },
  },
  {
    key: "workflow.attachmentRetention",
    label: "Approval attachments past retention",
    // NIGHTLY. Six years after a request is decided its files go (sick notes
    // included); a sweep that stops is health data kept past its purpose.
    everyMinutes: 1440,
    manual: {
      path: "documents/attachments/retention/run",
      permission: "platform.operate",
      // PLATFORM: one pass over every school's decided requests.
      scope: "PLATFORM",
    },
  },
  {
    key: "hr.cvRetention",
    label: "Applicants' CVs past retention",
    // NIGHTLY. A candidate who was not hired gave their CV for one decision;
    // six months after they were turned down nothing needs it, and a sweep that
    // stops is a stranger's personal data kept with no purpose.
    everyMinutes: 1440,
    manual: {
      path: "documents/cvs/retention/run",
      permission: "platform.operate",
      // PLATFORM: one pass over every school's applicants.
      scope: "PLATFORM",
    },
  },
  {
    key: "documents.abandonedUploads",
    label: "Abandoned uploads",
    // NIGHTLY. An upload link that was issued and never confirmed leaves bytes
    // in the bucket that no screen can reach — a sick note, a photo from a
    // child's case. A day old means abandoned, never "still uploading".
    everyMinutes: 1440,
    manual: {
      path: "documents/uploads/abandoned/run",
      permission: "platform.operate",
      // PLATFORM: one pass over every school's unconfirmed uploads.
      scope: "PLATFORM",
    },
  },
  {
    key: "game.staleSweep",
    label: "Stale games closed",
    // HOURLY at :37 (`DEFAULT_STALE_GAME_CRON`). Closes duels and rings nobody
    // started after a day, class races left open after a day, and tournament
    // races once their tournament's window has ended — each by its module's own
    // end-of-game path (results kept). A duel or ring whose current turn has
    // stood a day is FORFEITED by the player whose turn it is (spec §4).
    everyMinutes: 60,
    manual: {
      path: "operator/games/stale/run",
      permission: "platform.operate",
      // PLATFORM: one pass over every school's games.
      scope: "PLATFORM",
    },
  },
  {
    key: "documents.submissionRetention",
    label: "Declined-applicant documents",
    // NIGHTLY. This is the platform letting go of a minor's identity documents
    // once the school has said no — a sweep that stops running is a privacy
    // obligation quietly going unmet, which is exactly the kind of silence this
    // catalogue exists to break.
    everyMinutes: 1440,
    manual: {
      path: "documents/retention/run",
      permission: "privacy.compliance.manage",
      // CALLER: the same per-school permission, and the same fleet-wide purge.
      // This one had no `scope` at all, which is how it escaped the split.
      scope: "CALLER",
      where: "Admin → compliance",
    },
  },
  {
    key: "hr.staffDayClose",
    label: "Staff attendance day close",
    // HOURLY for a once-a-day close, same reason as the register reminder: a
    // fleet spans timezones, so each school is closed on the tick where ITS OWN
    // clock reads the evening hour. Twenty-three ticks in twenty-four correctly
    // do nothing, so `skipped` is large and healthy here.
    everyMinutes: 60,
    manual: {
      path: "hr/attendance/day-close/run",
      permission: "hr.attendance.amend",
      // SCHOOL, and enforced in the handler, which passes the caller's own
      // schoolId — an HR clerk pressing this cannot reach the fleet.
      scope: "SCHOOL",
      where: "/hr/attendance",
    },
  },
  {
    key: "attendance.registerReminder",
    label: "Daily register reminder",
    // HOURLY for a once-a-day reminder: a fleet spans timezones, so the sweep
    // asks each school what its own clock reads and acts only on the tick that
    // matches the school's local afternoon. Twenty-three of the twenty-four
    // ticks correctly do nothing, which is why `skipped` is a real number here
    // and not a sign of trouble.
    everyMinutes: 60,
    manual: {
      path: "attendance/register-reminder/run",
      permission: "attendance.write",
      // SCHOOL, and enforced in the handler: it passes the caller's own
      // schoolId, so a registrar pressing this cannot reach the fleet. The
      // defect `a-fleet-sweep-one-school-could-fire` is what this guards.
      scope: "SCHOOL",
      where: "Attendance",
    },
  },
  {
    key: "attendance.rollup",
    label: "Attendance term rollup",
    // NIGHTLY. Only ENDED terms are rolled up and the work is idempotent, so a
    // missed night costs a slower page and nothing else — which is precisely why
    // it needs to be in this catalogue. A sweep whose absence is invisible is
    // how this one came to exist without a schedule at all: the table sat empty
    // while every attendance overview quietly took the live path.
    everyMinutes: 1440,
    manual: {
      path: "attendance/rollup/refresh",
      permission: "attendance.write",
      // SCHOOL, and genuinely so: the handler already takes the principal and
      // refreshes only their school. It simply had no `scope` at all, which is
      // what a catalogue nothing type-checks lets through.
      scope: "SCHOOL",
      where: "Attendance",
    },
  },
  {
    key: "operator.feedbackDigest",
    label: "Feedback digest",
    // HOURLY — `DEFAULT_FEEDBACK_DIGEST_CRON` is "0 * * * *". Declared as daily
    // when this catalogue was written, which made the console judge it against
    // 2.5 DAYS: it would have reported "OK" on a digest that had been dead since
    // the previous morning.
    everyMinutes: 60,
    manual: {
      path: "operator/feedback/digest/run",
      permission: "platform.feedback.review",
      scope: "PLATFORM",
    },
  },
] as const satisfies readonly ScheduledJob[];

export type JobKey = (typeof SCHEDULED_JOBS)[number]["key"];

export interface JobStatusDto {
  key: string;
  label: string;
  everyMinutes: number;
  lastStartedAt: Date | null;
  lastFinishedAt: Date | null;
  lastOk: boolean | null;
  lastTrigger: string | null;
  lastSummary: unknown;
  lastError: string | null;
  /** No successful run within a generous multiple of its cadence. */
  overdue: boolean;
  /** Has never run at all — a different problem from "late". */
  neverRun: boolean;
  /** SCHEDULE-triggered runs in the last 24 hours, and how many the declared
   *  cadence implies. A hand-run is excluded: it says nothing about the timer. */
  runsInDay: number;
  expectedInDay: number;
  /** Running far MORE often than declared — the opposite failure from `overdue`,
   *  and the one this console could not see. */
  overrunning: boolean;
  /**
   * Items the last run could not process, from the job's own `failed` count.
   *
   * A CROSS-TENANT SWEEP THAT CATCHES PER SCHOOL DOES NOT THROW, so `lastOk` is
   * true and every other signal here is clean: a run that skipped four schools
   * was indistinguishable from a run that did the whole fleet. That is the
   * failure this exists for — the retention purge and the dunning run both count
   * their failures now, and a count nobody surfaces is a count nobody acts on.
   *
   * The convention is narrow and deliberate: `failed` means "items THIS RUN
   * could not process". It is not the alumni broadcast's `unreachable` (a fact
   * about the data, reported and correct) nor a sweep's `skipped` (work that was
   * not due). null when the job reports no such count.
   */
  lastFailed: number | null;
  /**
   * Work that was DUE and that this run did not reach, because it hit its own
   * batch cap.
   *
   * A FOURTH fact, and none of the other three can express it. It is not
   * `failed` (this run tried and could not), not `skipped` (not due), and not
   * `unreachable` (a fact about the data): it is due work, queued behind a cap,
   * that the next run will pick up — or will not, if the backlog grows faster
   * than the cap drains it.
   *
   * Measured on a 3,500-school fleet with 21,918 stranded deliveries after a
   * queue outage: the hourly recovery sweep returned
   * `scanned=500 requeued=500 failed=0` every run — a clean bill of health —
   * while 21,858 rows stayed pending. At 500/hour that is ~44 hours to even
   * ATTEMPT them, and nothing anywhere said so. A capped sweep that reports only
   * what it took looks identical whether the queue is empty or a hundred
   * thousand deep.
   */
  lastBacklog: number | null;
  /** How to run it by hand, if it can be. Absent = timer only. */
  /**
   * `scope` says WHOSE work one press does.
   *   PLATFORM — the fleet, exactly what the timer does. Its permission must be
   *              a platform one, or a school role can fire the whole platform.
   *   SCHOOL   — one tenant. Pressed from the operator console it would sweep
   *              the platform's own org, find nothing and report success, so
   *              the console names where the real control lives instead.
   *   CALLER   — the fleet for a platform operator, the caller's own school for
   *              anyone else. The sweep is cross-tenant and privileged, but its
   *              permission belongs to a school, so the HANDLER decides: it must
   *              pass the caller's schoolId unless they hold `platform.operate`.
   *              See `a-fleet-sweep-one-school-could-fire.spec.ts`.
   */
  manual?: { path: string; permission: string; scope: "PLATFORM" | "SCHOOL" | "CALLER"; where?: string };
}

/** How far past its cadence a job may drift before the console calls it late. */
const LATE_FACTOR = 2.5;

/**
 * How many times over its declared rate a job may fire before the console says
 * so. Generous on purpose: a job whose cron is "every 5 minutes" against a
 * declared 5 will drift a run either side of the hour, and an alert that cries
 * wolf is one people turn off. The failure this exists for was THIRTY times the
 * declared rate, so a threshold of three is nowhere near it.
 */
const OVERRUN_FACTOR = 3;

/**
 * The `failed` count out of a job's own result, if it reports one.
 *
 * Read from the stored summary rather than a column, because the summary is
 * whatever each job returns and this convention is opt-in: a job that has no
 * notion of a partial failure reports nothing and gets null, which is different
 * from zero. Anything non-numeric is treated as absent — a job that returned a
 * string here would otherwise render as a permanent alarm nobody could clear.
 */
function failedCount(summary: unknown): number | null {
  return numberField(summary, "failed");
}

/** Same opt-in contract as `failed` — see `lastBacklog`. */
function backlogCount(summary: unknown): number | null {
  return numberField(summary, "backlog");
}

function numberField(summary: unknown, key: "failed" | "backlog"): number | null {
  if (!summary || typeof summary !== "object") return null;
  const value = (summary as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

@Injectable()
export class JobRunsService {
  private readonly logger = new Logger("JobRuns");

  constructor(@Inject(PrivilegedDatabaseService) private readonly db: PrivilegedDatabaseService) {}

  /**
   * Run a job and record what happened.
   *
   * NEVER swallows the job's own failure — it records it and rethrows, so BullMQ
   * still retries and the queue's failure count stays true. And never lets a
   * recording failure break the job: if this table is unwritable the sweep must
   * still sweep, because the record exists to observe the work and not to gate it.
   */
  async record<T>(job: JobKey, trigger: JobTrigger, fn: () => Promise<T>): Promise<T> {
    // The callback runs HERE, in the caller's process; only the bookkeeping is
    // privileged, and it goes to the worker on its own (a callback cannot).
    const id = await this.openRun(job, trigger).catch((err: Error) => {
      this.logger.warn(`could not open a run record for ${job}: ${err.message}`);
      return null;
    });
    try {
      const result = await fn();
      if (id) {
        // The job's own result object: "billed 0" and "0 because nothing was
        // due" are different facts, and only the summary tells them apart.
        await this.closeRun(id, { ok: true, summary: (result ?? {}) as object }).catch((err: Error) =>
          this.logger.warn(`could not close run ${id}: ${err.message}`),
        );
      }
      return result;
    } catch (err) {
      if (id) await this.closeRun(id, { ok: false, error: String((err as Error).message ?? err).slice(0, 2000) }).catch(() => undefined);
      throw err;
    }
  }

  /** Opens a run's record (privileged: `job_run` is the platform's). Null when there is no client. */
  @RunsPrivileged()
  async openRun(job: JobKey, trigger: JobTrigger): Promise<string | null> {
    const client = this.db.client;
    if (!client) return null;
    const row = await client.jobRun.create({ data: { job, trigger }, select: { id: true } });
    return row.id;
  }

  @RunsPrivileged()
  async closeRun(id: string, outcome: { ok: true; summary: object } | { ok: false; error: string }): Promise<void> {
    const client = this.db.client;
    if (!client) return;
    await client.jobRun.update({
      where: { id },
      data: outcome.ok ? { finishedAt: new Date(), ok: true, summary: outcome.summary } : { finishedAt: new Date(), ok: false, error: outcome.error },
    });
  }

  /**
   * Every scheduled job and how it last went.
   *
   * Driven by the CATALOGUE, not by the history, so a job that has never run
   * appears saying exactly that. Listing only what ran would hide the one case
   * this whole table exists for.
   */
  @RunsPrivileged()
  async status(): Promise<JobStatusDto[]> {
    const client = this.db.client;
    const now = Date.now();
    // One query for the lot: the newest run per job. `DISTINCT ON` is the cheap
    // way to say that in Postgres, and the (job, startedAt) index serves it.
    const rows = client
      ? await client.$queryRaw<
          Array<{
            job: string;
            startedAt: Date;
            finishedAt: Date | null;
            ok: boolean | null;
            trigger: string;
            summary: unknown;
            error: string | null;
          }>
        >`
          SELECT DISTINCT ON (job) job, "startedAt", "finishedAt", ok, trigger, summary, error
          FROM job_run
          ORDER BY job, "startedAt" DESC
        `
      : [];
    // A second cheap aggregate: how often each job actually fired. MANUAL runs
    // are excluded — pressing "Run now" is not evidence about the timer, and
    // counting it would make the console accuse an operator of a fault they
    // caused by asking.
    const counts = client
      ? await client.$queryRaw<Array<{ job: string; runs: bigint }>>`
          SELECT job, count(*) AS runs
          FROM job_run
          WHERE trigger = 'SCHEDULE' AND "startedAt" > now() - interval '24 hours'
          GROUP BY job
        `
      : [];
    const runsByJob = new Map(counts.map((c) => [c.job, Number(c.runs)]));
    const byJob = new Map(rows.map((r) => [r.job, r]));
    return SCHEDULED_JOBS.map((j) => {
      const last = byJob.get(j.key);
      const lateAfterMs = j.everyMinutes * 60_000 * LATE_FACTOR;
      const runsInDay = runsByJob.get(j.key) ?? 0;
      // A daily job expects 1; an hourly job 24. Rounded up so a job that fires
      // slightly off the hour is never accused on a rounding artefact.
      const expectedInDay = Math.max(1, Math.ceil(1440 / j.everyMinutes));
      return {
        key: j.key,
        label: j.label,
        everyMinutes: j.everyMinutes,
        lastStartedAt: last?.startedAt ?? null,
        lastFinishedAt: last?.finishedAt ?? null,
        lastOk: last?.ok ?? null,
        lastTrigger: last?.trigger ?? null,
        lastSummary: last?.summary ?? null,
        lastBacklog: backlogCount(last?.summary ?? null),
        lastFailed: failedCount(last?.summary),
        lastError: last?.error ?? null,
        neverRun: !last,
        runsInDay,
        expectedInDay,
        overrunning: runsInDay > expectedInDay * OVERRUN_FACTOR,
        ...("manual" in j
          ? { manual: (j as { manual: NonNullable<JobStatusDto["manual"]> }).manual }
          : {}),
        overdue: Boolean(last) && now - new Date(last!.startedAt).getTime() > lateAfterMs,
      };
    });
  }
}
