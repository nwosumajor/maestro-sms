// The two processes' halves of the key check (see key-check.ts for the rule).
// Kept out of main.ts / worker.ts so each is one line there and the database
// access is in one place.

import { Prisma, type PrismaClient } from "@sms/db";
import { KEY_CHECK_ID, assertKeyMatchesDatabase, type KeyCheckOutcome } from "./key-check";

type Log = { log: (m: string) => void; warn: (m: string) => void };

const read = (client: PrismaClient) => async () =>
  (await client.encryptionKeyCheck.findUnique({ where: { id: KEY_CHECK_ID }, select: { fingerprint: true } }))?.fingerprint ?? null;

/**
 * THE API. Compares; never stamps (the app role has no write grant, by design).
 *
 * A wrong key REFUSES TO START. A failure to ASK — the database not up yet, the
 * table not migrated on a rollback — does not: "could not check" is not "wrong",
 * the worker (which rolls first and fails closed) has already checked, and
 * turning a slow database into a crash loop would be a new outage, not a guard.
 */
export async function assertApiKeyMatchesDatabase(client: PrismaClient, logger: Log): Promise<void> {
  let outcome: KeyCheckOutcome;
  try {
    outcome = await assertKeyMatchesDatabase({ read: read(client) });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("DATA_ENCRYPTION_KEY is not the key")) throw err;
    logger.warn(`[key-check] could not compare the encryption key with the database (${err instanceof Error ? err.message.split("\n")[0] : "unknown error"}); continuing — the worker makes this check and fails closed.`);
    return;
  }
  if (outcome === "MATCH") logger.log("[key-check] encryption key matches this database.");
  if (outcome === "NOT_STAMPED") logger.warn("[key-check] this database has no key fingerprint yet; the worker stamps it on its first start.");
}

/**
 * THE WORKER. Holds the privileged client, so it is the one that stamps — after
 * proving the key reads what is already stored. Fails closed on every error:
 * this is the check the API's leniency relies on.
 */
export async function assertWorkerKeyMatchesDatabase(client: PrismaClient, logger: Log): Promise<void> {
  const outcome = await assertKeyMatchesDatabase({
    read: read(client),
    // A few values from the three tables that matter most. LIMIT with no ORDER
    // BY stops at the first matches; this runs once in the database's life.
    sample: () =>
      client.$queryRaw<Array<{ value: string; schoolId: string }>>(Prisma.sql`
        (SELECT "salaryEnc" AS value, "schoolId"::text AS "schoolId" FROM employee WHERE "salaryEnc" LIKE 'enc:v1:%' LIMIT 3)
        UNION ALL
        (SELECT "netEnc", "schoolId"::text FROM payslip WHERE "netEnc" LIKE 'enc:v1:%' LIMIT 3)
        UNION ALL
        (SELECT allergies, "schoolId"::text FROM medical_record WHERE allergies LIKE 'enc:v1:%' LIMIT 3)`),
    stamp: async (fingerprint) => {
      // First writer wins; a second process stamping at the same moment reads
      // back what the first stored, and is refused if it differs.
      await client.$executeRaw(Prisma.sql`
        INSERT INTO "encryption_key_check" (id, fingerprint) VALUES (${KEY_CHECK_ID}, ${fingerprint})
        ON CONFLICT (id) DO NOTHING`);
      return (await read(client)()) ?? fingerprint;
    },
  });
  if (outcome === "STAMPED") logger.log("[key-check] encryption key verified against stored data and recorded as this database's key.");
  if (outcome === "MATCH") logger.log("[key-check] encryption key matches this database.");
}
