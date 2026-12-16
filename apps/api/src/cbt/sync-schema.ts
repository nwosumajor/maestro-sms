// The ONE boundary schema for answers that reach the school from a device that
// may have been offline (CbtService.syncAnswers). Both doors use it — /cbt and
// /scholarships — so they cannot accept different shapes for the same exam room.
import { z } from "zod";
import { CBT_THEORY_ANSWER_MAX } from "@sms/types";

export const cbtSyncSchema = z.object({
  answers: z
    .array(
      z.object({
        questionId: z.string().uuid(),
        choiceIndex: z.number().int().min(0).max(25).nullish(),
        text: z.string().max(CBT_THEORY_ANSWER_MAX).nullish(),
        at: z.string().datetime({ offset: true }),
      }),
    )
    .max(1000),
  submit: z.boolean().optional(),
});
