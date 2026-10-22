-- The games hub reads the games still LIVE — open duels to join, races to
-- join or watch — and nothing else. Nothing let it read only those.
--
-- `game_schoolId_status_idx (schoolId, status)` cannot answer it: under
-- row-level security a predicate that is not leakproof is applied after the
-- policy, and enum equality is not leakproof, so the status is never an index
-- condition. Every hub load read every game the school had ever played,
-- newest first. Measured at ten years (500,000 games, one school), app role:
-- open duels 142-164 ms, open races 167 ms — on a child's first screen.
--
-- A partial index holding only live games, ordered as the hub reads them:
-- open duels 0.1 ms, school-wide races 0.09 ms. The services state the
-- predicate as LITERALS (raw SQL); through Prisma it would be a parameter and
-- this index never proven usable. Postgres proves `status = 'LOBBY'` implies
-- `status IN ('LOBBY', 'ACTIVE')`, so one index serves both lists.
CREATE INDEX IF NOT EXISTS "game_live_idx"
  ON "game" ("schoolId", "createdAt" DESC)
  WHERE status IN ('LOBBY', 'ACTIVE');

-- A pupil's race list includes races they have JOINED. That read every seat
-- the pupil had ever held, through a table with no index on the player, so it
-- scanned every seat in the school (~1M at ten years). Asked instead as an
-- EXISTS over this index, it reads the pupil's OWN seats — bounded by one
-- pupil's play, not the school's: 1.3 ms for a pupil with 2,000 games, where
-- the alternatives measured 48 ms to 1 s.
CREATE INDEX IF NOT EXISTS "game_player_school_user_idx"
  ON "game_player" ("schoolId", "userId");
