-- The discount register's unfiltered page ("All", newest first) had no index
-- it could walk: the only ordered one leads with `status`. Page 1 sorted every
-- discount the school had ever agreed — 25 ms at 30,000 rows (ten years of a
-- 2,000-pupil school) and growing with the school's lifetime.
CREATE INDEX "student_discount_schoolId_createdAt_id_idx" ON "student_discount"("schoolId", "createdAt" DESC, "id" DESC);
