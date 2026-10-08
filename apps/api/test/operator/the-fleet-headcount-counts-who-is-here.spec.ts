// =============================================================================
// The operator's headcount counts who is HERE, not who ever was
// =============================================================================
// common/student-scope.ts exists because one definition of "student" was
// answering three different questions. It fixed the Prisma call sites. This one
// is RAW SQL and was missed: `user_role JOIN role`, with nothing looking at
// whether the person is still at the school.
//
// So exiting a single pupil made the operator console read 901 while billing
// charged for 900 — demonstrated against the real database before the fix. That
// gap reads as a school being under-billed, which is the worst kind of wrong
// number: one that invites somebody to act on it.
//
// THE TELL WAS A DEAD CONSTANT. `ON_ROLL_STUDENT_ROLE_ROW` is documented as
// "ON ROLL, expressed against user_role for the cross-tenant fleet sweep" and
// had no callers anywhere. A helper written for a job, never used by that job,
// means the job is doing it some other way — and here the other way was wrong.
// =============================================================================

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Prisma } from "@sms/db";
import { ON_ROLL_STUDENT, ON_ROLL_STUDENT_ROLE_ROW, EVER_ENROLLED_STUDENT } from "../../src/common/student-scope";
import { ALL_CUSTOMER_SCHOOLS, inSchoolScope } from "../../src/operator/operator-fleet";

const sql = readFileSync(join(__dirname, "../../src/operator/operator-people.ts"), "utf8");

describe("the cross-tenant headcount query", () => {
  it("only counts people who are still at the school", () => {
    expect(sql).toMatch(/JOIN "user" u ON u\.id = ur\."userId" AND u\.status = 'ACTIVE'/);
  });

  it("applies that to staff and parents too, not only pupils", () => {
    // Three figures on one screen must answer the same question. A departed
    // teacher is not headcount either. The figures come from TWO parts now
    // (pupils and parents, then staff de-duplicated on their own), and the
    // on-roll join is ONE shared fragment that both parts must read from — a
    // second hand-written copy is how one part would drift.
    // Behaviour, for every category, is proven against a real database in
    // a-headcount-that-counts-people-once.e2e-spec.ts.
    // The fragment lives in ONE function, `onRollRoleRows`; the full headcount
    // reads it twice through `onRoll`, and the pupils-only count (the storage
    // report's) reads it directly — no caller writes its own join.
    const fragment = sql.match(/function onRollRoleRows\([^)]*\)[^{]*\{([\s\S]*?)\n\}/);
    expect(fragment?.[1]).toMatch(/JOIN "user" u ON u\.id = ur\."userId" AND u\.status = 'ACTIVE'/);
    expect(sql).toMatch(/const onRoll = onRollRoleRows\(scope\);/);
    expect(sql.match(/\$\{onRoll\}/g)).toHaveLength(2);
    expect(sql).toMatch(/studentsOnRollBySchool[\s\S]*?\$\{onRollRoleRows\(scope\)\} AND r\.name = 'student'/);
    // And nothing else in the file spells the join out.
    expect(sql.match(/JOIN "user" u ON u\.id = ur\."userId"/g)).toHaveLength(1);
  });

  it("still groups per school, so one tenant cannot absorb another's count", () => {
    expect(sql).toMatch(/GROUP BY ur\."schoolId"/);
    // The filter is built by the shared scope helper rather than written out
    // here, so this drives the real function instead of matching its text —
    // either form must narrow by the school column.
    expect(sql).toMatch(/WHERE \$\{inSchoolScope\(/);
    for (const scope of [["11111111-1111-1111-1111-111111111111"], ALL_CUSTOMER_SCHOOLS]) {
      expect(inSchoolScope(Prisma.sql`ur."schoolId"`, scope).sql).toContain('ur."schoolId"');
    }
  });
});

describe("the definitions the rest of the codebase uses", () => {
  it("agree with what the SQL now does", () => {
    // The constant and the query express one rule; if they ever disagree, the
    // console and the bill disagree.
    expect(ON_ROLL_STUDENT_ROLE_ROW).toEqual({ role: { name: "student" }, user: { status: "ACTIVE" } });
    expect(ON_ROLL_STUDENT).toMatchObject({ status: "ACTIVE" });
  });

  it("keep EVER ENROLLED deliberately unfiltered, because an archive owes a leaver their records", () => {
    expect(JSON.stringify(EVER_ENROLLED_STUDENT)).not.toContain("ACTIVE");
  });
});
