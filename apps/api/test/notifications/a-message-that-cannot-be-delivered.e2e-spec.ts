/**
 * A MESSAGE THAT CANNOT BE DELIVERED is not a delivery failure — against real
 * Postgres. Most pupils, and some parents, have no mailbox. Every message to
 * them used to create a delivery row and a queued job that the worker closed
 * as FAILED "no target for EMAIL": wasted work per message, rows piling up for
 * people who never sign in, and a delivery-problems report drowned in
 * "failures" that buried a real bounce.
 */
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma, PrismaClient } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { NotificationService } from "../../src/notifications/notification.service";
import { IntegrityRetentionService } from "../../src/integrity/retention/integrity-retention.service";
import { ensureRoles } from "../support/ensure-roles";
import { ensureSystemActor } from "../support/system-actor";

jest.setTimeout(120_000);
const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a message that cannot be delivered (real Postgres)", () => {
  let admin: Pool;
  let privileged: PrismaClient;
  let svc: NotificationService;
  const S = randomUUID();
  const SLUG = "nd-" + S.slice(0, 8);
  const [STAFF, NO_MAIL_PARENT, MAIL_PARENT, LEAVER, NEVER, ACTIVE_READER] = Array.from({ length: 6 }, () => randomUUID());
  const staff = { schoolId: S, userId: STAFF, roles: ["school_admin"], permissions: ["notification.send"] };

  const user = (id: string, name: string, o: { generated?: boolean; contact?: string | null; status?: string; lastLogin?: boolean } = {}) =>
    admin.query(
      `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","loginEmailGenerated","contactEmail",status,"lastLoginAt","updatedAt")
       VALUES ($1,$2,$3,$4,'x',$5,$6,$7,$8,now())`,
      [id, S, o.generated ? `${id.slice(0, 8)}@${SLUG}.com` : `${id}@nd.test`, name, o.generated ?? false, o.contact ?? null, o.status ?? "ACTIVE", o.lastLogin ? new Date() : null],
    );
  const deliveries = async (recipientId: string) =>
    (await admin.query(`SELECT d.channel FROM notification_delivery d JOIN notification n ON n.id = d."notificationId" WHERE n."recipientId" = $1`, [recipientId])).rows.map((r) => (r as { channel: string }).channel);
  const inbox = async (recipientId: string) => Number((await admin.query(`SELECT count(*) AS c FROM notification WHERE "recipientId" = $1`, [recipientId])).rows[0].c);

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await ensureSystemActor(admin);
    await admin.query(`INSERT INTO school (id,name,slug,status,"updatedAt") VALUES ($1,'NoDeliver',$2,'ACTIVE',now())`, [S, SLUG]);
    await user(STAFF, "Staff", { lastLogin: true });
    await user(NO_MAIL_PARENT, "Mrs NoMail", { generated: true });
    await user(MAIL_PARENT, "Mrs Mail", { generated: true, contact: "mrs.mail@example.com" });
    await user(LEAVER, "Old Pupil", { status: "EXITED", generated: true, lastLogin: true });
    await user(NEVER, "Never In", { generated: true });
    await user(ACTIVE_READER, "Reads Later", { generated: true, lastLogin: true });
    const roles = await ensureRoles(admin, ["parent", "school_admin"]);
    for (const [u, r] of [[STAFF, "school_admin"], [NO_MAIL_PARENT, "parent"], [MAIL_PARENT, "parent"]] as const) {
      await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, u, roles.get(r)]);
    }
    const tenant = new PrismaTenantService() as never;
    svc = new NotificationService(tenant, new AuditLogService(), { add: jest.fn().mockResolvedValue(undefined) } as never);
    privileged = new PrismaClient({ datasourceUrl: ADMIN_URL });
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM notification_delivery WHERE "schoolId" = $1`, [S]);
    for (const t of ["notification", "audit_log", "user_role"]) await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await privileged.$disconnect();
    await prisma.$disconnect();
  });

  it("writes the inbox message but NO email delivery for someone with no mailbox — and one for someone with an address", async () => {
    const msg = { type: "ANNOUNCEMENT" as const, title: "Term dates", body: "School resumes on Monday.", channels: ["EMAIL" as const] };
    await svc.enqueueMany({ schoolId: S, userId: STAFF }, [NO_MAIL_PARENT, MAIL_PARENT], msg);
    expect(await inbox(NO_MAIL_PARENT)).toBe(1);
    expect(await deliveries(NO_MAIL_PARENT)).toEqual([]);
    expect(await deliveries(MAIL_PARENT)).toEqual(["EMAIL"]);
    // The skip is recorded, not silent.
    const audit = await admin.query(`SELECT metadata FROM audit_log WHERE "schoolId"=$1 AND action='notification.create' AND metadata->>'recipientId'=$2`, [S, NO_MAIL_PARENT]);
    expect(audit.rows[0].metadata).toMatchObject({ channels: [], noTarget: ["EMAIL"] });
  });

  it("the problems report lists only REAL failures, and counts people with no email once each", async () => {
    const n = await admin.query(`SELECT id FROM notification WHERE "recipientId" = $1 LIMIT 1`, [MAIL_PARENT]);
    const nid = (n.rows[0] as { id: string }).id;
    for (const err of ["no target for EMAIL", "provider 550: mailbox does not exist"]) {
      await admin.query(
        `INSERT INTO notification_delivery (id,"schoolId","notificationId",channel,status,error,"updatedAt") VALUES ($1,$2,$3,'EMAIL','FAILED',$4,now())`,
        [randomUUID(), S, nid, err],
      );
    }
    const r = await svc.deliveryProblems(staff as never);
    expect(r.total).toBe(1);
    expect(r.failures.map((f) => f.error)).toEqual(["provider 550: mailbox does not exist"]);
    expect(r.noEmailOnFile).toEqual({ staff: 0, parents: 1 });
  });

  it("old UNREAD messages are cleared for people who have left or never signed in — and kept for everyone else", async () => {
    const old = new Date(Date.now() - 600 * 86_400_000);
    const recent = new Date(Date.now() - 100 * 86_400_000);
    const note = (recipientId: string, at: Date) =>
      admin.query(`INSERT INTO notification (id,"schoolId","recipientId",type,title,body,"createdAt","updatedAt") VALUES ($1,$2,$3,'ANNOUNCEMENT','t','b',$4,$4)`, [randomUUID(), S, recipientId, at]);
    await note(LEAVER, old);
    await note(NEVER, old);
    await note(NEVER, recent);
    await note(ACTIVE_READER, old);
    const retention = new IntegrityRetentionService({ client: privileged } as never);
    const removed = await retention.purgeUnreadOfAbsent(privileged as never, new Date(Date.now() - 550 * 86_400_000));
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(await inbox(LEAVER)).toBe(0);
    expect(await inbox(NEVER)).toBe(1); // the recent one stays
    expect(await inbox(ACTIVE_READER)).toBe(1); // an active member's unread is kept at any age
  });
});
