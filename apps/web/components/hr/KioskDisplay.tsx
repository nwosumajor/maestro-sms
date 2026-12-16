"use client";

import * as React from "react";
import type { KioskCodeScheduleDto } from "@sms/types";
import { learnServerClock, serverNow } from "@/lib/offline/clock";

const KIOSK_STEP_MS = 30_000;
/** The offline schedule is refreshed this often while connected. */
const SCHEDULE_REFRESH_MS = 30 * 60_000;

/** The code for `at` from a schedule fetched earlier, or null past its end. */
export function codeFromSchedule(s: KioskCodeScheduleDto, at: number): { code: string; until: number } | null {
  const i = Math.floor((at - s.fromMs) / (s.stepSeconds * 1000));
  if (i < 0 || i >= s.codes.length) return null;
  return { code: s.codes[i]!, until: s.fromMs + (i + 1) * s.stepSeconds * 1000 };
}

/**
 * The rotating clock-in code, full-screen, for an unattended display.
 *
 * The countdown is what removes a stale code, NOT a failed fetch: a device that
 * slept, a throttled tab and a refused request all end the same way — the number
 * on the glass is past its window — and only its own clock catches all three.
 * This mirrors the logic already proven on the admin panel rather than inventing
 * a second rule, because two screens disagreeing about which code is live is the
 * whole failure.
 */
export function KioskDisplay({ schoolName }: { schoolName: string }) {
  const [code, setCode] = React.useState<{ code: string; until: number } | null>(null);
  const [offline, setOffline] = React.useState(false);
  const [nowMs, setNowMs] = React.useState(() => Date.now());
  // THE NEXT HOURS OF CODES, held in MEMORY only (never stored on the device),
  // so a school-wide outage does not stop staff clocking in: each code is still
  // only worth anything during its own 30 seconds — the server checks a
  // clock-in against the moment it claims.
  const schedule = React.useRef<{ s: KioskCodeScheduleDto; fetchedAt: number } | null>(null);

  React.useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const fromSchedule = () => {
      const c = schedule.current ? codeFromSchedule(schedule.current.s, serverNow()) : null;
      // `until` is on THIS device's clock, which the countdown below uses.
      if (c) setCode({ code: c.code, until: c.until - (serverNow() - Date.now()) });
      return Boolean(c);
    };
    const tick = async () => {
      try {
        if (!schedule.current || Date.now() - schedule.current.fetchedAt > SCHEDULE_REFRESH_MS) {
          const s = await fetch("/api/sms/hr/attendance/kiosk/codes", { cache: "no-store" });
          if (s.ok) {
            learnServerClock(s);
            schedule.current = { s: (await s.json()) as KioskCodeScheduleDto, fetchedAt: Date.now() };
          }
        }
        const r = await fetch("/api/sms/hr/attendance/kiosk/code", { cache: "no-store" });
        if (!alive) return;
        if (r.ok) {
          learnServerClock(r);
          const c = (await r.json()) as { code: string; secondsRemaining: number };
          setCode({ code: c.code, until: Date.now() + c.secondsRemaining * 1000 });
          setOffline(false);
        } else {
          setOffline(true);
        }
      } catch {
        // A failed refresh does NOT blank the code — the one on screen is valid
        // until its own window runs out, and blanking it would send a queue of
        // staff to the office over a dropped packet. With a schedule in hand
        // the display carries on with the NEXT code, on the server's clock.
        if (alive) {
          setOffline(true);
          fromSchedule();
        }
      }
      if (alive) timer = setTimeout(tick, 5000);
    };
    void tick();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []);

  React.useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 500);
    return () => clearInterval(id);
  }, []);

  // ±1 step, matching `verifyTotp(secret, code, 1, …)` on the server: a code read
  // at the very end of its window is still accepted for one more step, so showing
  // it for that step is correct rather than generous.
  const expiresAt = code ? code.until + KIOSK_STEP_MS : 0;
  const live = Boolean(code) && nowMs < expiresAt;
  const secondsLeft = live ? Math.max(0, Math.ceil((expiresAt - nowMs) / 1000)) : 0;

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-background p-8 text-center">
      <p className="text-lg text-muted-foreground">{schoolName}</p>
      <h1 className="text-2xl font-medium">Staff clock-in</h1>
      {live && code ? (
        <>
          <p className="font-mono text-[16vw] leading-none tracking-[0.15em] tabular-nums sm:text-[12rem]">
            {code.code}
          </p>
          <p className="text-muted-foreground" aria-live="polite">
            Changes in {secondsLeft}s
          </p>
          {offline && (
            <p className="max-w-md text-sm text-amber-600 dark:text-amber-400">
              This display has no connection, and is showing codes it fetched earlier. Clock in as usual — your device sends it when it
              can, with the time you entered the code.
            </p>
          )}
        </>
      ) : (
        // SAYS WHICH. "No code" reads as a broken screen; the two causes need
        // different people — one is the kiosk being switched off, the other is
        // this device's connection.
        <p className="max-w-md text-xl text-muted-foreground">
          {offline
            ? "Cannot reach the school system, and this display has no codes saved for now — check its connection."
            : "Clock-in is not open. Ask the office to enable the kiosk."}
        </p>
      )}
      <p className="max-w-md text-sm text-muted-foreground">
        Enter this code on your own device, under Leave → My attendance, to clock in or out.
      </p>
    </main>
  );
}
