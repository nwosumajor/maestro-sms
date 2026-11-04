// =============================================================================
// LMS rules shared by the API, the web and the tests — written once.
// =============================================================================

/**
 * A late-work rule: this many percent off per day late, never more than the
 * cap. `{ percentPerDay: 0, maxPercent: 0 }` is an explicit "no penalty".
 */
export interface LatePenaltyRule {
  percentPerDay: number;
  maxPercent: number;
}

const DAY_MS = 86_400_000;

/**
 * Which rule applies to an assignment: its OWN rule if it states one, else the
 * school's, else none. An unset rule is NO penalty — a charge that guesses
 * marks a pupil down for a policy nobody set (the library-fine fail-safe).
 */
export function resolveLatePenaltyRule(
  own: LatePenaltyRule | null | undefined,
  school: { percentPerDay: number | null; maxPercent: number | null } | null | undefined,
): LatePenaltyRule | null {
  if (own) return own;
  if (school && school.percentPerDay !== null && school.percentPerDay > 0) {
    return { percentPerDay: school.percentPerDay, maxPercent: school.maxPercent ?? 100 };
  }
  return null;
}

/** Whole days late, counted UP: one minute past the deadline is one day late. */
export function daysLate(dueAt: Date | string | null | undefined, submittedAt: Date | string): number {
  if (!dueAt) return 0;
  const over = new Date(submittedAt).getTime() - new Date(dueAt).getTime();
  return over > 0 ? Math.ceil(over / DAY_MS) : 0;
}

/** The percent taken off a submission, 0–100. */
export function latePenaltyPercent(
  rule: LatePenaltyRule | null,
  dueAt: Date | string | null | undefined,
  submittedAt: Date | string,
): number {
  if (!rule) return 0;
  const days = daysLate(dueAt, submittedAt);
  if (days === 0) return 0;
  const cap = Math.max(0, Math.min(100, Math.floor(rule.maxPercent)));
  return Math.max(0, Math.min(cap, Math.floor(rule.percentPerDay) * days));
}

/**
 * The mark that COUNTS: the teacher's mark less the penalty, rounded to the
 * nearest whole mark. A waived penalty counts in full; a null mark stays null.
 */
export function effectiveGrade(grade: number | null, penaltyPercent: number, waived: boolean): number | null {
  if (grade === null) return null;
  if (waived || penaltyPercent <= 0) return grade;
  return Math.round((grade * (100 - Math.min(100, penaltyPercent))) / 100);
}

// -----------------------------------------------------------------------------
// ONE QUESTION BANK, TWO SHAPES. A CBT bank question is OBJECTIVE (choices +
// the marked choice's index) or THEORY (marks + a marking guide); an LMS quiz
// question is MCQ / TF / SHORT / ESSAY with the MCQ key as the option index
// written as a string. These two functions are the whole translation, used by
// the import and the save-to-bank buttons alike, so a question cannot change
// meaning depending on which way it travelled.
// -----------------------------------------------------------------------------

/** A bank question as the LMS quiz editor needs it (minus the id it mints). */
export interface BankQuestionLike {
  prompt: string;
  choices: string[];
  answerIndex: number | null;
  type?: string;
  maxMarks?: number | null;
  topic?: string | null;
}

/** A quiz question as it would be stored in a bank. */
export interface QuizQuestionLike {
  type: "MCQ" | "TF" | "SHORT" | "ESSAY";
  prompt: string;
  options?: string[];
  answer: string;
  points?: number;
}

export type BankToQuiz =
  | { ok: true; question: Omit<QuizQuestionLike, never> }
  | { ok: false; reason: string };

/** Bank → quiz. A bank read WITHOUT its answer key (a reviewer's view) cannot
 *  become a markable question, so that is refused rather than imported blank. */
export function bankToQuizQuestion(q: BankQuestionLike): BankToQuiz {
  if (q.type === "THEORY") {
    return { ok: true, question: { type: "ESSAY", prompt: q.prompt, answer: "", points: q.maxMarks && q.maxMarks > 0 ? q.maxMarks : 1 } };
  }
  if (q.answerIndex === null || q.answerIndex < 0 || q.answerIndex >= q.choices.length) {
    return { ok: false, reason: "its answer key is not visible to you" };
  }
  return { ok: true, question: { type: "MCQ", prompt: q.prompt, options: [...q.choices], answer: String(q.answerIndex), points: 1 } };
}

export type QuizToBank =
  | { ok: true; question: { prompt: string; choices: string[]; answerIndex: number; type: "OBJECTIVE" | "THEORY"; maxMarks?: number } }
  | { ok: false; reason: string };

/**
 * Quiz → bank. A SHORT answer has no bank shape — the bank marks an objective
 * question by its chosen option and a theory one by hand, and a typed-in short
 * answer is neither — so it is refused with the reason, never squeezed into a
 * shape that would mark it differently. A true/false becomes a two-choice
 * objective question; an MCQ beyond the bank's six choices is refused.
 */
export function quizToBankQuestion(q: QuizQuestionLike): QuizToBank {
  if (q.type === "SHORT") return { ok: false, reason: "a short-answer question has no equivalent in a question bank" };
  if (q.type === "ESSAY") return { ok: true, question: { prompt: q.prompt, choices: [], answerIndex: 0, type: "THEORY", maxMarks: q.points && q.points > 0 ? q.points : 1 } };
  if (q.type === "TF") {
    return { ok: true, question: { prompt: q.prompt, choices: ["True", "False"], answerIndex: String(q.answer).toLowerCase() === "false" ? 1 : 0, type: "OBJECTIVE" } };
  }
  const options = q.options ?? [];
  const idx = Number(q.answer);
  if (options.length < 2 || options.length > 6) return { ok: false, reason: "a bank question takes 2 to 6 choices" };
  if (!Number.isInteger(idx) || idx < 0 || idx >= options.length) return { ok: false, reason: "no correct option is marked" };
  return { ok: true, question: { prompt: q.prompt, choices: [...options], answerIndex: idx, type: "OBJECTIVE" } };
}
