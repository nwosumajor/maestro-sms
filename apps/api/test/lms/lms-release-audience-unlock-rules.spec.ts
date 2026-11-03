// The pure rules behind scheduled release, work for some pupils only, unlock-
// in-order, the late penalty, the question-bank translation, shuffled options
// and topic mastery. Each is asserted on the PROPERTY a pupil, teacher or
// parent would notice, not on the shape of the code.
import {
  bankToQuizQuestion,
  daysLate,
  effectiveGrade,
  latePenaltyPercent,
  quizToBankQuestion,
  resolveLatePenaltyRule,
  type QuizDefDto,
} from "@sms/types";
import {
  audienceOf,
  dueAtOf,
  isReleased,
  isSetFor,
  lockReasons,
  type PupilEvidence,
} from "../../src/lms/lms-access";
import { gradeQuiz, shuffledIndices } from "../../src/lms/lms-content.util";
import { computeMastery, questionMarks, toCell, type MasteryQuiz } from "../../src/lms/lms-mastery";

const ev = (over: Partial<PupilEvidence> = {}): PupilEvidence => ({
  completed: new Set(),
  quizBestPercent: new Map(),
  submitted: new Set(),
  ...over,
});
const at = (iso: string) => new Date(iso);

describe("scheduled release", () => {
  it("is released with no release time, or once the time is reached — not before", () => {
    const now = at("2026-11-03T09:00:00Z");
    expect(isReleased({ publishAt: null }, now)).toBe(true);
    expect(isReleased({ publishAt: at("2026-11-03T09:00:00Z") }, now)).toBe(true);
    expect(isReleased({ publishAt: at("2026-11-03T09:00:01Z") }, now)).toBe(false);
  });
});

describe("work for some pupils only", () => {
  it("an empty audience is the whole class; a named one is only those pupils", () => {
    expect(isSetFor({ audienceStudentIds: [] }, ["ada"])).toBe(true);
    expect(isSetFor({ audienceStudentIds: ["ada"] }, ["ada"])).toBe(true);
    expect(isSetFor({ audienceStudentIds: ["ada"] }, ["bola"])).toBe(false);
  });

  it("a guardian sees work set for ANY of their children, and not a classmate's", () => {
    expect(isSetFor({ audienceStudentIds: ["bola"] }, ["ada", "bola"])).toBe(true);
    expect(isSetFor({ audienceStudentIds: ["chi"] }, ["ada", "bola"])).toBe(false);
  });

  it("the audience of a class never includes a pupil not on its roll", () => {
    expect(audienceOf({ audienceStudentIds: ["ada", "left-last-year"] }, ["ada", "bola"])).toEqual(["ada"]);
    expect(audienceOf({ audienceStudentIds: [] }, ["ada", "bola"])).toEqual(["ada", "bola"]);
  });
});

describe("the due column is derived from the body", () => {
  it("is an assignment's deadline and a quiz's closing time, and nothing else", () => {
    expect(dueAtOf("ASSIGNMENT", { dueAt: "2026-11-10T16:00:00.000Z" })?.toISOString()).toBe("2026-11-10T16:00:00.000Z");
    expect(dueAtOf("QUIZ", { quiz: { closesAt: "2026-11-11T08:00:00.000Z" } })?.toISOString()).toBe("2026-11-11T08:00:00.000Z");
    expect(dueAtOf("LESSON", { dueAt: "2026-11-10T16:00:00.000Z" })).toBeNull();
  });

  it("an unreadable date is NO due date, never an Invalid Date that reminds nobody", () => {
    expect(dueAtOf("ASSIGNMENT", { dueAt: "next friday" })).toBeNull();
    expect(dueAtOf("ASSIGNMENT", {})).toBeNull();
  });
});

describe("unlock in order", () => {
  const items = [
    { id: "L1", type: "LESSON", title: "Read: fractions", moduleOrder: 0, createdAt: at("2026-09-01") },
    { id: "Q1", type: "QUIZ", title: "Fractions quiz", moduleOrder: 1, createdAt: at("2026-09-01") },
    { id: "A1", type: "ASSIGNMENT", title: "Worksheet", moduleOrder: 2, createdAt: at("2026-09-01") },
  ];

  it("locks everything after the first unfinished item, and NAMES that item", () => {
    const locks = lockReasons(items, ev(), null);
    expect(locks.has("L1")).toBe(false);
    expect(locks.get("Q1")).toBe("Finish “Read: fractions” first.");
    expect(locks.get("A1")).toBe("Finish “Read: fractions” first.");
  });

  it("a quiz counts by being ATTEMPTED — ticking it complete is not sitting it", () => {
    const locks = lockReasons(items, ev({ completed: new Set(["L1", "Q1"]) }), null);
    expect(locks.get("A1")).toBe("Finish “Fractions quiz” first.");
  });

  it("with a pass mark, a low score does not unlock the next item, and the reason says the mark", () => {
    const locks = lockReasons(items, ev({ completed: new Set(["L1"]), quizBestPercent: new Map([["Q1", 40]]) }), 60);
    expect(locks.get("A1")).toBe("Score at least 60% on “Fractions quiz” first.");
    expect(lockReasons(items, ev({ completed: new Set(["L1"]), quizBestPercent: new Map([["Q1", 60]]) }), 60).size).toBe(0);
  });

  it("follows the module ORDER, not the order the rows arrive in", () => {
    const locks = lockReasons([...items].reverse(), ev(), null);
    expect(locks.has("L1")).toBe(false);
    expect(locks.get("A1")).toBe("Finish “Read: fractions” first.");
  });
});

describe("the late penalty", () => {
  const due = "2026-11-10T16:00:00.000Z";

  it("counts days late UP — a minute past the deadline is one day", () => {
    expect(daysLate(due, "2026-11-10T15:59:00.000Z")).toBe(0);
    expect(daysLate(due, "2026-11-10T16:01:00.000Z")).toBe(1);
    expect(daysLate(due, "2026-11-12T16:01:00.000Z")).toBe(3);
  });

  it("is percent-per-day, capped, and nothing on time", () => {
    const rule = { percentPerDay: 10, maxPercent: 30 };
    expect(latePenaltyPercent(rule, due, "2026-11-10T15:00:00.000Z")).toBe(0);
    expect(latePenaltyPercent(rule, due, "2026-11-11T10:00:00.000Z")).toBe(10);
    expect(latePenaltyPercent(rule, due, "2026-11-20T10:00:00.000Z")).toBe(30);
  });

  it("an assignment's own rule beats the school's; with neither there is NO penalty", () => {
    expect(resolveLatePenaltyRule({ percentPerDay: 5, maxPercent: 20 }, { percentPerDay: 10, maxPercent: 50 })).toEqual({ percentPerDay: 5, maxPercent: 20 });
    expect(resolveLatePenaltyRule(undefined, { percentPerDay: 10, maxPercent: 50 })).toEqual({ percentPerDay: 10, maxPercent: 50 });
    expect(resolveLatePenaltyRule(undefined, { percentPerDay: null, maxPercent: null })).toBeNull();
    expect(resolveLatePenaltyRule(undefined, null)).toBeNull();
  });

  it("an explicit zero rule on the assignment means none, even when the school has one", () => {
    const rule = resolveLatePenaltyRule({ percentPerDay: 0, maxPercent: 0 }, { percentPerDay: 10, maxPercent: 50 });
    expect(latePenaltyPercent(rule, due, "2026-11-15T00:00:00.000Z")).toBe(0);
  });

  it("the counting mark is the teacher's mark less the penalty — unless a person waived it", () => {
    expect(effectiveGrade(18, 20, false)).toBe(14);
    expect(effectiveGrade(18, 20, true)).toBe(18);
    expect(effectiveGrade(null, 20, false)).toBeNull();
  });
});

describe("one question bank, two shapes", () => {
  it("an objective bank question becomes an MCQ keyed by the SAME index", () => {
    const r = bankToQuizQuestion({ prompt: "2+2?", choices: ["3", "4", "5"], answerIndex: 1, type: "OBJECTIVE" });
    expect(r).toEqual({ ok: true, question: { type: "MCQ", prompt: "2+2?", options: ["3", "4", "5"], answer: "1", points: 1 } });
  });

  it("refuses to import a question whose answer key the reader cannot see", () => {
    expect(bankToQuizQuestion({ prompt: "x", choices: ["a", "b"], answerIndex: null })).toEqual({ ok: false, reason: expect.stringMatching(/answer key/) });
  });

  it("round-trips MCQ, TF and essay without changing which answer is right", () => {
    const mcq = quizToBankQuestion({ type: "MCQ", prompt: "p", options: ["a", "b", "c"], answer: "2" });
    expect(mcq).toEqual({ ok: true, question: { prompt: "p", choices: ["a", "b", "c"], answerIndex: 2, type: "OBJECTIVE" } });
    const back = bankToQuizQuestion({ ...(mcq as { question: { prompt: string; choices: string[]; answerIndex: number } }).question, type: "OBJECTIVE" });
    expect((back as { question: { answer: string } }).question.answer).toBe("2");
    expect(quizToBankQuestion({ type: "TF", prompt: "p", answer: "false" })).toMatchObject({ ok: true, question: { choices: ["True", "False"], answerIndex: 1 } });
    expect(quizToBankQuestion({ type: "ESSAY", prompt: "p", answer: "", points: 6 })).toMatchObject({ ok: true, question: { type: "THEORY", maxMarks: 6 } });
  });

  it("refuses a short answer rather than squeezing it into a shape that marks it differently", () => {
    expect(quizToBankQuestion({ type: "SHORT", prompt: "p", answer: "Abuja" })).toMatchObject({ ok: false });
  });
});

describe("shuffled options", () => {
  const quiz: QuizDefDto = {
    questions: [{ id: "q1", type: "MCQ", prompt: "Capital?", options: ["Lagos", "Abuja", "Kano", "Ibadan"], answer: "1" }],
  };

  it("is a permutation of the original indices, stable for a pupil and different between pupils", () => {
    const a = shuffledIndices("ada:c1:q1", 4);
    expect([...a].sort()).toEqual([0, 1, 2, 3]);
    expect(shuffledIndices("ada:c1:q1", 4)).toEqual(a);
    const others = ["bola", "chi", "dayo", "efe", "femi"].map((s) => shuffledIndices(`${s}:c1:q1`, 4).join());
    expect(new Set([a.join(), ...others]).size).toBeGreaterThan(1);
  });

  it("CANNOT change a mark: the pupil answers with the original index wherever it was shown", () => {
    const order = shuffledIndices("ada:c1:q1", 4);
    const shownAt = order.indexOf(1); // where "Abuja" appears on the pupil's screen
    const clicked = order[shownAt]; // the screen submits the ORIGINAL index
    expect(gradeQuiz(quiz, { q1: String(clicked) }).score).toBe(1);
  });
});

describe("topic mastery", () => {
  const quiz: QuizDefDto = {
    questions: [
      { id: "a", type: "MCQ", prompt: "", options: ["x", "y"], answer: "0", topicId: "T1" },
      { id: "b", type: "MCQ", prompt: "", options: ["x", "y"], answer: "1", topicId: "T2", points: 2 },
      { id: "c", type: "ESSAY", prompt: "", answer: "", topicId: "T2", points: 4 },
      { id: "d", type: "TF", prompt: "", answer: "true" }, // falls back to the quiz's own topic
    ],
  };
  const qz: MasteryQuiz = { contentId: "Q", syllabusItemId: "T1", quiz };
  const all = (q: MasteryQuiz) => q.quiz.questions;

  it("counts marks per topic, falling back to the quiz's own topic for an untagged question", () => {
    const { cells } = computeMastery(new Set(["T1", "T2"]), [qz], [
      { contentId: "Q", studentId: "ada", answers: { a: "0", b: "0", d: "true" }, essayGrades: { c: 3 }, score: 0, attemptNo: 1 },
    ], all);
    expect(toCell(cells.get("ada")?.get("T1"))).toEqual({ earned: 2, possible: 2, percent: 100 });
    expect(toCell(cells.get("ada")?.get("T2"))).toEqual({ earned: 3, possible: 6, percent: 50 });
  });

  it("an essay nobody has marked yet counts NOWHERE, rather than as zero", () => {
    expect(questionMarks(quiz.questions[2], {}, {})).toBeNull();
  });

  it("uses the attempt that COUNTS — the quiz's BEST, or its LATEST when it says so", () => {
    const attempts = [
      { contentId: "Q", studentId: "ada", answers: { a: "0" }, essayGrades: {}, score: 5, attemptNo: 1 },
      { contentId: "Q", studentId: "ada", answers: { a: "1" }, essayGrades: {}, score: 1, attemptNo: 2 },
    ];
    const best = computeMastery(new Set(["T1"]), [qz], attempts, all).cells.get("ada")!.get("T1")!;
    // Attempt 1 (score 5) counts: `a` right (1 of 1), `d` unanswered (0 of 1).
    expect(best).toEqual({ earned: 1, possible: 2 });
    const latest = computeMastery(new Set(["T1"]), [{ ...qz, quiz: { ...quiz, scoring: "LATEST" } }], attempts, all).cells.get("ada")!.get("T1")!;
    // Attempt 2 counts under LATEST: `a` wrong.
    expect(latest).toEqual({ earned: 0, possible: 2 });
  });

  it("a pupil is only ever counted on the questions THEY were given (a drawn subset)", () => {
    const { cells } = computeMastery(new Set(["T1", "T2"]), [qz], [
      { contentId: "Q", studentId: "ada", answers: { b: "1" }, essayGrades: {}, score: 2, attemptNo: 1 },
    ], (q) => q.quiz.questions.filter((x) => x.id === "b"));
    expect(cells.get("ada")?.has("T1")).toBe(false);
    expect(toCell(cells.get("ada")?.get("T2")).percent).toBe(100);
  });

  it("reports untagged questions so an empty grid is not mistaken for 'nothing was tested'", () => {
    const { untagged } = computeMastery(new Set(["T1"]), [{ ...qz, syllabusItemId: null }], [], all);
    expect(untagged).toBe(1);
  });
});
