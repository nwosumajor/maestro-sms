// =============================================================================
// PublicService — pre-auth website surface (school directory + onboarding intake)
// =============================================================================
// All reads/writes here are PUBLIC (no session). The School registry is global /
// RLS-exempt, so we resolve it under a placeholder GUC (never client-supplied
// tenant data). onboarding_request is likewise global (no schoolId); the public
// submit inserts via the least-privilege app role (SELECT/INSERT grant only).
// Nothing here can touch tenant-scoped student/user data.
// =============================================================================

import { BadRequestException, Inject, Injectable, Logger } from "@nestjs/common";
import bcrypt from "bcryptjs";
import { Prisma, prisma } from "@sms/db";
import {
  LEGAL_DOCS_VERSION,
  PUBLIC_SCHOOL_PAGE_SIZE,
  isModuleKey,
  isPlan,
  passwordResetAddress,
  type PublicSchoolDto,
  type PublicSchoolPageDto,
} from "@sms/types";
import {
  AUDIT_LOG_SERVICE,
  TENANT_DATABASE,
  type AuditLogService,
  type TenantDatabase,
  type TenantTx,
} from "../integrity/integrity.foundation";
import { NotificationService } from "../notifications/notification.service";
import { EmailService } from "../notifications/email.service";
import { PrivilegedDatabaseService } from "../common/privileged-database.service";
import { assertNotPublishedPassword } from "../auth/published-secrets";
import { inviteStillLive, mintPasswordResetToken, verifyInviteToken, verifyPasswordResetToken } from "../auth/invite";
import { publicWebUrl } from "../common/public-url";
import { likeLiteral } from "../common/like-literal";

import { RunsPrivileged } from "../common/privileged-ops/runs-privileged";
const ZERO = "00000000-0000-0000-0000-000000000000";

export interface OnboardingRequestInput {
  schoolName: string;
  schoolType?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  website?: string | null;
  studentCount?: number | null;
  staffCount?: number | null;
  ownerName?: string | null;
  ownerPhone?: string | null;
  contactName: string;
  contactRole?: string | null;
  contactEmail: string;
  contactPhone?: string | null;
  principalName?: string | null;
  principalEmail?: string | null;
  desiredSlug?: string | null;
  desiredPlan?: string | null;
  desiredModules?: string[] | null;
  currentSystem?: string | null;
  referralCode?: string | null;
  agentCode?: string | null;
  notes?: string | null;
}

@Injectable()
export class PublicService {
  private readonly logger = new Logger(PublicService.name);

  constructor(
    @Inject(TENANT_DATABASE) private readonly db: TenantDatabase,
    @Inject(AUDIT_LOG_SERVICE) private readonly audit: AuditLogService,
    private readonly notifications: NotificationService,
    private readonly email: EmailService,
    private readonly privileged: PrivilegedDatabaseService,
  ) {}

  /**
   * Record a credential event on a PUBLIC path.
   *
   * These routes are unauthenticated, but they are not anonymous: the token
   * names the user, so the audit row has a real actor and lands in that user's
   * own school. Never the token, never the password, never the address — only
   * that the account's credentials were set, and when.
   *
   * The audit log is where a school answers "how did somebody get into this
   * account", and an emailed reset link is the likeliest way in. Before this,
   * login, failed login, lockout, the in-app change and the operator's forced
   * reset were all recorded — while the three ways a password is actually set
   * from outside the app were not. An investigator saw failed logins, then
   * successful ones, and nothing in between to explain the change.
   */
  private async auditCredentialEvent(
    schoolId: string,
    userId: string,
    action: "auth.password.reset.requested" | "auth.password.reset.completed" | "auth.invite.accepted",
    tx?: TenantTx,
  ): Promise<void> {
    await this.audit.record({ actorId: userId, action, entity: "user", entityId: userId, schoolId }, tx);
  }

  /**
   * PUBLIC: a PAGE of onboarded (ACTIVE) schools for the parent directory,
   * searched in SQL. The admission-form fee is deliberately public — applicants
   * must see the cost before they fill a five-minute form.
   *
   * IT USED TO RETURN EVERY SCHOOL. Unpaged, unsearchable, on an endpoint
   * anybody on the internet can call, and the directory page rendered all of
   * them. Measured at 5,003 schools: 678 KB and a 631 ms render — the slowest
   * page in the application by an order of magnitude, growing linearly with the
   * fleet, on the public front door. The route's own comment conceded the shape
   * and answered it with a rate limit, which bounds how OFTEN the cost is paid
   * rather than the cost.
   *
   * It was also the wrong product at that size: nobody finds their child's
   * school by scrolling five thousand names. So the reader gets a SEARCH that
   * runs in the database, and the total says what is not shown — widening the
   * reach without widening what is public, which is unchanged: name, slug,
   * admission fee, currency.
   */
  async listSchools(opts: { q?: string; page?: number } = {}): Promise<PublicSchoolPageDto> {
    const pageSize = PUBLIC_SCHOOL_PAGE_SIZE;
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const q = (opts.q ?? "").trim().slice(0, 80);
    // The search is a plain prefix/contains on the school's own name — the only
    // field a family knows. `mode: insensitive` because "St Andrews" is how
    // somebody types it.
    const where = {
      status: "ACTIVE",
      isPlatform: false,
      ...(q ? { name: { contains: likeLiteral(q), mode: "insensitive" as const } } : {}),
    };
    return this.db.runAsTenant({ schoolId: ZERO, userId: ZERO }, async (tx) => {
      // COUNTED in the database, and counted over the SAME predicate the page is
      // drawn from — a total the caller cannot reconcile with the list is worse
      // than no total.
      const [items, total] = await Promise.all([
        tx.school.findMany({
          where,
          select: { id: true, name: true, slug: true, admissionFormFeeMinor: true, currency: true },
          orderBy: { name: "asc" },
          skip: (page - 1) * pageSize,
          take: pageSize,
        }),
        tx.school.count({ where }),
      ]);
      return { items: items as PublicSchoolDto[], total, page, pageSize };
    });
  }

  /** The schools behind a set of slugs — what an enrolment form needs once a
   *  family has CHOSEN, which is a different question from browsing. Bounded by
   *  the number a family may apply to, so it cannot be used to walk the fleet. */
  async schoolsBySlugs(slugs: string[]): Promise<PublicSchoolDto[]> {
    const wanted = [...new Set(slugs.map((s) => s.trim().toLowerCase()).filter(Boolean))].slice(0, 20);
    if (wanted.length === 0) return [];
    return this.db.runAsTenant({ schoolId: ZERO, userId: ZERO }, (tx) =>
      tx.school.findMany({
        where: { status: "ACTIVE", isPlatform: false, slug: { in: wanted } },
        select: { id: true, name: true, slug: true, admissionFormFeeMinor: true, currency: true },
        orderBy: { name: "asc" },
      }) as Promise<PublicSchoolDto[]>,
    );
  }

  /** PUBLIC: a prospective principal asks to onboard their school. Records the
   *  requested plan/modules as a WISH (operator decides at provisioning) and
   *  alerts every platform owner in-app — a request must never sit unseen. */
  @RunsPrivileged()
  async submitOnboardingRequest(input: OnboardingRequestInput) {
    const desiredSlug = input.desiredSlug?.trim().toLowerCase() || null;
    // Sanitise the wish: only a real tier / real module keys survive (the values
    // come from an unauthenticated form — never trust them shapes-deep).
    const desiredPlan = input.desiredPlan && isPlan(input.desiredPlan) ? input.desiredPlan : null;
    const desiredModules = (input.desiredModules ?? []).filter(isModuleKey);
    // Referral code: stored as a RAW string (normalised) — resolved to its
    // owning school only at provisioning, on the privileged client. An invalid
    // code just resolves to nothing; it can't block a signup.
    const rawReferral = input.referralCode?.trim().toUpperCase() ?? "";
    const referralCode = /^[A-Z0-9-]{4,40}$/.test(rawReferral) ? rawReferral : null;
    const rawAgent = input.agentCode?.trim().toUpperCase() ?? "";
    const agentCode = /^[A-Z0-9-]{3,40}$/.test(rawAgent) ? rawAgent : null;
    const created = await this.db.runAsTenant({ schoolId: ZERO, userId: ZERO }, (tx) =>
      tx.onboardingRequest.create({
        data: {
          schoolName: input.schoolName,
          schoolType: input.schoolType ?? null,
          address: input.address ?? null,
          city: input.city ?? null,
          state: input.state ?? null,
          country: input.country ?? null,
          website: input.website?.trim() || null,
          studentCount: input.studentCount ?? null,
          staffCount: input.staffCount ?? null,
          ownerName: input.ownerName ?? null,
          ownerPhone: input.ownerPhone ?? null,
          contactName: input.contactName,
          contactRole: input.contactRole ?? null,
          contactEmail: input.contactEmail,
          contactPhone: input.contactPhone ?? null,
          principalName: input.principalName?.trim() || null,
          principalEmail: input.principalEmail?.trim().toLowerCase() || null,
          desiredSlug,
          desiredPlan,
          desiredModules: desiredModules.length > 0 ? (desiredModules as Prisma.InputJsonValue) : Prisma.JsonNull,
          currentSystem: input.currentSystem?.trim() || null,
          referralCode,
          agentCode,
          // Clickwrap evidence: the schema requires legalAccepted === true, so
          // every stored request carries the pack version in force at submit.
          legalVersion: LEGAL_DOCS_VERSION,
          notes: input.notes ?? null,
          status: "NEW",
        },
        select: { id: true, status: true },
      }),
    );
    const summary = [
      desiredPlan ? `${desiredPlan} plan` : null,
      input.studentCount ? `~${input.studentCount} students` : null,
      input.state ? `${input.city ? `${input.city}, ` : ""}${input.state}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    await this.notifyPlatformOwners(created.id, input.schoolName, summary);
    // Acknowledge the REQUESTER by email (they have no account yet, so this is a
    // direct send). Best-effort — the request row is already saved.
    //
    // A FIXED MESSAGE, AND NOT TOO MANY OF THEM (finding F42). This form is
    // unauthenticated and nothing proves the submitter owns `contactEmail`, so
    // echoing the typed school and contact names into the subject and body let
    // anybody send their own words — a link, a fake invoice — to any address
    // from the platform's verified sender, which is the sender receipts and
    // password resets depend on. Nothing typed into the form is repeated; the
    // plan is a validated tier name, not free text. And one address receives at
    // most ACK_LIMIT acknowledgements a day however many requests name it — the
    // per-IP limit bounds one sender, not one victim. The requests are still all
    // recorded for the operator.
    const ACK_LIMIT = 3;
    const acksToday = await this.db.runAsTenant({ schoolId: ZERO, userId: ZERO }, (tx) =>
      tx.onboardingRequest.count({
        where: {
          contactEmail: { equals: input.contactEmail, mode: "insensitive" },
          createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        },
      }),
    );
    if (acksToday <= ACK_LIMIT) {
      await this.email.send(
        input.contactEmail,
        "We received your onboarding request",
        "Hello,\n\n" +
          "Thank you for your request to bring your school onto MAESTRO-SMS" +
          `${desiredPlan ? ` on the ${desiredPlan} plan` : ""}. Our team reviews every request ` +
          "and will get back to you within 1–2 working days.\n\n" +
          "If you did not make this request, you can ignore this email.\n\n— The MAESTRO-SMS team",
      );
    }
    return created;
  }

  /**
   * PUBLIC: accept a provisioning invite — set the account's FIRST password.
   * The signed token (7-day expiry) identifies the account; single-use is
   * enforced by only honouring it while the account has NEVER set a password
   * (passwordChangedAt IS NULL — exactly the forced-first-reset state every
   * provisioned admin starts in). One generic error for every failure mode so
   * the endpoint never confirms which accounts/tokens exist.
   */
  async acceptInvite(token: string, password: string): Promise<{ ok: true; email: string; schoolSlug: string }> {
    const invite = verifyInviteToken(token);
    if (!invite) throw new BadRequestException("This invite link is invalid or has expired");
    assertNotPublishedPassword(password);
    // Hash OUTSIDE the tenant tx (bcrypt is slow; keep the interactive tx fast).
    const passwordHash = await bcrypt.hash(password, 10);
    const result = await this.db.runAsTenant(
      { schoolId: invite.schoolId, userId: invite.userId },
      async (tx) => {
        const user = await tx.user.findFirst({
          where: { id: invite.userId },
          select: { id: true, email: true, passwordChangedAt: true, tempPasswordSetAt: true, status: true },
        });
        // Used, superseded by a later reset/re-issue, or never for this
        // credential: one answer for all three (see invite.ts).
        if (!user || user.status !== "ACTIVE" || !inviteStillLive(invite, user)) return null;
        await tx.user.update({
          where: { id: user.id },
          // Any outstanding temp credential is now dead — clear its marker so the
          // staleness check is not left watching a password that no longer exists.
          data: { passwordHash, passwordChangedAt: new Date(), tempPasswordSetAt: null },
        });
        // The first password an account ever has, set from outside the app.
        await this.auditCredentialEvent(invite.schoolId, user.id, "auth.invite.accepted", tx);
        // A switched-off school issues nothing. The invite was valid when it was
        // sent; accepting it now would create a working account in a school that
        // has no access, which is a worse answer than a plain refusal.
        const school = await tx.school.findFirst({
          where: { id: invite.schoolId },
          select: { slug: true, status: true },
        });
        if (school?.status !== "ACTIVE") {
          throw new BadRequestException(
            "This school's access has been suspended by the platform, so the invitation cannot be accepted.",
          );
        }
        return { email: user.email, schoolSlug: school?.slug ?? "" };
      },
    );
    if (!result) throw new BadRequestException("This invite link is invalid or has expired");
    return { ok: true, ...result };
  }

  /**
   * PUBLIC: "forgot password" — email a 30-minute single-use reset link.
   * ALWAYS answers ok (whether or not the email exists — no account oracle).
   * The lookup reuses the SECURITY DEFINER login function, so the app role can
   * find the account across tenants without weakening RLS.
   */
  async requestPasswordReset(email: string): Promise<{ ok: true }> {
    // ANSWER IMMEDIATELY, THEN DO THE WORK.
    //
    // The response body was already constant — always {ok:true}, errors
    // swallowed — so there was no oracle in what we SAY. There was one in how
    // long we take to say it. A known address cost two extra queries, a JWT
    // sign and an awaited email send; an unknown one returned after a single
    // lookup. Measured locally with the mail provider STUBBED, so with no
    // network call at all, that was still 0.06s against 0.01s — and a real
    // provider turns the gap into hundreds of milliseconds. Anyone can sit and
    // ask "does this address have an account here?" and read the answer off a
    // stopwatch.
    //
    // Detaching also stops a person who is waiting on a web page from waiting
    // on somebody else's SMTP.
    void this.deliverPasswordReset(email);
    return { ok: true };
  }

  /** The actual work, off the response path. Never throws to a caller: failures
   *  are logged, exactly as they were when this ran inline. */
  private async deliverPasswordReset(email: string): Promise<void> {
    try {
      const rows = await prisma.$queryRaw<
        Array<{ id: string; school_id: string; status: string; name: string }>
      >`SELECT * FROM app_login_lookup(${email})`;
      const user = rows[0];
      if (!user || user.status !== "ACTIVE") return;
      const detail = await this.db.runAsTenant({ schoolId: user.school_id, userId: user.id }, async (tx) => {
        const u = await tx.user.findFirst({
          where: { id: user.id },
          select: { passwordChangedAt: true, email: true, contactEmail: true, loginEmailGenerated: true },
        });
        // Same for a password reset: a new password in a school nobody can sign
        // in to is a false promise, and the link is a route into a tenant the
        // platform has switched off.
        const school = await tx.school.findFirst({
          where: { id: user.school_id },
          select: { slug: true, status: true },
        });
        if (school?.status !== "ACTIVE") {
          throw new BadRequestException(
            "This school's access has been suspended by the platform, so the password cannot be reset.",
          );
        }
        // Recorded for a REAL account only — an unknown address has no actor to
        // attribute it to, and inventing one would put attacker-supplied text in
        // the log. This is also the row that shows somebody probing an account:
        // a run of requests nobody completed is a story worth being able to read.
        await this.auditCredentialEvent(user.school_id, user.id, "auth.password.reset.requested", tx);
        return {
          passwordChangedAt: u?.passwordChangedAt ?? null,
          slug: school?.slug ?? "",
          // Named in the email: the sign-in ID is usually NOT this mailbox, so
          // the reader is told which account the link resets and what to type.
          signInId: u?.email ?? "",
          // SECURITY: the link goes to the account's OWN mailbox, resolved from
          // the stored row — never the typed string, and never a login
          // identifier the platform minted on a domain it does not own (whoever
          // registers that domain would receive every reset link for it).
          to: u ? passwordResetAddress(u, school?.slug ?? "") : null,
        };
      });
      if (!detail.to) {
        // Nowhere safe to send it. Logged by id only — the address is the thing
        // that is not ours. The platform operator can reset it
        // (POST /operator/tenants/:schoolId/users/:userId/reset-password).
        this.logger.warn(`password-reset: user ${user.id} has no deliverable mailbox; nothing sent`);
        return;
      }
      const base = publicWebUrl();
      const link = `${base}/reset-password?token=${encodeURIComponent(
        mintPasswordResetToken(user.id, user.school_id, detail.passwordChangedAt),
      )}`;
      await this.email.send(
        detail.to,
        "Reset your MAESTRO-SMS password",
        `Hello ${user.name},\n\nSomebody asked to reset the password for the MAESTRO-SMS account that signs in as ` +
          `${detail.signInId}. Use this link to set a new password (valid for 30 minutes, works once):\n\n` +
          `${link}\n\nIf you didn't request this, you can ignore this email — your password is unchanged.` +
          `\n\n— MAESTRO-SMS`,
      );
    } catch (err) {
      this.logger.warn(`password-reset request failed: ${(err as Error).message}`);
    }
  }

  /** PUBLIC: apply a password reset. Single-use via the pca binding (see
   *  invite.ts); one generic error for every failure mode. A completed reset
   *  also LIFTS a lockout — it proves the owner's mailbox (see below). */
  async confirmPasswordReset(token: string, password: string): Promise<{ ok: true; email: string; schoolSlug: string }> {
    const reset = verifyPasswordResetToken(token);
    if (!reset) throw new BadRequestException("This reset link is invalid or has expired");
    assertNotPublishedPassword(password);
    const passwordHash = await bcrypt.hash(password, 10);
    const result = await this.db.runAsTenant({ schoolId: reset.schoolId, userId: reset.userId }, async (tx) => {
      const user = await tx.user.findFirst({
        where: { id: reset.userId },
        select: { id: true, email: true, status: true, passwordChangedAt: true },
      });
      if (!user || user.status !== "ACTIVE") return null;
      if ((user.passwordChangedAt?.getTime() ?? 0) !== reset.pca) return null; // used / superseded
      await tx.user.update({
        where: { id: user.id },
        // AND THE LOCK (finding F6). A completed reset proves the account's own
        // mailbox — the link only ever goes there (`passwordResetAddress`) — so
        // it is the owner's way back from a lock a stranger put on them, which
        // used to need the platform operator. The counters go too: the person
        // who just proved they own the account is not the one guessing.
        data: {
          passwordHash,
          passwordChangedAt: new Date(),
          tempPasswordSetAt: null,
          failedLoginCount: 0,
          locked: false,
          lockedUntil: null,
          lastFailedLoginAt: null,
        },
      });
      // In the SAME transaction as the password: a credential change that is
      // recorded only sometimes is worse than one recorded never, because the
      // gaps look like nothing happened.
      await this.auditCredentialEvent(reset.schoolId, user.id, "auth.password.reset.completed", tx);
      const school = await tx.school.findFirst({ where: { id: reset.schoolId }, select: { slug: true } });
      return { email: user.email, schoolSlug: school?.slug ?? "" };
    });
    if (!result) throw new BadRequestException("This reset link is invalid or has expired");
    return { ok: true, ...result };
  }

  /** Best-effort in-app alert to every super_admin. Failure must NEVER fail the
   *  public submit — the request row is already saved. Owners normally live in
   *  the isPlatform org (found under its GUC with the app role); if none are
   *  there (older seeds parked the owner in a demo school), fall back to a
   *  privileged GLOBAL role lookup and notify each owner in their own tenant. */
  private async notifyPlatformOwners(requestId: string, schoolName: string, summary: string): Promise<void> {
    try {
      let owners: { id: string; schoolId: string }[] = [];
      const platform = await this.db.runAsTenant({ schoolId: ZERO, userId: ZERO }, (tx) =>
        tx.school.findFirst({ where: { isPlatform: true }, select: { id: true } }),
      );
      if (platform) {
        const rows = await this.db.runAsTenant({ schoolId: platform.id, userId: ZERO }, (tx) =>
          tx.user.findMany({
            where: { roles: { some: { role: { name: "super_admin" } } } },
            select: { id: true },
          }),
        );
        owners = rows.map((r) => ({ id: r.id, schoolId: platform.id }));
      }
      if (owners.length === 0 && this.privileged.client) {
        const rows = await this.privileged.client.user.findMany({
          where: { roles: { some: { role: { name: "super_admin" } } } },
          select: { id: true, schoolId: true },
        });
        owners = rows;
      }
      for (const owner of owners) {
        // Actor = the recipient: the audit row's actorId is FK'd to a real user
        // and this event has no human actor (public form). Same constraint the
        // careers intake hit — never use a placeholder uuid as an audit actor.
        await this.notifications.enqueue(
          { schoolId: owner.schoolId, userId: owner.id },
          {
            recipientId: owner.id,
            type: "ONBOARDING_REQUEST",
            title: "New school onboarding request",
            body: `${schoolName} asked to join${summary ? ` (${summary})` : ""}. Review it in the operator console.`,
            data: { onboardingRequestId: requestId },
            channels: ["EMAIL"],
          },
        );
      }
    } catch (err) {
      this.logger.warn(`onboarding-request owner notification failed: ${(err as Error).message}`);
    }
  }
}
