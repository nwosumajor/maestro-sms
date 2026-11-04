/**
 * Who is told that content went live — the pupils who can SEE it.
 *
 * The publish alert went to every pupil enrolled in the class and every
 * guardian, while a subject-tagged item is VISIBLE only to pupils who take that
 * subject (`narrowToOfferedSubjects`). So a pupil who does not take Physics was
 * told "a Physics lesson is now available in your class" and could not find it.
 * The audience now applies the same rule, through the same function the
 * visibility check calls.
 *
 * The double HONOURS its filters (status, ids, term, approved selections): a
 * double that ignored `where` would pass against an audience that stopped
 * narrowing at all.
 */
import { LmsContentService } from "../../src/lms/lms-content.service";

const CLASS = "class-1";
const PHYSICS = "physics";
const CHEM = "chemistry";
const TERM = "term-now";

type Sel = { studentId: string; termId: string; status: string; subjectIds: string[] };

function makeTx(opts: { enrolled: string[]; selections: Sel[]; links: Array<{ parentId: string; studentId: string }>; currentTerm?: boolean }) {
  const inSet = (v: string, where: { in?: string[] } | string | undefined) =>
    where === undefined ? true : typeof where === "string" ? v === where : (where.in ?? []).includes(v);
  return {
    enrollment: {
      findMany: async ({ where }: { where: { status: string; classId: string } }) =>
        where.status === "ACTIVE" && where.classId === CLASS ? opts.enrolled.map((studentId) => ({ studentId })) : [],
    },
    term: {
      findFirst: async ({ where }: { where: { isCurrent: boolean } }) =>
        where.isCurrent && opts.currentTerm !== false ? { id: TERM } : null,
    },
    subjectSelection: {
      findMany: async ({ where }: { where: { termId: string; studentId: { in: string[] }; status: string } }) =>
        opts.selections.filter(
          (s) => s.termId === where.termId && s.status === where.status && inSet(s.studentId, where.studentId),
        ),
    },
    parentChild: {
      findMany: async ({ where }: { where: { studentId: { in: string[] } } }) =>
        opts.links.filter((l) => inSet(l.studentId, where.studentId)),
    },
  };
}

const svc = new LmsContentService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
const audience = (tx: unknown, subjectId: string | null) =>
  (svc as unknown as {
    contentAudience: (t: unknown, row: { classId: string; subjectId: string | null; audienceStudentIds: string[] }) => Promise<string[]>;
  })
    .contentAudience(tx, { classId: CLASS, subjectId, audienceStudentIds: [] })
    .then((r) => [...r].sort());

describe("who is told about new content", () => {
  const base = {
    enrolled: ["ada", "bola", "chidi"],
    selections: [
      { studentId: "ada", termId: TERM, status: "APPROVED", subjectIds: [PHYSICS, CHEM] },
      { studentId: "bola", termId: TERM, status: "APPROVED", subjectIds: [CHEM] }, // no Physics
      // chidi has NO approved selection: fail-open, sees everything.
    ],
    links: [
      { parentId: "mum-ada", studentId: "ada" },
      { parentId: "dad-bola", studentId: "bola" },
      { parentId: "mum-chidi", studentId: "chidi" },
    ],
  };

  it("tells only the pupils who take a tagged subject — and their guardians", async () => {
    expect(await audience(makeTx(base), PHYSICS)).toEqual(["ada", "chidi", "mum-ada", "mum-chidi"].sort());
  });

  it("tells the whole class about UNTAGGED content, as everyone can see it", async () => {
    expect(await audience(makeTx(base), null)).toEqual(
      ["ada", "bola", "chidi", "mum-ada", "dad-bola", "mum-chidi"].sort(),
    );
  });

  it("fails OPEN with no current term — everyone sees it, so everyone is told", async () => {
    expect(await audience(makeTx({ ...base, currentTerm: false }), PHYSICS)).toHaveLength(6);
  });

  it("ignores a selection that is not APPROVED, exactly as the pupil's own list does", async () => {
    const pending = { ...base, selections: [{ studentId: "bola", termId: TERM, status: "PENDING", subjectIds: [CHEM] }] };
    // bola's only selection is pending, so bola sees (and is told about) Physics.
    expect(await audience(makeTx(pending), PHYSICS)).toContain("bola");
  });

  it("tells a guardian through ANY child who can see it", async () => {
    const twins = {
      ...base,
      links: [
        { parentId: "parent", studentId: "ada" }, // takes Physics
        { parentId: "parent", studentId: "bola" }, // does not
      ],
    };
    expect(await audience(makeTx(twins), PHYSICS)).toContain("parent");
    const neither = { ...base, links: [{ parentId: "parent", studentId: "bola" }] };
    expect(await audience(makeTx(neither), PHYSICS)).not.toContain("parent");
  });
});
