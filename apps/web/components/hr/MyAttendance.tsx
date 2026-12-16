"use client";

// =============================================================================
// MyAttendance — staff self-service: clock in with the gate code + my history
// =============================================================================
// The 6-digit code comes off the physical display at school (it rotates every
// 30 seconds), so clocking in proves presence. The server derives PRESENT/LATE
// and enforces the window — this form is display-only.
// =============================================================================

import type { Serialized, StaffAttendanceDto } from "@sms/types";
import { useFormat } from "@/components/shell/RegionProvider";
import * as React from "react";
import { useRegion } from "@/components/shell/RegionProvider";
import { todayIn } from "@/lib/format";
import { interpretApiError } from "@/lib/api-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

import { NumberInput } from "@/components/ui/number-input";
import { useOffline } from "@/components/offline/OfflineProvider";
import { serverNow } from "@/lib/offline/clock";
import { isNetworkFailure, newKey } from "@/lib/offline/outbox";
type Mark = Serialized<StaffAttendanceDto>;

const STATUS_VARIANT: Record<string, "default" | "secondary" | "destructive"> = {
  PRESENT: "default",
  LATE: "secondary",
  ABSENT: "destructive",
};

export function MyAttendance({ initial }: { initial: Mark[] }) {
  // Times follow the SCHOOL's clock, not the browser's.
  const { shortDate, timeOfDay } = useFormat();
  const [history, setHistory] = React.useState<Mark[]>(initial);
  const [code, setCode] = React.useState("");
  const [msg, setMsg] = React.useState<string | null>(null);
  const [err, setErr] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);

  const { timezone } = useRegion();
  const today = todayIn(timezone);
  const todayMark = history.find((m) => String(m.date).slice(0, 10) === today);
  const offline = useOffline();
  /** A clock-in saved on this device while offline — so the next control is Clock out. */
  const [pendingIn, setPendingIn] = React.useState(false);
  const [pendingOut, setPendingOut] = React.useState(false);

  async function punch(action: "clock-in" | "clock-out") {
    if (!code.trim()) return;
    setBusy(true);
    setErr(null);
    setMsg(null);
    // The moment the code was TYPED — the server checks it against the code
    // that was on the display then, which is why an offline clock-in is proof
    // of presence and not a claim. The key travels only with a QUEUED copy: a
    // clock-in is once per day already, and a repeated clock-out at the same
    // moment changes nothing.
    const key = newKey();
    const occurredAt = new Date(serverNow()).toISOString();
    let res: Response;
    try {
      res = await fetch(`/api/sms/hr/attendance/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code.trim() }),
      });
    } catch (e) {
      setBusy(false);
      if (offline && isNetworkFailure(e)) {
        await offline.save({
          id: key,
          path: `hr/attendance/${action}`,
          body: { code: code.trim(), occurredAt },
          label: action === "clock-in" ? "Clock in" : "Clock out",
        });
        setCode("");
        if (action === "clock-in") setPendingIn(true);
        else setPendingOut(true);
        setMsg(
          `No connection — your ${action === "clock-in" ? "clock-in" : "clock-out"} is saved on this device with the time you entered the code, and is sent automatically when the connection returns.`,
        );
      } else {
        setErr("Could not reach the school's system. Check the connection and try again.");
      }
      return;
    }
    const raw = await res.text();
    const data = raw ? JSON.parse(raw) : null;
    setBusy(false);
    if (res.ok) {
      setCode("");
      setMsg(
        action === "clock-in"
          ? `Clocked in — marked ${String((data as Mark).status).toLowerCase()}.`
          : "Clocked out — have a good evening.",
      );
      const h = await fetch(`/api/sms/hr/attendance/me`);
      if (h.ok) setHistory((await h.json()) as Mark[]);
    } else {
      const j = data as { message?: string } | null;
      setErr(interpretApiError(res.status, Array.isArray(j?.message) ? j.message.join(", ") : j?.message));
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">My attendance</CardTitle>
        <CardDescription>Enter the code on the school display to clock in, and again when you leave.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {/* THE DAY HAS TWO ENDS. This showed a status and stopped: once you had
            clocked in there was nothing more to do, because there was nothing
            more the system could record. */}
        {todayMark && (
          <p className="flex flex-wrap items-center gap-2 text-sm">
            Today: <Badge variant={STATUS_VARIANT[todayMark.status] ?? "secondary"}>{todayMark.status.toLowerCase()}</Badge>
            {todayMark.clockInAt && (
              <span className="text-xs text-muted-foreground">in {timeOfDay(todayMark.clockInAt)}</span>
            )}
            {todayMark.clockOutAt && (
              <span className="text-xs text-muted-foreground">· out {timeOfDay(todayMark.clockOutAt)}</span>
            )}
          </p>
        )}
        {/* Clocking OUT is offered only once there is something to close, and
            clocking IN only once per day — so the control on screen is always
            the one thing that can actually happen next. */}
        {!pendingOut && (!todayMark || (todayMark.clockInAt && !todayMark.clockOutAt)) && (
          <div className="flex items-end gap-2">
            <NumberInput
              className="w-36 font-mono tracking-widest"
              maxLength={6}
              placeholder="123456"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <Button
              size="sm"
              onClick={() => punch(todayMark || pendingIn ? "clock-out" : "clock-in")}
              disabled={busy || code.trim().length < 6}
            >
              {todayMark || pendingIn ? "Clock out" : "Clock in"}
            </Button>
          </div>
        )}

        {history.length > 0 && (
          <ul className="space-y-1 text-sm">
            {history.slice(0, 10).map((m) => (
              <li key={m.id} className="flex items-center gap-2">
                <span className="w-28 text-muted-foreground">
                  {shortDate(m.date)}
                </span>
                <Badge variant={STATUS_VARIANT[m.status] ?? "secondary"}>{m.status.toLowerCase()}</Badge>
                {m.clockInAt && (
                  <span className="text-xs text-muted-foreground">
                    {timeOfDay(m.clockInAt)}
                    {/* No recorded departure is a real state, not zero hours. */}
                    {m.clockOutAt ? `–${timeOfDay(m.clockOutAt)}` : " – no clock-out"}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
        {msg && <p className="text-sm text-emerald-600 dark:text-emerald-400">{msg}</p>}
        {err && <p className="text-sm text-destructive">{err}</p>}
      </CardContent>
    </Card>
  );
}
