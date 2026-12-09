// =============================================================================
// Recovery email — the real mailbox a person's password-reset link goes to
// =============================================================================
// A sign-in ID is usually NOT a mailbox (`admin@<slug>.school`,
// `adams.james@<slug>.com`, `owner@sms.platform`), and the reset rightly
// refuses to mail one (`passwordResetAddress`). So an account with no
// `contactEmail` could never reset a forgotten password — and nothing let a
// person record one: /account had phone and language and no email, and the
// platform provisioned every school's founding admin and principal without
// one. This is the missing door.
//
// Three rules:
//   1. A new address takes effect ONLY when the link sent to it is opened. A
//      typo then fails loudly (no link arrives) instead of silently handing
//      every future reset link to a stranger.
//   2. The OWNER changes their own, after re-entering their password (step-up
//      at the controller): whoever controls the recovery email controls the
//      account. The previous address is told when it changes.
//   3. A school administrator may set one ONLY for an account that has NONE —
//      somebody locked out of an account they cannot recover. It still goes
//      through the confirmation link, the member is told in-app, and an
//      address that exists is never replaced by anybody but its owner.
// =============================================================================
import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from "@nestjs/common";
import {
  passwordResetAddress,
  recoveryEmailProblem,
  requiresContactEmail,
  deliverableEmail,
  type MemberRecoveryEmailDto,
  type RecoveryEmailStatusDto,
} from "@sms/types";
import { Prisma } from "@sms/db";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type Principal,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { EmailService } from "../notifications/email.service";
import { NotificationService } from "../notifications/notification.service";
import { mintRecoveryEmailToken, recoveryEmailDigest, verifyRecoveryEmailToken } from "../auth/invite";
import { publicWebUrl } from "../common/public-url";
import { likeLiteral } from "../common/like-literal";

/** "ayodele@gmail.com" -> "a•••@gmail.com" — enough to recognise, not to read. */
export function maskEmail(address: string): string {
  const [local, domain] = address.split("@");
  if (!domain) return "•••";
  return `${local.slice(0, 1)}•••@${domain}`;
}

const LIST_PAGE = 50;

@Injectable()
export class RecoveryEmailService {
  private readonly logger = new Logger("RecoveryEmail");

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly email: EmailService,
    private readonly notifications: NotificationService,
  ) {}

  private ctx(p: Principal) {
    return { schoolId: p.schoolId, userId: p.userId };
  }

  private async slugOf(tx: TenantTx, schoolId: string): Promise<string> {
    const s = await tx.school.findFirst({ where: { id: schoolId }, select: { slug: true } });
    return s?.slug ?? "";
  }

  /** The caller's own: sign-in ID, recovery email, and where a reset would go. */
  async status(p: Principal): Promise<RecoveryEmailStatusDto> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const u = await tx.user.findFirst({
        where: { id: p.userId },
        select: { email: true, contactEmail: true, loginEmailGenerated: true },
      });
      if (!u) throw new NotFoundException("Account not found");
      const slug = await this.slugOf(tx, p.schoolId);
      return {
        signInId: u.email,
        recoveryEmail: deliverableEmail({ contactEmail: u.contactEmail, loginEmailGenerated: true }),
        resetGoesTo: passwordResetAddress(u, slug),
        noticesGoTo: deliverableEmail(u),
        needed: p.roles.some((r) => requiresContactEmail(r)),
      };
    });
  }

  /** The owner asks to change their own (step-up at the controller). */
  async requestOwnChange(p: Principal, address: string): Promise<{ sentTo: string }> {
    const to = address.trim().toLowerCase();
    const prepared = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      const u = await tx.user.findFirst({
        where: { id: p.userId },
        select: { id: true, name: true, email: true, contactEmail: true, loginEmailGenerated: true },
      });
      if (!u) throw new NotFoundException("Account not found");
      const problem = recoveryEmailProblem(to, u, await this.slugOf(tx, p.schoolId));
      if (problem) throw new BadRequestException(problem);
      if ((u.contactEmail ?? "").trim().toLowerCase() === to) {
        throw new ConflictException("That is already the email address on your account.");
      }
      await this.audit.record(
        { actorId: p.userId, action: "auth.recovery_email.change_requested", entity: "user", entityId: u.id, schoolId: p.schoolId, metadata: { by: "self" } },
        tx,
      );
      return { name: u.name, token: mintRecoveryEmailToken(u.id, p.schoolId, to, u.contactEmail) };
    });
    await this.sendConfirmation(to, prepared.name, prepared.token, false);
    return { sentTo: to };
  }

  /**
   * A school administrator sets one for a member who has NONE (rbac.manage +
   * step-up at the controller). Refused when the member already has somewhere
   * a reset can go: only its owner may replace that.
   */
  async requestForMember(p: Principal, userId: string, address: string): Promise<{ sentTo: string }> {
    if (userId === p.userId) {
      throw new BadRequestException("Set your own email address from your Account page.");
    }
    const to = address.trim().toLowerCase();
    const prepared = await this.db.runAsTenant(this.ctx(p), async (tx) => {
      // RLS confines this to the caller's school: another school's member is
      // simply not found, in the same words as an unknown id (404-not-403).
      const u = await tx.user.findFirst({
        where: { id: userId, status: "ACTIVE" },
        select: {
          id: true, name: true, email: true, contactEmail: true, loginEmailGenerated: true,
          roles: { select: { role: { select: { name: true } } } },
        },
      });
      if (!u) throw new NotFoundException("Member not found");
      if (!u.roles.some((r) => requiresContactEmail(r.role.name))) {
        throw new BadRequestException("Pupils do not need an email address: their school mail goes to their guardians.");
      }
      const slug = await this.slugOf(tx, p.schoolId);
      if (passwordResetAddress(u, slug)) {
        throw new ConflictException(
          "This member already has an email address. Only they can change it, from their Account page, so nobody else can redirect their password resets or school notices.",
        );
      }
      const problem = recoveryEmailProblem(to, u, slug);
      if (problem) throw new BadRequestException(problem);
      await this.audit.record(
        { actorId: p.userId, action: "auth.recovery_email.change_requested", entity: "user", entityId: u.id, schoolId: p.schoolId, metadata: { by: "administrator" } },
        tx,
      );
      return { name: u.name, token: mintRecoveryEmailToken(u.id, p.schoolId, to, u.contactEmail) };
    });
    await this.sendConfirmation(to, prepared.name, prepared.token, true);
    // The member is told on the platform itself — they have no mailbox on
    // record, which is the whole reason this was needed. After the commit.
    try {
      await this.notifications.enqueue(this.ctx(p), {
        recipientId: userId,
        type: "GENERIC",
        title: "An email address was proposed for your account",
        body:
          `A school administrator asked to set your email address to ${maskEmail(to)}. It takes effect only when ` +
          `the link sent to that address is opened. If this is not your address, tell your school administrator, ` +
          `and set your own on your Account page.`,
      });
    } catch (err) {
      this.logger.warn(`recovery-email: in-app notice to ${userId} failed: ${(err as Error).message}`);
    }
    return { sentTo: to };
  }

  /**
   * Members of the caller's school who cannot reset a forgotten password by
   * email: ACTIVE, not pupil-only, and with no address the reset would use —
   * the SAME predicate as `passwordResetAddress`, in SQL, paged and counted.
   */
  async listMissing(
    p: Principal,
    page = 1,
    q?: string,
    group?: "staff" | "parents",
  ): Promise<{ items: MemberRecoveryEmailDto[]; total: number; page: number; pageSize: number; byGroup: { staff: number; parents: number } }> {
    return this.db.runAsTenant(this.ctx(p), async (tx) => {
      const slug = await this.slugOf(tx, p.schoolId);
      const minted = [`admin@${slug}.school`, `principal@${slug}.school`];
      const like = q?.trim() ? `%${likeLiteral(q.trim())}%` : null;
      // ONE PASS. Each person's roles are folded into two flags by an index
      // lookup on user_role: STAFF hold any role but student and parent, a
      // PARENT holds the parent role, and somebody who is both counts in both.
      // Pupils (neither flag) drop out here. Measured as the app role on a
      // 43,500-pupil school with 31,500 parents and staff: two EXISTS-per-flag
      // counts took 541 ms + 80 ms; this answers all three in 137 ms, and grows
      // with the people missing an address, never with the school's age.
      const from = Prisma.sql`
        FROM "user" u
        JOIN LATERAL (
          SELECT bool_or(r.name NOT IN ('student', 'parent')) AS staff, bool_or(r.name = 'parent') AS parent
          FROM user_role ur JOIN role r ON r.id = ur."roleId"
          WHERE ur."userId" = u.id
        ) x ON x.staff OR x.parent
        WHERE u."schoolId" = ${p.schoolId}::uuid
          AND u.status = 'ACTIVE'
          AND (u."loginEmailGenerated" OR lower(u.email) = ANY(${minted}) OR lower(u.email) LIKE '%@sms.platform')
          AND (
            u."contactEmail" IS NULL OR btrim(u."contactEmail") = ''
            OR lower(btrim(u."contactEmail")) = lower(btrim(u.email))
            OR lower(btrim(u."contactEmail")) = ANY(${minted})
            OR lower(u."contactEmail") LIKE '%@sms.platform'
          )`;
      // The tab and the search narrow the LIST and its total, never the split:
      // the split is the headline a school reads to decide who to chase.
      const narrow = Prisma.sql`(TRUE
        ${group === "parents" ? Prisma.sql`AND x.parent` : group === "staff" ? Prisma.sql`AND x.staff` : Prisma.empty}
        ${like ? Prisma.sql`AND (u.name ILIKE ${like} OR u.email ILIKE ${like})` : Prisma.empty})`;
      const [counts] = await tx.$queryRaw<Array<{ total: number; staff: number; parents: number }>>`
        SELECT count(*) FILTER (WHERE ${narrow})::int AS total,
               count(*) FILTER (WHERE x.staff)::int AS staff,
               count(*) FILTER (WHERE x.parent)::int AS parents
        ${from}`;
      const safePage = Math.max(1, page);
      const rows = await tx.$queryRaw<Array<{ id: string; name: string; email: string }>>`
        SELECT u.id, u.name, u.email ${from} AND ${narrow}
        ORDER BY u.name, u.id LIMIT ${LIST_PAGE} OFFSET ${(safePage - 1) * LIST_PAGE}`;
      return {
        items: rows.map((r) => ({ userId: r.id, name: r.name, signInId: r.email, hasResetAddress: false })),
        total: counts?.total ?? 0,
        page: safePage,
        pageSize: LIST_PAGE,
        byGroup: { staff: counts?.staff ?? 0, parents: counts?.parents ?? 0 },
      };
    });
  }

  /** PUBLIC (the emailed link): make the pending address the recovery email. */
  async confirm(token: string): Promise<{ ok: true; recoveryEmail: string }> {
    const t = verifyRecoveryEmailToken(token);
    if (!t) throw new BadRequestException("This confirmation link is invalid or has expired.");
    const outcome = await this.db.runAsTenant({ schoolId: t.schoolId, userId: t.userId }, async (tx) => {
      const u = await tx.user.findFirst({
        where: { id: t.userId },
        select: { id: true, name: true, status: true, contactEmail: true },
      });
      if (!u || u.status !== "ACTIVE") return null;
      // Bound to the address the account had when the link was sent: once it
      // changes (this link, another, or an administrator's), every older
      // link is dead.
      if (recoveryEmailDigest(u.contactEmail) !== t.prev) return null;
      await tx.user.update({ where: { id: u.id }, data: { contactEmail: t.address } });
      // The link proves the mailbox; the person who opened it is that
      // mailbox's owner, recorded as the account (as a completed reset is).
      await this.audit.record(
        { actorId: u.id, action: "auth.recovery_email.changed", entity: "user", entityId: u.id, schoolId: t.schoolId, metadata: { replaced: Boolean(u.contactEmail) } },
        tx,
      );
      return { name: u.name, previous: deliverableEmail({ contactEmail: u.contactEmail, loginEmailGenerated: true }) };
    });
    if (!outcome) throw new BadRequestException("This confirmation link is invalid or has expired.");
    // The previous address is told — the one warning a takeover through this
    // route cannot suppress.
    if (outcome.previous && outcome.previous.toLowerCase() !== t.address.toLowerCase()) {
      await this.email.send(
        outcome.previous,
        "The email address on your MAESTRO-SMS account was changed",
        `Hello ${outcome.name},\n\nThe email address on your MAESTRO-SMS account was changed to ${maskEmail(t.address)}. ` +
          `School notices and password-reset links will now go there.\n\nIf you did not do this, contact your school administrator ` +
          `straight away.\n\n— MAESTRO-SMS`,
      );
    }
    return { ok: true, recoveryEmail: t.address };
  }

  private async sendConfirmation(to: string, name: string, token: string, byAdministrator: boolean): Promise<void> {
    const link = `${publicWebUrl()}/recovery-email?token=${encodeURIComponent(token)}`;
    const who = byAdministrator ? "Your school administrator has asked" : "You asked";
    const r = await this.email.send(
      to,
      "Confirm your MAESTRO-SMS email address",
      `Hello ${name},\n\n${who} to use this address as the email address for your MAESTRO-SMS account. ` +
        `School notices, receipts and password-reset links will be sent here.\n\nConfirm it with this link (valid for 24 hours):\n\n${link}\n\n` +
        `If you did not expect this, ignore this email and nothing will change.\n\n— MAESTRO-SMS`,
    );
    if (!r.ok) {
      throw new BadRequestException(
        "The confirmation email could not be sent. Check the address and try again in a few minutes.",
      );
    }
  }
}
