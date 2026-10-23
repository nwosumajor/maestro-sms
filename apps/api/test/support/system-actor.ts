/**
 * Make sure the SYSTEM actor (the zero uuid) exists, on a school no suite deletes.
 *
 * Audit rows written by sweeps and hooks name the SYSTEM actor, and
 * `audit_log.actorId` carries a FK to `user`, so a DB-gated suite needs that
 * row. The seed creates it on a real database; CI does NOT seed, so the first
 * suite to need it creates it. Several suites did that by hand, each attaching it
 * to its OWN throwaway school — and whichever ran first could then not delete
 * that school in its teardown (`user_schoolId_fkey`), because the actor it had
 * created was left behind on purpose for every other suite. Measured: CI on
 * finance stage 7 failed `a-mismatch-becomes-a-case` this way while every
 * seeded developer database passed, since there the row already exists and the
 * insert is a no-op. Pass or fail decided by test ORDER.
 *
 * So the actor lives on ONE fixed fixture school that no suite owns, and ONE
 * helper creates both — the same lesson as `ensureRoles`.
 */
import type { Pool } from "pg";
import { SYSTEM_ACTOR_ID } from "../../src/billing/billing.constants";

/** The one definition, re-exported so a suite never retypes the zero uuid. */
export { SYSTEM_ACTOR_ID };
/** A school that exists only to hold the SYSTEM actor in a test database. Never delete it. */
export const SYSTEM_ACTOR_HOME = "00000000-0000-4000-8000-00000000a0a0";

export async function ensureSystemActor(admin: Pool): Promise<void> {
  await admin.query(
    `INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'Test fixture: system actor','test-system-actor-home',now()) ON CONFLICT DO NOTHING`,
    [SYSTEM_ACTOR_HOME],
  );
  await admin.query(
    `INSERT INTO "user" (id,"schoolId",email,name,"passwordHash",status,"updatedAt")
     VALUES ($1,$2,'system@sms.platform','System','!','DISABLED',now())
     ON CONFLICT DO NOTHING`,
    [SYSTEM_ACTOR_ID, SYSTEM_ACTOR_HOME],
  );
}
