/**
 * The ids of the named roles, creating any that do not exist.
 *
 * CI builds its database with `migrate deploy` + the RLS files and does NOT
 * seed, and no migration creates a role — so the `role` table starts EMPTY
 * there, and a fixture that grants a role with
 * `INSERT … SELECT id FROM role WHERE name = 'teacher'` inserts NOTHING. It then
 * passes or fails by test ORDER: a few suites create the roles they need and
 * leave them behind, so whether `teacher` exists depends on who ran first.
 * Measured: on a database built exactly as CI builds it, the headcount suite
 * and the group-console suite both failed; on a seeded developer database both
 * passed. A fixture must not depend on another suite's leftovers.
 *
 * ONE helper, because the safe version of this was already hand-written in
 * several suites and the unsafe one in several more.
 */
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";

export async function ensureRoles(admin: Pool, names: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const name of names) {
    await admin.query(`INSERT INTO role (id, name) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`, [randomUUID(), name]);
    const { rows } = await admin.query(`SELECT id FROM role WHERE name = $1`, [name]);
    out.set(name, (rows[0] as { id: string }).id);
  }
  return out;
}
