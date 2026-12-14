import { z } from "zod";
import { normalizePersonName, personNameProblem } from "@sms/types";

/**
 * A PERSON's name at the API boundary: trimmed, single-spaced, and refused if
 * it holds a digit or symbol (`personNameProblem`, the same rule every form
 * applies as it is typed). The form is friction; this is the rule — a request
 * that skips the form (a script, a CSV import, an old browser tab) meets it
 * here.
 */
export function personName(max: number) {
  return z
    .string()
    .max(max)
    .transform(normalizePersonName)
    .superRefine((v, ctx) => {
      if (!v) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: "A name is required." }); return; }
      const problem = personNameProblem(v);
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    });
}

/** The optional form: blank or absent means "not given", never a refusal. */
export function optionalPersonName(max: number) {
  return z
    .string()
    .max(max)
    .transform(normalizePersonName)
    .superRefine((v, ctx) => {
      const problem = v ? personNameProblem(v) : null;
      if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
    });
}
