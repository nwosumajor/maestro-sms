/**
 * The name-search trigger must work when its OWNER cannot bypass row security.
 *
 * `user_name_tokens()` is SECURITY DEFINER and writes `user_name_token`, a table
 * with FORCE ROW LEVEL SECURITY and (in rls/128) a SELECT policy only. Every
 * test database here runs the migrations as a SUPERUSER, which ignores row
 * security — so the trigger always worked, and on RDS, where the migration role
 * is the master user (no superuser, no BYPASSRLS), creating ANY user failed with
 * "new row violates row-level security policy for table user_name_token".
 *
 * This rebuilds that condition inside one transaction and rolls it back: the
 * trigger and the table are handed to a role that cannot bypass row security,
 * and a user is created as the app role. Without rls/129 that is refused; with
 * it, the user is created, a rename replaces the tokens, and the app role still
 * cannot write a token of its own.
 */
import { Pool, type PoolClient } from "pg";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const ADMIN_URL = process.env.TEST_ADMIN_URL;
const d = ADMIN_URL && process.env.TEST_DATABASE_URL ? describe : describe.skip;
const RLS_129 = readFileSync(join(__dirname, "../../../../packages/db/prisma/rls/129_user_name_token_writer_rls.sql"), "utf8");

d("a trigger owner that cannot bypass row security (real Postgres)", () => {
  let admin: Pool;
  const S = randomUUID();
  const OWNER = "test_rds_like_" + S.slice(0, 8);

  beforeAll(async () => {
    admin = new Pool({ connectionString: ADMIN_URL });
    await admin.query(`INSERT INTO school (id,name,slug,"updatedAt") VALUES ($1,'Trigger owner',$2,now())`, [S, "to-" + S.slice(0, 8)]);
  });

  afterAll(async () => {
    await admin.query(`DELETE FROM school WHERE id = $1`, [S]);
    await admin.end();
  });

  /** Inside `c`'s open transaction: hand the trigger and table to a role that
   *  cannot bypass row security, with 128's policies and (optionally) 129's. */
  const asRds = async (c: PoolClient, with129: boolean) => {
    await c.query(`CREATE ROLE ${OWNER} NOSUPERUSER NOBYPASSRLS`);
    await c.query(`GRANT USAGE ON SCHEMA public TO ${OWNER}`);
    await c.query(`ALTER TABLE user_name_token OWNER TO ${OWNER}`);
    await c.query(`ALTER FUNCTION user_name_tokens() OWNER TO ${OWNER}`);
    // 129 binds its policies to the owner it finds, so re-apply it for this one.
    await c.query(`DROP POLICY IF EXISTS user_name_token_writer_insert ON user_name_token`);
    await c.query(`DROP POLICY IF EXISTS user_name_token_writer_delete ON user_name_token`);
    if (with129) await c.query(RLS_129);
    await c.query(`SET LOCAL ROLE major_user`);
    await c.query(`SELECT set_config('app.current_school_id', $1, true)`, [S]);
  };
  const createUser = (c: PoolClient, id: string, name: string) =>
    c.query(`INSERT INTO "user" (id,"schoolId",email,name,"passwordHash","updatedAt") VALUES ($1,$2,$3,$4,'x',now())`, [id, S, `${id}@to.test`, name]);

  it("without rls/129 a user cannot even be created — the failure production would have had", async () => {
    const c = await admin.connect();
    try {
      await c.query("BEGIN");
      await asRds(c, false);
      await expect(createUser(c, randomUUID(), "Ada Obi")).rejects.toThrow(/row-level security policy for table "user_name_token"/);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("with rls/129 the user is created, a rename replaces the tokens, and the app role still writes none itself", async () => {
    const c = await admin.connect();
    const id = randomUUID();
    try {
      await c.query("BEGIN");
      await asRds(c, true);
      await createUser(c, id, "Ada Obi");
      await c.query(`UPDATE "user" SET name = 'Ada Nwosu' WHERE id = $1`, [id]);
      const tokens = (await c.query(`SELECT token FROM user_name_token WHERE "userId" = $1 ORDER BY token`, [id])).rows.map((r: { token: string }) => r.token);
      expect(tokens).toEqual(["ada", "nwosu"]);
      await c.query("SAVEPOINT forged");
      await expect(c.query(`INSERT INTO user_name_token ("schoolId","userId",token) VALUES ($1,$2,'forged')`, [S, id])).rejects.toThrow(/permission denied/);
      await c.query("ROLLBACK TO SAVEPOINT forged");
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });
});
