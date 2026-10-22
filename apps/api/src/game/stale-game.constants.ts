export const STALE_GAME_QUEUE = "game-stale-sweep";
export const STALE_GAME_JOB = "close-stale-games";
export const STALE_GAME_SCHEDULER_ID = "game-stale-sweep-hourly";
/** Hourly at :37 — a lobby that died at lunch is gone by the afternoon. */
export const DEFAULT_STALE_GAME_CRON = "37 * * * *";

/**
 * How long an unstarted duel or ring (LOBBY or SETUP) may wait. A day: long
 * enough for "I'll play you after school", short enough that the hub's open
 * list is never a museum.
 */
export const STALE_LOBBY_HOURS = 24;
/**
 * How long a class race may sit in its lobby, or run once started, before it is
 * closed. A class race is a lesson activity (spec §5, "real-time"); a day is
 * generous. A TOURNAMENT race is closed by its tournament's own `endAt`
 * instead, because the principal chose that window.
 */
export const STALE_RACE_HOURS = 24;
/**
 * How long the player whose turn it is may leave a duel or ring untouched before
 * they forfeit (spec §4: three missed 60-second turns forfeit — the live timers
 * only run while a socket is open, so this is the durable backstop). A day.
 */
export const STALE_TURN_HOURS = 24;
/** Games closed per run. */
export const STALE_GAME_BATCH = 500;
