/**
 * A family fills in its own profile, and sends it through the review chain.
 *
 * The chain (submit → class supervisor → school office) was built and its first
 * door was shut: editing and submitting asked for `student.profile.write`, which
 * no pupil or parent holds, while the nightly reminder told them to "open it and
 * press Submit". `student.profile.self` opens that door and nothing else — the
 * caller's own record or their own child's, the family's fields only, never a
 * leaver's — driven here against real Postgres with the tenant's RLS.
 */
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma } from "@sms/db";
import { PrismaTenantService } from "../../src/foundation/prisma-tenant.service";
import { AuditLogService } from "../../src/foundation/audit-log.service";
import { SisService } from "../../src/sis/sis.service";

jest.setTimeout(120_000);

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = APP_URL && ADMIN_URL ? describe : describe.skip;

d("a family fills in its own profile (real Postgres)", () => {
  let admin: Pool;
  let sis: SisService;
  const S = randomUUID();
  const [ADA, BOLA, MUM, STRANGER, SUP, HEAD, CLS] = Array.from({ length: 7 }, () => randomUUID());
  const self = ["student.profile.read", "student.profile.self"];
  const ada = { schoolId: S, userId: ADA, roles: ["student"], permissions: self };
  const mum = { schoolId: S, userId: MUM, roles: ["parent"], permissions: self };
  const stranger = { schoolId: S, userId: STRANGER, roles: ["parent"], permissions: self };
  const sup = { schoolId: S, userId: SUP, roles: ["teacher"], permissions: ["student.profile.read"] };
  const head = { schoolId: S, userId: HEAD, roles: ["principal"], permissions: ["student.profile.read", "student.profile.write", "rbac.manage"] };
  const notifications = { enqueue: jest.fn(async () => ({})), enqueueMany: jest.fn(async () => ({ created: 0, failed: 0 })) };
  const FULL = { dateOfBirth: "2013-05-04", gender: "F", phone: "0803 000 1111", addressLine1: "4 Broad St", city: "Ikeja", state: "Lagos" };
  const row = async () => (await admin.query(`SELECT * FROM student_profile WHERE "studentId" = $1`, [ADA])).rows[0] as Record<string, unknown> | undefined;
  const audits = async () => (await admin.query(`SELECT metadata FROM audit_log WHERE "schoolId" = $1 AND action = 'sis.profile.self.update' ORDER BY "createdAt"`, [S])).rows as Array<{ metadata: Record<string, unknown> }>;

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,status,"updatedAt") VALUES ($1,'Self profile',$2,'ACTIVE',now())`, [S, "sp-" + S.slice(0, 8)]);
    for (const [u, n] of [[ADA, "Ada Obi"], [BOLA, "Bola Ade"], [MUM, "Mrs Obi"], [STRANGER, "Mr Ade"], [SUP, "Sup Sola"], [HEAD, "Head Hauwa"]]) {
      await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [u, S, `${u}@sp.test`, n]);
    }
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, MUM, ADA]);
    await admin.query(`INSERT INTO parent_child (id,"schoolId","parentId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, STRANGER, BOLA]);
    await admin.query(`INSERT INTO class (id,"schoolId",name,"supervisorId","updatedAt") VALUES ($1,$2,'JSS 2B',$3,now())`, [CLS, S, SUP]);
    await admin.query(`INSERT INTO enrollment (id,"schoolId","classId","studentId") VALUES ($1,$2,$3,$4)`, [randomUUID(), S, CLS, ADA]);
    sis = new SisService(new PrismaTenantService() as never, new AuditLogService(), notifications as never);
  });

  afterAll(async () => {
    for (const t of ["notification", "audit_log", "student_profile", "enrollment", "class", "parent_child", "user_role"]) {
      await admin.query(`DELETE FROM ${t} WHERE "schoolId" = $1`, [S]);
    }
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await prisma.$disconnect();
  });

  it("a pupil's first save creates the record with the school's admission number, and fills in only the family's fields", async () => {
    const mine = await sis.updateOwnProfile(ada as never, ADA, { ...FULL, city: "  Ikeja  " });
    expect(mine).toMatchObject({ studentId: ADA, studentName: "Ada Obi", className: "JSS 2B", fields: { ...FULL, city: "Ikeja" } });
    expect(mine.admissionNumber).toMatch(/\d/);
    expect(mine.completion).toMatchObject({ status: "INCOMPLETE", complete: true, missing: [] });
    // The school's half was not the family's to set: an admission number from
    // the office survives every family save.
    await admin.query(`UPDATE student_profile SET "admissionNumber" = 'ADM-0042', notes = 'Office note' WHERE "studentId" = $1`, [ADA]);
    await sis.updateOwnProfile(ada as never, ADA, { phone: "0803 000 2222" });
    expect(await row()).toMatchObject({ admissionNumber: "ADM-0042", notes: "Office note", phone: "0803 000 2222", city: "Ikeja" });
  });

  it("the trail names WHICH fields changed, never what they say", async () => {
    const last = (await audits()).at(-1)!.metadata;
    expect(last).toMatchObject({ fields: ["phone"], created: false, reopened: false });
    expect(Object.values(last).flat()).not.toContain("0803 000 2222");
  });

  it("a parent fills in their own child's — and nobody reaches anyone else's (404)", async () => {
    await expect(sis.updateOwnProfile(mum as never, ADA, { addressLine2: "Flat 3" })).resolves.toMatchObject({ fields: { addressLine2: "Flat 3" } });
    await expect(sis.updateOwnProfile(ada as never, BOLA, { city: "x" })).rejects.toMatchObject({ status: 404 });
    await expect(sis.updateOwnProfile(stranger as never, ADA, { city: "x" })).rejects.toMatchObject({ status: 404 });
    // A teacher who can READ the pupil is not their family.
    await expect(sis.updateOwnProfile(sup as never, ADA, { city: "x" })).rejects.toMatchObject({ status: 404 });
    await expect(sis.submitProfile(stranger as never, ADA)).rejects.toMatchObject({ status: 404 });
  });

  it("lists exactly the caller's own pupils: a pupil themself, a parent their children", async () => {
    expect((await sis.myProfiles(ada as never)).map((x) => x.studentId)).toEqual([ADA]);
    expect((await sis.myProfiles(mum as never)).map((x) => x.studentName)).toEqual(["Ada Obi"]);
    expect((await sis.myProfiles(sup as never))).toEqual([]);
  });

  it("is submitted by the family, cannot change while a reviewer has it, and the refusal says which reviewer", async () => {
    await expect(sis.submitProfile(ada as never, ADA)).resolves.toMatchObject({ status: "SUBMITTED", supervisorReviewedAt: null });
    await expect(sis.submitProfile(ada as never, ADA)).rejects.toMatchObject({ status: 409 });
    await expect(sis.updateOwnProfile(ada as never, ADA, { city: "Yaba" })).rejects.toThrow(/with the class supervisor/);
    await sis.supervisorReview(sup as never, ADA, "PASS");
    expect((await sis.completion(ada as never, ADA)).supervisorReviewedAt).not.toBeNull();
    await expect(sis.updateOwnProfile(mum as never, ADA, { city: "Yaba" })).rejects.toThrow(/with the school office/);
    await sis.approveProfile(head as never, ADA);
    expect(await row()).toMatchObject({ profileStatus: "APPROVED", city: "Ikeja" });
  });

  it("a save that changes nothing changes nothing; a real correction to an approved profile sends it back to the start", async () => {
    const before = (await audits()).length;
    await sis.updateOwnProfile(ada as never, ADA, { city: "Ikeja" });
    expect((await audits()).length).toBe(before);
    expect((await row())!.profileStatus).toBe("APPROVED");
    await sis.updateOwnProfile(ada as never, ADA, { city: "Yaba" });
    expect(await row()).toMatchObject({ profileStatus: "INCOMPLETE", approvedAt: null, supervisorReviewedAt: null, city: "Yaba" });
    expect((await audits()).at(-1)!.metadata).toMatchObject({ fields: ["city"], reopened: true });
  });

  it("a leaver's record is the school's: the family can no longer change it", async () => {
    await admin.query(`UPDATE "user" SET status = 'EXITED' WHERE id = $1`, [ADA]);
    await expect(sis.updateOwnProfile(mum as never, ADA, { city: "Ajah" })).rejects.toMatchObject({ status: 404 });
    // Refused BEFORE the write — a 404 after it would leave the change made.
    expect((await row())!.city).toBe("Yaba");
    expect(await sis.myProfiles(mum as never)).toEqual([]);
    await admin.query(`UPDATE "user" SET status = 'ACTIVE' WHERE id = $1`, [ADA]);
  });
});
