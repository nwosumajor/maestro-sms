// =============================================================================
// The key check against a REAL database (DB-gated)
// =============================================================================
// The unit suite proves the rule with injected reads. This proves the SQL: the
// worker's sample query runs, its stamp cannot overwrite, the app role can read
// the fingerprint and cannot write it — the grant is what stops a process with
// a wrong key from making itself look right.
// =============================================================================

import { PrismaClient } from "@sms/db";
import { encryptField, keyFingerprint } from "../../src/foundation/field-crypto";
import { assertApiKeyMatchesDatabase, assertWorkerKeyMatchesDatabase } from "../../src/foundation/key-check.boot";

const ADMIN = process.env.TEST_ADMIN_URL;
const APP = process.env.TEST_DATABASE_URL;
const d = ADMIN && APP ? describe : describe.skip;

const KEY_A = Buffer.alloc(32, 41).toString("base64");
const KEY_B = Buffer.alloc(32, 42).toString("base64");
const log = { log: jest.fn(), warn: jest.fn() };

d("the key check, on a real database", () => {
  const admin = new PrismaClient({ datasourceUrl: ADMIN });
  const app = new PrismaClient({ datasourceUrl: APP });
  const savedKey = process.env.DATA_ENCRYPTION_KEY;
  let saved: Array<{ id: string; fingerprint: string }> = [];
  const SCHOOL = "9e1f0000-0000-4000-8000-00000000c0de";
  const USER = "9e1f0000-0000-4000-8000-00000000c0df";

  beforeAll(async () => {
    // Another suite, or a real stamp, may have left a row: keep it and put it back.
    saved = await admin.$queryRaw`SELECT id, fingerprint FROM "encryption_key_check"`;
    await admin.$executeRaw`DELETE FROM "encryption_key_check"`;
  });
  afterAll(async () => {
    await admin.$executeRaw`DELETE FROM "employee" WHERE "schoolId" = ${SCHOOL}::uuid`;
    await admin.$executeRaw`DELETE FROM "user" WHERE id = ${USER}::uuid`;
    await admin.$executeRaw`DELETE FROM "school" WHERE id = ${SCHOOL}::uuid`;
    await admin.$executeRaw`DELETE FROM "encryption_key_check"`;
    for (const r of saved) await admin.$executeRaw`INSERT INTO "encryption_key_check" (id, fingerprint) VALUES (${r.id}, ${r.fingerprint})`;
    if (savedKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = savedKey;
    await admin.$disconnect();
    await app.$disconnect();
  });

  it("the worker REFUSES to stamp a key that cannot read a value already stored", async () => {
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    const salaryEnc = encryptField("250000", SCHOOL) as string;
    await admin.$executeRaw`INSERT INTO "school" (id, name, slug, "updatedAt") VALUES (${SCHOOL}::uuid, 'Key Check School', 'key-check-e2e', now())`;
    await admin.$executeRaw`INSERT INTO "user" (id, "schoolId", email, name, "passwordHash", "updatedAt") VALUES (${USER}::uuid, ${SCHOOL}::uuid, 'key-check-e2e@example.test', 'K', '!', now())`;
    await admin.$executeRaw`INSERT INTO "employee" (id, "schoolId", "userId", "jobTitle", "startDate", "salaryEnc", "updatedAt") VALUES (gen_random_uuid(), ${SCHOOL}::uuid, ${USER}::uuid, 'Teacher', CURRENT_DATE, ${salaryEnc}, now())`;

    process.env.DATA_ENCRYPTION_KEY = KEY_B;
    await expect(assertWorkerKeyMatchesDatabase(admin, log)).rejects.toThrow(/not the key this database was encrypted with/);
    const rows = await admin.$queryRaw<unknown[]>`SELECT 1 FROM "encryption_key_check"`;
    expect(rows).toHaveLength(0);
  });

  it("the worker stamps the key that DOES read it, and the stamp is that key's fingerprint", async () => {
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    await assertWorkerKeyMatchesDatabase(admin, log);
    const rows = await admin.$queryRaw<Array<{ fingerprint: string }>>`SELECT fingerprint FROM "encryption_key_check"`;
    expect(rows).toEqual([{ fingerprint: keyFingerprint() }]);
  });

  it("from then on both processes start with that key and REFUSE any other — and a refused start changes nothing", async () => {
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    const right = keyFingerprint();
    await expect(assertWorkerKeyMatchesDatabase(admin, log)).resolves.toBeUndefined();
    await expect(assertApiKeyMatchesDatabase(app, log)).resolves.toBeUndefined();

    process.env.DATA_ENCRYPTION_KEY = KEY_B;
    await expect(assertWorkerKeyMatchesDatabase(admin, log)).rejects.toThrow(/not the key/);
    await expect(assertApiKeyMatchesDatabase(app, log)).rejects.toThrow(/not the key/);
    const rows = await admin.$queryRaw<Array<{ fingerprint: string }>>`SELECT fingerprint FROM "encryption_key_check"`;
    expect(rows).toEqual([{ fingerprint: right }]);
  });

  it("the APP ROLE cannot write the fingerprint — a wrong key cannot make itself look right", async () => {
    await expect(app.$executeRaw`UPDATE "encryption_key_check" SET fingerprint = 'forged'`).rejects.toThrow(/permission denied/);
    await expect(app.$executeRaw`DELETE FROM "encryption_key_check"`).rejects.toThrow(/permission denied/);
    await expect(app.$executeRaw`INSERT INTO "encryption_key_check" (id, fingerprint) VALUES ('other', 'forged')`).rejects.toThrow(/permission denied/);
  });
});
