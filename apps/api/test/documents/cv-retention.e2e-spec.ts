/**
 * The CV retention sweep — its SQL against a real Postgres.
 *
 * One school, two vacancies, a candidate in every state that matters, and a
 * clock set just past (and just short of) six months. Pins:
 *   - a REJECTED candidate's CV goes six months after the rejection;
 *   - one left in the pipeline goes six months after the vacancy CLOSED;
 *   - the EARLIER moment counts;
 *   - Postgres month arithmetic agrees with `cvRetainUntil` at a month-end;
 *   - HIRED, converted, live and too-recent candidates are kept;
 *   - a CV whose object a Vault document holds is never removed;
 *   - bytes first: a store that refuses leaves the row untouched, counted failed;
 *   - each removal is audited to the SYSTEM actor in its school.
 */
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { prisma, PrismaClient } from "@sms/db";
import { cvRetainUntil } from "@sms/types";
import { CvRetentionService } from "../../src/documents/cv-retention.service";

const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = ADMIN_URL && process.env.TEST_DATABASE_URL ? describe : describe.skip;

d("CV retention (real DB)", () => {
  let admin: Pool;
  let privileged: PrismaClient;
  const S = randomUUID(), U = randomUUID();
  const OPEN = randomUUID(), CLOSED = randomUUID();
  const ids = {
    rejected: randomUUID(),       // rejected 2026-08-31 → due 2027-02-28
    pipelineClosed: randomUUID(), // interview, vacancy closed 2026-07-01 → due 2027-01-01
    earlier: randomUUID(),        // rejected 2026-12-01 on a vacancy closed 2026-07-01 → due 2027-01-01
    recent: randomUUID(),         // rejected 2026-12-01 on the open vacancy → due 2027-06-01
    hired: randomUUID(),
    converted: randomUUID(),
    live: randomUUID(),           // interview, vacancy open
    vaultHeld: randomUUID(),      // rejected long ago, but a Vault document holds the object
  };
  const key = (id: string) => `careers/${S}/${id}.pdf`;
  const deleted: string[] = [];
  let refuse: string | null = null;
  let createdSystem = false;
  const storage = {
    delete: async (k: string) => {
      if (k === refuse) throw new Error("store refused");
      deleted.push(k);
    },
  };

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    privileged = new PrismaClient({ datasources: { db: { url: ADMIN_URL! } } });
    await admin.query(`INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'CV school',$2,now())`, [S, `cv-${S}`]);
    await admin.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,'HR','x',now())`, [U, S, `hr-${U}@t.test`]);
    // The SYSTEM audit actor every sweep writes as. Production seeds it; a test
    // DB may not have it, and without it every audit row fails its FK — which
    // the sweep would count as `failed`, after the file had already gone.
    // Created only if absent, and removed afterwards only if WE created it.
    createdSystem =
      (
        await admin.query(
          `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash",status,"updatedAt")
           VALUES ('00000000-0000-0000-0000-000000000000',$1,'system@sms.platform','System','!','DISABLED',now())
           ON CONFLICT (id) DO NOTHING RETURNING id`,
          [S],
        )
      ).rowCount === 1;
    await admin.query(
      `INSERT INTO job_requisition (id,"schoolId",title,status,"closedAt","createdById","updatedAt") VALUES ($1,$2,'Open','OPEN',NULL,$3,now()),($4,$2,'Closed','CLOSED','2026-07-01T10:00:00Z',$3,now())`,
      [OPEN, S, U, CLOSED],
    );
    const app = (id: string, req: string, stage: string, decidedAt: string | null, converted: string | null = null) =>
      admin.query(
        `INSERT INTO applicant (id,"schoolId","requisitionId",name,email,stage,"decidedAt","convertedUserId","cvKey","cvName","createdById","updatedAt") VALUES ($1,$2,$3,'C','c@t.test',$4,$5,$6,$7,'cv.pdf',$8,now())`,
        [id, S, req, stage, decidedAt, converted, key(id), U],
      );
    await app(ids.rejected, OPEN, "REJECTED", "2026-08-31T10:00:00Z");
    await app(ids.pipelineClosed, CLOSED, "INTERVIEW", null);
    await app(ids.earlier, CLOSED, "REJECTED", "2026-12-01T10:00:00Z");
    await app(ids.recent, OPEN, "REJECTED", "2026-12-01T10:00:00Z");
    await app(ids.hired, CLOSED, "HIRED", "2026-01-01T10:00:00Z");
    await app(ids.converted, CLOSED, "OFFER", null, U);
    await app(ids.live, OPEN, "INTERVIEW", null);
    await app(ids.vaultHeld, OPEN, "REJECTED", "2025-01-01T10:00:00Z");
    await admin.query(
      `INSERT INTO document (id,"schoolId",type,title,"storageKey","contentType",status,"uploadedById","updatedAt") VALUES ($1,$2,'OTHER','CV',$3,'application/pdf','UPLOADED',$4,now())`,
      [randomUUID(), S, key(ids.vaultHeld), U],
    );
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM audit_log WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM document WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM applicant WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM job_requisition WHERE "schoolId" = $1`, [S]);
    await admin.query(`DELETE FROM "user" WHERE "schoolId" = $1 AND id <> '00000000-0000-0000-0000-000000000000'`, [S]);
    if (createdSystem) await admin.query(`DELETE FROM "user" WHERE id = '00000000-0000-0000-0000-000000000000'`);
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
    await privileged.$disconnect();
    await prisma.$disconnect();
  });

  const svc = () => new CvRetentionService({ client: privileged } as never, storage as never);
  const row = async (id: string) =>
    (await admin.query(`SELECT "cvKey", "cvRemovedAt" FROM applicant WHERE id = $1`, [id])).rows[0] as { cvKey: string | null; cvRemovedAt: Date | null };

  it("one day short of the month-end due date, the rejected candidate's CV is kept", async () => {
    // The screen's own date, from the shared helper, agrees with Postgres.
    expect(cvRetainUntil({ stage: "REJECTED", decidedAt: new Date("2026-08-31T10:00:00Z"), convertedUserId: null, requisitionClosedAt: null })).toEqual(
      new Date("2027-02-28T10:00:00Z"),
    );
    deleted.length = 0;
    await svc().sweep("MANUAL", new Date("2027-02-27T10:00:00Z"));
    expect((await row(ids.rejected)).cvKey).toBe(key(ids.rejected));
    // Already due by then: the pipeline candidate and the earlier-moment one.
    expect(deleted.sort()).toEqual([key(ids.pipelineClosed), key(ids.earlier)].sort());
  });

  it("on the due date it goes; hired, converted, live, recent and Vault-held CVs never do", async () => {
    deleted.length = 0;
    const r = await svc().sweep("MANUAL", new Date("2027-02-28T10:00:00Z"));
    expect(deleted).toEqual([key(ids.rejected)]);
    expect(r).toMatchObject({ removed: 1, failed: 0, backlog: 0 });
    const gone = await row(ids.rejected);
    expect(gone.cvKey).toBeNull();
    expect(gone.cvRemovedAt).not.toBeNull();
    for (const kept of [ids.recent, ids.hired, ids.converted, ids.live, ids.vaultHeld]) {
      expect((await row(kept)).cvKey).toBe(key(kept));
    }
    const audits = (await admin.query(`SELECT "actorId", "entityId" FROM audit_log WHERE "schoolId" = $1 AND action = 'hr.recruit.cv.retention_removed'`, [S])).rows;
    expect(audits.map((a) => a.entityId).sort()).toEqual([ids.rejected, ids.pipelineClosed, ids.earlier].sort());
    expect(new Set(audits.map((a) => a.actorId))).toEqual(new Set(["00000000-0000-0000-0000-000000000000"]));
  });

  it("a store that refuses leaves the row as it was, counted failed, and is retried later", async () => {
    refuse = key(ids.recent);
    const r = await svc().sweep("MANUAL", new Date("2027-06-02T10:00:00Z"));
    expect(r).toMatchObject({ removed: 0, failed: 1 });
    expect((await row(ids.recent)).cvKey).toBe(key(ids.recent));
    refuse = null;
    const again = await svc().sweep("MANUAL", new Date("2027-06-02T10:00:00Z"));
    expect(again).toMatchObject({ removed: 1, failed: 0 });
  });
});
