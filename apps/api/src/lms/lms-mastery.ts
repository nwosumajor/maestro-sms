// =============================================================================
// Topic mastery — marks earned per syllabus topic, computed from quiz attempts.
// =============================================================================
// A SIGNAL for re-teaching, never a grade (Golden Rule #8): nothing here is
// written anywhere, it is recomputed from the attempts every time it is read.
// Pure, so the rule is tested without a database.
// =============================================================================
import type { MasteryCellDto, QuizDefDto, QuizQuestionDto } from "@sms/types";

function norm(v: unknown): string {
  return String(v ?? "").trim().toLowerCase();
}

/** One question's marks in one attempt: earned of possible, or null where it
 *  cannot be counted yet (an essay nobody has marked). Same comparison as
 *  `gradeQuiz`, so mastery can never disagree with the score the pupil saw. */
export function questionMarks(
  q: QuizQuestionDto,
  answers: Record<string, string>,
  essayGrades: Record<string, number>,
): { earned: number; possible: number } | null {
  const possible = q.points && q.points > 0 ? q.points : 1;
  if (q.type === "ESSAY") {
    const g = essayGrades[q.id];
    return typeof g === "number" ? { earned: Math.max(0, Math.min(possible, g)), possible } : null;
  }
  return { earned: norm(answers[q.id]) === norm(q.answer) ? possible : 0, possible };
}

export interface MasteryQuiz {
  contentId: string;
  /** The quiz's own topic — what an untagged question falls back to. */
  syllabusItemId: string | null;
  quiz: QuizDefDto;
}

export interface MasteryAttempt {
  contentId: string;
  studentId: string;
  answers: Record<string, string>;
  essayGrades: Record<string, number>;
  score: number;
  attemptNo: number;
}

/**
 * Per pupil, per topic: marks earned of marks available, over the attempt that
 * COUNTS for each quiz (the quiz's own BEST/LATEST rule — the same attempt the
 * gradebook push uses). `questionsFor` is the pupil's own question set (a drawn
 * subset, when the quiz draws), so a pupil is never marked on a question they
 * were not given.
 */
export function computeMastery(
  topics: Set<string>,
  quizzes: MasteryQuiz[],
  attempts: MasteryAttempt[],
  questionsFor: (quiz: MasteryQuiz, studentId: string) => QuizQuestionDto[],
): {
  cells: Map<string, Map<string, { earned: number; possible: number }>>;
  questionCount: Map<string, number>;
  untagged: number;
} {
  const questionCount = new Map<string, number>();
  let untagged = 0;
  for (const qz of quizzes) {
    for (const q of qz.quiz.questions) {
      const topic = q.topicId ?? qz.syllabusItemId;
      if (!topic) untagged += 1;
      else if (topics.has(topic)) questionCount.set(topic, (questionCount.get(topic) ?? 0) + 1);
    }
  }

  const byQuiz = new Map(quizzes.map((q) => [q.contentId, q]));
  const chosen = new Map<string, MasteryAttempt>();
  for (const a of attempts) {
    const qz = byQuiz.get(a.contentId);
    if (!qz) continue;
    const k = `${a.contentId}:${a.studentId}`;
    const prev = chosen.get(k);
    const latest = qz.quiz.scoring === "LATEST";
    if (!prev || (latest ? a.attemptNo > prev.attemptNo : a.score > prev.score)) chosen.set(k, a);
  }

  const cells = new Map<string, Map<string, { earned: number; possible: number }>>();
  for (const a of chosen.values()) {
    const qz = byQuiz.get(a.contentId)!;
    for (const q of questionsFor(qz, a.studentId)) {
      const topic = q.topicId ?? qz.syllabusItemId;
      if (!topic || !topics.has(topic)) continue;
      const m = questionMarks(q, a.answers, a.essayGrades);
      if (!m) continue;
      const pupil = cells.get(a.studentId) ?? new Map();
      const cell = pupil.get(topic) ?? { earned: 0, possible: 0 };
      cell.earned += m.earned;
      cell.possible += m.possible;
      pupil.set(topic, cell);
      cells.set(a.studentId, pupil);
    }
  }
  return { cells, questionCount, untagged };
}

export function toCell(c: { earned: number; possible: number } | undefined): MasteryCellDto {
  if (!c || c.possible === 0) return { earned: 0, possible: 0, percent: null };
  return { earned: c.earned, possible: c.possible, percent: Math.round((c.earned / c.possible) * 100) };
}
