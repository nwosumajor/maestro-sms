-- The stale-game sweep closes a duel or ring that never started — including one
-- stuck in SETUP (players joined, secrets never set). `game_live_idx` holds only
-- LOBBY and ACTIVE, so finding stale SETUP games fleet-wide would read the whole
-- game table every hour. SETUP is a passing state: a handful of rows at any
-- moment once the sweep is running. The sweep states `status = 'SETUP'` as a
-- literal, so this partial index is provably usable.
CREATE INDEX IF NOT EXISTS "game_setup_idx" ON "game" ("createdAt") WHERE status = 'SETUP';
