-- CBT answers can be given OFFLINE and reach the school later (web
-- components/cbt/CbtExamRoom, CbtService.syncAnswers).
--
-- answerTimes: { [questionId]: ISO instant } — WHEN each answer was given, on
--   the server's clock. A late-arriving offline answer is applied only if it is
--   newer than the one already held, so a device that went offline cannot
--   overwrite an answer the pupil gave LATER (on another device, or online).
-- lateSyncAt / lateSyncAnswers: answers that reached the school after the
--   exam's time had ended (accepted only if GIVEN before it). A fact about the
--   paper shown to staff with the result — never a penalty (Golden Rule #8).
-- Columns only: the table's RLS policies already cover them.
ALTER TABLE "cbt_sitting" ADD COLUMN "answerTimes" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "cbt_sitting" ADD COLUMN "lateSyncAt" TIMESTAMP(3);
ALTER TABLE "cbt_sitting" ADD COLUMN "lateSyncAnswers" INTEGER;
