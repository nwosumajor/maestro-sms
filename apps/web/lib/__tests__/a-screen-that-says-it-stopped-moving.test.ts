/**
 * A failed poll is not "nothing changed".
 *
 * `usePolled` swallowed every non-ok response, so a screen whose refreshes were
 * being refused simply stopped moving — indistinguishable from a game where
 * nothing is happening, on screens where the whole point is that something is.
 *
 * MEASURED on the running stack, driving the real limiter with real pupils of
 * one school at the live quiz's own 1,500 ms cadence:
 *
 *     30 players   1,167 req/min    0% refused
 *     40 players   1,551 req/min   21% refused
 *     60 players   2,318 req/min   39% refused
 *
 * A live quiz stops being reliable at about thirty-one pupils, which is a
 * class — and the host advanced the question while the pupils' screens did not.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const UI = readFileSync(path.join(process.cwd(), "components/game/play-ui.tsx"), "utf8");
// RE-ANCHORED: `usePolled` moved to `lib/use-polled.ts` when three other screens
// turned out to share its hole, so the rule now lives there. The gate follows
// the code rather than pinning where it happened to be.
const HOOK = readFileSync(path.join(process.cwd(), "lib/use-polled.ts"), "utf8");
const bodyOf = (src: string, name: string) => {
  const a = src.indexOf(name);
  expect(a).toBeGreaterThan(-1);
  return src.slice(a, src.indexOf("\n}", a));
};

describe("a screen that says it stopped moving", () => {
  it("reports a failed refresh instead of keeping the old data quietly", () => {
    for (const [src, hook] of [
      [HOOK, "export function usePolled<T>("],
      [UI, "export function useLiveGame<T>("],
    ] as const) {
      const body = bodyOf(src, hook);
      expect(body).toMatch(/setStale\(true\)/);
      expect(body).toMatch(/setStale\(false\)/);
    }
  });

  // A network failure and a refusal are the same fact to the screen: it does
  // not have the current state. An unhandled rejection would stop the loop —
  // so EVERY read path catches, including the hub's custom two-list read.
  it("treats a thrown fetch as a failed refresh, not a crash", () => {
    const live = bodyOf(UI, "export function useLiveGame<T>(");
    expect(live).toMatch(/fetchRef\.current\(\)\.catch\(\(\) => null\)/);
    expect(live).toMatch(/fetch\(`\/api\/sms\/\$\{restPath\}`, \{ cache: "no-store" \}\)\.catch\(\(\) => null\)/);
    expect(bodyOf(HOOK, "export function usePolled<T>(")).toMatch(/\.catch\(\(\) => null\)/);
  });

  // A poll that meets a rate limit and retries immediately is part of the
  // reason it is being limited.
  it("backs off when refused, and recovers when it stops being refused", () => {
    const body = bodyOf(HOOK, "export function usePolled<T>(");
    expect(body).toMatch(/wait = ok \? intervalMs : Math\.min\(wait \* 2, 10_000\)/);
    // and the loop is a self-scheduling timeout, not a fixed interval that
    // cannot slow down
    expect(body).not.toMatch(/setInterval\(/);
  });

  // A HIDDEN TAB DOES NOT POLL — nobody can see it, and its requests come out of
  // the same school budget the visible screens need. Both loops check, and both
  // catch up when the tab is shown again.
  it("neither the polled nor the live fallback loop polls a hidden tab", () => {
    for (const body of [bodyOf(HOOK, "export function usePolled<T>("), bodyOf(UI, "export function useLiveGame<T>(")]) {
      expect(body).toMatch(/document\.visibilityState === "hidden"/);
      expect(body).toMatch(/addEventListener\("visibilitychange"/);
      expect(body).toMatch(/removeEventListener\("visibilitychange"/);
    }
  });

  // THREE STATES. "Polling" said the same thing whether the polls were getting
  // through or being refused, and the second is precisely when a player needs
  // to know.
  it("the live indicator distinguishes polling from not updating", () => {
    const dot = bodyOf(UI, "export function LiveDot(");
    expect(dot).toMatch(/Not updating/);
    expect(dot).toMatch(/live \? "live" : stale \? "stale" : "polling"/);
  });

  // THE CLASSROOM GAMES ARE LIVE. They polled every 1.5 s, and a live quiz went
  // over the school's request budget at class size (the table above). Every one
  // follows /ws/watch now, and still says when its fallback has stopped getting
  // through — only when the socket is down too, or a refused BACKUP read would
  // tell a player whose screen is moving that it is frozen.
  it.each([
    ["QuizPlay", "quiz"], ["TypingPlay", "typing"], ["ChessPlay", "chess"], ["CheckersPlay", "checkers"], ["HangmanPlay", "hangman"],
  ])("%s is live, and says when it has stopped updating", (name, mode) => {
    const src = readFileSync(path.join(process.cwd(), `components/game/${name}.tsx`), "utf8");
    expect(src).toMatch(/refresh, stale, live \} = useLiveGame/);
    expect(src).toMatch(new RegExp(`mode: "${mode}"`));
    expect(src).toMatch(/stale && !live && \(/);
    expect(src).toMatch(/stopped updating/);
    expect(src).toMatch(/<LiveDot live=\{live\} stale=\{stale\}/);
  });

  it("no game play screen polls on a timer instead of the live socket", () => {
    const dir = path.join(process.cwd(), "components/game");
    const plays = readdirSync(dir).filter((f) => /Play\.tsx$|View\.tsx$/.test(f));
    expect(plays.length).toBeGreaterThanOrEqual(9);
    const polling = plays.filter((f) => /\busePolled\b/.test(readFileSync(path.join(dir, f), "utf8")));
    expect(polling).toEqual([]);
  });

  it.each(["DuelPlay", "RacePlay", "LeagueView", "UltimatePlay"])(
    "%s passes the stale state to its live indicator", (name) => {
      const src = readFileSync(path.join(process.cwd(), `components/game/${name}.tsx`), "utf8");
      expect(src).toMatch(/<LiveDot live=\{live\} stale=\{stale\}/);
    },
  );
});
