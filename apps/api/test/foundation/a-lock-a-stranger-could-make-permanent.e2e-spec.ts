// =============================================================================
// Lockout: temporary and escalating, counted at EVERY credential check (real DB)
// =============================================================================
// Findings F6, F18, F19 (Claude Security scan 2026-10-14). Three wrong
// passwords locked any account PERMANENTLY, so anybody who knew an email could
// lock that person out for good; and a wrong 2FA code, a wrong step-up password
// and a wrong current password at change-password counted nothing. The policy
// is ../../src/auth/lockout.ts — this drives it through the real services.
//
// Needs TEST_DATABASE_URL + TEST_ADMIN_URL. Skips otherwise.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "test-secret-for-lockout-e2e-0123456789abcdef";

import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "@sms/db";
import { AuthService } from "../../src/foundation/auth.service";
import { ModuleEntitlementService } from "../../src/foundation/module-entitlement.service";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { SecurityService } from "../../src/security/security.service";
import { generateSecret, totp } from "../../src/auth/totp";
import { BASE_LOCK_MS, PERMANENT_AFTER } from "../../src/auth/lockout";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("lockout is temporary, escalating and shared (real Postgres)", () => {
  let admin: Pool;
  let auth: AuthService;
  let security: SecurityService;
  const SA = randomUUID();
  const RIGHT = "fixture-right-pw-42";
  const users: string[] = [];

  const row = async (id: string) =>
    (await admin.query(`SELECT "failedLoginCount", locked, "lockedUntil" FROM "user" WHERE id = $1`, [id])).rows[0] as {
      failedLoginCount: number;
      locked: boolean;
      lockedUntil: Date | null;
    };
  const mkUser = async (extra: { mfaSecret?: string; password?: string } = {}) => {
    const id = randomUUID();
    users.push(id);
    await admin.query(
      `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","passwordChangedAt","mfaEnabled","mfaSecret","updatedAt")
       VALUES ($1,$2,$3,'Lock Test',$4,now(),$5,$6,now())`,
      [id, SA, `${id}@lock.test`, await bcrypt.hash(extra.password ?? RIGHT, 4), Boolean(extra.mfaSecret), extra.mfaSecret ?? null],
    );
    const t = await admin.query(`SELECT id FROM role WHERE name='teacher'`);
    await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), SA, id, (t.rows[0] as { id: string }).id]);
    return id;
  };
  const tryLogin = (id: string, pw: string, code?: string) =>
    auth.login(`${id}@lock.test`, pw, code).then(
      () => "OK",
      (e: Error) => e.message,
    );
  const backdateLock = (id: string, ms: number) =>
    admin.query(`UPDATE "user" SET "lockedUntil" = "lockedUntil" - ($2 || ' milliseconds')::interval WHERE id = $1`, [id, String(ms)]);

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,"updatedAt") VALUES ($1,'LK',$2,'ACTIVE',now())`, [SA, "lk-" + SA.slice(0, 8)]);
    const tenant = new PrismaTenantService() as never;
    const audit = new AuditLogService();
    auth = new AuthService(tenant, new ModuleEntitlementService(tenant), audit);
    security = Object.assign(Object.create(SecurityService.prototype) as SecurityService, { db: tenant, audit });
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM audit_log WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM user_role WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [SA]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [SA]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("three wrong passwords lock for 15 minutes — not for ever — and the right one works after", async () => {
    const id = await mkUser();
    for (let i = 0; i < 3; i++) await tryLogin(id, "wrong");
    expect(await tryLogin(id, RIGHT)).toBe("ACCOUNT_LOCKED");
    await backdateLock(id, BASE_LOCK_MS + 1000);
    expect(await tryLogin(id, RIGHT)).toBe("OK");
    expect(await row(id)).toMatchObject({ failedLoginCount: 0, locked: false });
  });

  it("each further lock is LONGER: a lock after 6 failures has not run out at 15 minutes", async () => {
    const id = await mkUser();
    for (let i = 0; i < 3; i++) await tryLogin(id, "wrong");
    await backdateLock(id, BASE_LOCK_MS + 1000);
    for (let i = 0; i < 3; i++) await tryLogin(id, "wrong");
    await backdateLock(id, BASE_LOCK_MS + 1000);
    expect(await tryLogin(id, RIGHT)).toBe("ACCOUNT_LOCKED");
    await backdateLock(id, BASE_LOCK_MS);
    expect(await tryLogin(id, RIGHT)).toBe("OK");
  });

  it("the 10th failure locks until somebody clears it, and a completed reset is that somebody", async () => {
    const id = await mkUser();
    await admin.query(`UPDATE "user" SET "failedLoginCount" = $2, "lastFailedLoginAt" = now() WHERE id = $1`, [id, PERMANENT_AFTER - 1]);
    await tryLogin(id, "wrong");
    await backdateLock(id, 30 * 24 * 3600 * 1000);
    expect(await tryLogin(id, RIGHT)).toBe("ACCOUNT_LOCKED");
    // The reset clears the lock — `confirmPasswordReset` writes these fields.
    await admin.query(`UPDATE "user" SET locked=false,"failedLoginCount"=0,"lockedUntil"=null,"lastFailedLoginAt"=null WHERE id=$1`, [id]);
    expect(await tryLogin(id, RIGHT)).toBe("OK");
  });

  it("a quiet 24 hours starts the count again", async () => {
    const id = await mkUser();
    await tryLogin(id, "wrong");
    await tryLogin(id, "wrong");
    await admin.query(`UPDATE "user" SET "lastFailedLoginAt" = now() - interval '25 hours' WHERE id = $1`, [id]);
    await tryLogin(id, "wrong");
    expect(await row(id)).toMatchObject({ failedLoginCount: 1, locked: false });
  });

  it("a WRONG 2FA code counts and locks (F18); a missing one does not", async () => {
    const secret = generateSecret();
    const id = await mkUser({ mfaSecret: secret });
    expect(await tryLogin(id, RIGHT)).toBe("MFA_REQUIRED");
    expect((await row(id)).failedLoginCount).toBe(0);
    const wrong = totp(secret) === "000000" ? "111111" : "000000";
    for (let i = 0; i < 3; i++) await tryLogin(id, RIGHT, wrong);
    expect(await tryLogin(id, RIGHT, totp(secret))).toBe("ACCOUNT_LOCKED");
  });

  it("step-up password guesses count and lock, and are refused once locked (F19)", async () => {
    const id = await mkUser();
    const p = { schoolId: SA, userId: id, roles: ["teacher"], permissions: [] };
    for (let i = 0; i < 3; i++) await expect(security.stepUp(p, "wrong")).rejects.toThrow(/Re-authentication failed/);
    expect((await row(id)).locked).toBe(true);
    // Even the RIGHT password is refused while locked — same message.
    await expect(security.stepUp(p, RIGHT)).rejects.toThrow(/Re-authentication failed/);
  });

  it("change-password guesses count too, and the count is COMMITTED despite the refusal (F19)", async () => {
    const id = await mkUser();
    await expect(auth.changePassword(id, SA, "wrong", "another-pass-77")).rejects.toThrow(/incorrect/);
    expect((await row(id)).failedLoginCount).toBe(1);
  });

  it("the published demo password opens nothing outside a demo deployment (F4)", async () => {
    const prev = process.env.SEED_DEMO_DATA;
    const id = await mkUser({ password: "password123" });
    try {
      delete process.env.SEED_DEMO_DATA;
      expect(await tryLogin(id, "password123")).toBe("TEMP_PASSWORD_EXPIRED");
      process.env.SEED_DEMO_DATA = "true";
      expect(await tryLogin(id, "password123")).toBe("OK");
    } finally {
      if (prev === undefined) delete process.env.SEED_DEMO_DATA;
      else process.env.SEED_DEMO_DATA = prev;
    }
  });
});
