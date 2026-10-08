/**
 * Storage used per school — the real SQL against a real database.
 *
 * Seeds two schools with files across several categories and checks:
 *   - a school's own reader sees ONLY its school (RLS + the WHERE), with bytes
 *     summed per category and unsized files COUNTED, not treated as zero;
 *   - a Vault-backed approval attachment (a leave sick note) is counted once;
 *   - a removed (past-retention) attachment is not counted;
 *   - the platform view ranks schools largest first and totals the fleet.
 */
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma, PrismaClient } from "@sms/db";
import { StorageUsageService } from "../../src/documents/storage-usage.service";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import type { Principal } from "../../src/integrity/integrity.foundation";

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("storage used per school (real DB)", () => {
  let admin: Pool;
  let privileged: PrismaClient;
  let svc: StorageUsageService;
  const A = randomUUID(), B = randomUUID();
  const userA = randomUUID(), userB = randomUUID();
  const reqA = randomUUID();
  const pupil1 = randomUUID(), pupil2 = randomUUID(), leaver = randomUUID();
  const MB = 1024 * 1024;

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    privileged = new PrismaClient({ datasources: { db: { url: ADMIN_URL! } } });
    await admin.query(`INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'Storage A',$2,now()),($3,'Storage B',$4,now())`, [A, `sa-${A}`, B, `sb-${B}`]);
    await admin.query(
      `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'UA','x',now()),($4,$5,$6,'UB','x',now())`,
      [userA, A, `ua-${userA}@t.test`, userB, B, `ub-${userB}@t.test`],
    );
    const doc = (school: string, user: string, key: string, size: number | null) =>
      admin.query(
        `INSERT INTO document (id,"schoolId",type,title,"storageKey","contentType","sizeBytes",status,"uploadedById","updatedAt") VALUES ($1,$2,'OTHER','t',$3,'application/pdf',$4,'UPLOADED',$5,now())`,
        [randomUUID(), school, key, size, user],
      );
    await doc(A, userA, `schools/${A}/documents/1`, 3 * MB);
    await doc(A, userA, `schools/${A}/documents/sicknote`, 1 * MB);
    await doc(A, userA, `schools/${A}/documents/old`, null); // size never recorded
    await doc(B, userB, `schools/${B}/documents/1`, 20 * MB);
    await admin.query(`INSERT INTO workflow_request (id,"schoolId",type,title,payload,"initiatorId","updatedAt") VALUES ($1,$2,'LEAVE','T','{}'::jsonb,$3,now())`, [reqA, A, userA]);
    const att = (key: string, size: number, removed: boolean) =>
      admin.query(
        `INSERT INTO workflow_attachment (id,"schoolId","requestId","uploadedById","fileKey","fileName","contentType","sizeBytes",sha256,"bytesRemovedAt") VALUES ($1,$2,$3,$4,$5,'f','application/pdf',$6,'h',$7)`,
        [randomUUID(), A, reqA, userA, key, size, removed ? new Date() : null],
      );
    await att(`workflow/${A}/${reqA}/receipt.pdf`, 2 * MB, false);
    await att(`workflow/${A}/${reqA}/gone.pdf`, 9 * MB, true); // past retention — not stored
    await att(`schools/${A}/documents/sicknote`, 1 * MB, false); // the Vault's object — counted once, under Vault
    // An uploaded lesson video and its CLONE share one object — counted once.
    const cls = randomUUID();
    await admin.query(`INSERT INTO class (id,"schoolId",name,"updatedAt") VALUES ($1,$2,'C',now())`, [cls, A]);
    for (const id of [randomUUID(), randomUUID()]) {
      await admin.query(
        `INSERT INTO lms_content (id,"schoolId","classId",type,title,body,status,"authorId","fileKey","fileUploaded","fileSizeBytes","updatedAt") VALUES ($1,$2,$3,'VIDEO','V','{"kind":"VIDEO","provider":"UPLOAD"}'::jsonb,'DRAFT',$4,$5,true,$6,now())`,
        [id, A, cls, userA, `lms/${A}/v/lesson.mp4`, 5 * MB],
      );
    }
    // PUPILS ON ROLL, through the real on-roll SQL: two active pupils and one
    // who has LEFT (status EXITED) in school A — the leaver must not count.
    const studentRole = (await admin.query(`SELECT id FROM role WHERE name = 'student'`)).rows[0]?.id as string;
    for (const [uid, status] of [[pupil1, "ACTIVE"], [pupil2, "ACTIVE"], [leaver, "EXITED"]] as const) {
      await admin.query(
        `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash",status,"updatedAt") VALUES ($1,$2,$3,'P','x',$4,now())`,
        [uid, A, `p-${uid}@t.test`, status],
      );
      await admin.query(`INSERT INTO user_role (id,"schoolId","userId","roleId") VALUES ($1,$2,$3,$4)`, [randomUUID(), A, uid, studentRole]);
    }
    svc = new StorageUsageService(new PrismaTenantService() as never, { client: privileged } as never);
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM user_role WHERE "schoolId" = ANY($1)`, [[A, B]]);
    await admin.query(`DELETE FROM lms_content WHERE "schoolId" = ANY($1)`, [[A, B]]);
    await admin.query(`DELETE FROM class WHERE "schoolId" = ANY($1)`, [[A, B]]);
    await admin.query(`DELETE FROM workflow_attachment WHERE "schoolId" = ANY($1)`, [[A, B]]);
    await admin.query(`DELETE FROM workflow_request WHERE "schoolId" = ANY($1)`, [[A, B]]);
    await admin.query(`DELETE FROM document WHERE "schoolId" = ANY($1)`, [[A, B]]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = ANY($1)`, [[A, B]]);
    await admin.query(`DELETE FROM school WHERE id = ANY($1)`, [[A, B]]);
    await admin.end();
    await privileged.$disconnect();
    await prisma.$disconnect();
  });

  const principal = (schoolId: string, userId: string): Principal => ({ schoolId, userId, roles: ["principal"], permissions: ["billing.read"] });

  it("a school sees only its own files, summed per category, unsized ones counted", async () => {
    const mine = await svc.forMySchool(principal(A, userA));
    const vault = mine.categories.find((c) => c.key === "vault")!;
    const approvals = mine.categories.find((c) => c.key === "approvals")!;
    expect(vault).toMatchObject({ files: 3, bytes: 4 * MB, unsizedFiles: 1 });
    // Only the live workflow/ file: not the removed one, not the Vault's object again.
    expect(approvals).toMatchObject({ files: 1, bytes: 2 * MB });
    expect(mine.categories.find((c) => c.key === "materials")).toMatchObject({ files: 1, bytes: 5 * MB, unsizedFiles: 0 });
    expect(mine.totalBytes).toBe(11 * MB);
    expect(mine.unsizedFiles).toBe(1);
    expect(mine.schoolName).toBe("Storage A");
  });

  it("the platform view ranks the larger school first and totals the fleet", async () => {
    const page = await svc.forPlatform(1);
    const ours = page.items.filter((s) => s.schoolId === A || s.schoolId === B);
    expect(ours.map((s) => s.schoolName)).toEqual(["Storage B", "Storage A"]);
    expect(page.platform.totalBytes).toBeGreaterThanOrEqual(26 * MB);
  });

  it("the operator's school view counts pupils ON ROLL (a leaver is not one) and divides by them", async () => {
    const page = await svc.forSchoolAsOperator(A);
    expect(page.school.students).toBe(2);
    expect(page.school.bytesPerStudent).toBe(page.school.totalBytes / 2);
    // No subscription row: nothing to compare the cost with, and it says so.
    expect(page.school.costVsPrice).toEqual({ comparable: false, reason: expect.stringMatching(/No paid subscription/) });
  });
});
