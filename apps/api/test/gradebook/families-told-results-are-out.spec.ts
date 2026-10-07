/**
 * Families are told when results go live.
 *
 * Publishing a class's subject results (the head teacher → principal
 * GRADE_PUBLISH chain) notified nobody: a family found out by looking, or when a
 * report card happened to be filed. Now, AFTER the approval commits, every pupil
 * whose result in that batch is PUBLISHED — and their guardians — gets a
 * RESULTS_PUBLISHED alert naming the subject and the term.
 *
 * The double honours `status: "PUBLISHED"` and the batch's ids, so the test
 * fails if the alert stops filtering to what the family can actually see.
 */
import { TermResultService } from "../../src/gradebook/term-result.service";
import type { FinalizedRequest } from "../../src/workflow/workflow-hooks.service";

type Row = { studentId: string; classId: string; subjectId: string; termId: string; status: string };

function build(rows: Row[], links: Array<{ parentId: string; studentId: string }>) {
  const tx = {
    subjectResult: {
      findMany: async ({ where }: { where: Partial<Row> }) =>
        rows.filter((r) => (Object.keys(where) as Array<keyof Row>).every((k) => r[k] === where[k])),
    },
    subject: { findFirst: async () => ({ name: "Physics" }) },
    term: { findFirst: async () => ({ name: "First Term" }) },
    parentChild: {
      findMany: async ({ where }: { where: { studentId: { in: string[] } } }) =>
        links.filter((l) => where.studentId.in.includes(l.studentId)),
    },
  };
  let committed: ((req: FinalizedRequest) => Promise<void>) | undefined;
  const hooks = { onFinalized: jest.fn(), onCommitted: (h: typeof committed) => { committed = h; } };
  const notifications = { enqueue: jest.fn().mockResolvedValue(undefined) };
  new TermResultService(
    { runAsTenant: async (_c: unknown, fn: (t: unknown) => Promise<unknown>) => fn(tx) } as never,
    {} as never,
    {} as never,
    hooks as never,
    {} as never,
    notifications as never,
  );
  return { committed: committed!, notifications };
}

const BATCH = { classId: "c1", subjectId: "phy", termId: "t1" };
const req = (over: Partial<FinalizedRequest> = {}): FinalizedRequest => ({
  id: "wf1",
  schoolId: "S",
  type: "GRADE_PUBLISH",
  state: "APPROVED",
  payload: BATCH,
  initiatorId: "teacher",
  ...over,
});

describe("families are told results are out", () => {
  const rows: Row[] = [
    { studentId: "ada", ...BATCH, status: "PUBLISHED" },
    { studentId: "bola", ...BATCH, status: "PUBLISHED" },
    { studentId: "chidi", ...BATCH, status: "DRAFT" }, // not published — not visible, not announced
    { studentId: "dayo", classId: "c1", subjectId: "chem", termId: "t1", status: "PUBLISHED" }, // another batch
  ];
  const links = [
    { parentId: "mum-ada", studentId: "ada" },
    { parentId: "mum-chidi", studentId: "chidi" },
  ];

  it("tells each pupil with a published result in the batch, and their guardians", async () => {
    const { committed, notifications } = build(rows, links);
    await committed(req());
    const told = notifications.enqueue.mock.calls.map((c) => c[1].recipientId).sort();
    expect(told).toEqual(["ada", "bola", "mum-ada"]);
    expect(notifications.enqueue.mock.calls[0][1]).toMatchObject({
      type: "RESULTS_PUBLISHED",
      title: "Physics results published",
      body: "Physics results for First Term are now available to view.",
    });
  });

  it("tells nobody when the batch is REJECTED", async () => {
    const { committed, notifications } = build(rows, links);
    await committed(req({ state: "REJECTED" }));
    expect(notifications.enqueue).not.toHaveBeenCalled();
  });

  it("ignores every other kind of approval", async () => {
    const { committed, notifications } = build(rows, links);
    await committed(req({ type: "LMS_CONTENT_PUBLISH" }));
    expect(notifications.enqueue).not.toHaveBeenCalled();
  });

  it("keeps telling the rest when one alert fails", async () => {
    const { committed, notifications } = build(rows, links);
    notifications.enqueue.mockRejectedValueOnce(new Error("queue down"));
    await committed(req());
    expect(notifications.enqueue).toHaveBeenCalledTimes(3);
  });
});
