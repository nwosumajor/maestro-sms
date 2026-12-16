// An action saved on a device with no connection reaches the server later. It
// must be decided AT THE MOMENT IT HAPPENED — the day it files against, late or
// on time, and (for a clock-in) the code that was on the display then — and the
// moment it claims must be bounded, because the device is the one claiming it.
const SECRET = { value: "" };
jest.mock("../../src/foundation/field-crypto", () => ({
  ...jest.requireActual("../../src/foundation/field-crypto"),
  decryptField: () => SECRET.value,
}));
import { BadRequestException, ConflictException } from "@nestjs/common";
import { schoolToday } from "@sms/types";
import { generateSecret, totp } from "../../src/auth/totp";
import { OFFLINE_MAX_AGE_DAYS, resolveOccurredAt } from "../../src/common/occurred-at";
import { StaffAttendanceService } from "../../src/hr/attendance.service";
import { MemberScanService } from "../../src/certificate/member-scan.service";

const SCHOOL = "11111111-1111-1111-1111-111111111111";
const HOUR = 3600_000;

describe("the moment an offline action claims is bounded", () => {
  it("no claim is now, and online", () => {
    const now = new Date();
    expect(resolveOccurredAt(undefined, now)).toEqual({ at: now, offline: false });
  });
  it("a claim inside the window is taken, and marked offline", () => {
    const now = new Date();
    const at = new Date(now.getTime() - 2 * HOUR);
    expect(resolveOccurredAt(at.toISOString(), now)).toEqual({ at, offline: true });
  });
  it("the future is refused (beyond a few minutes of drift), naming the device clock", () => {
    const now = new Date();
    expect(() => resolveOccurredAt(new Date(now.getTime() + 10 * 60_000).toISOString(), now)).toThrow(/device's date and time/);
    expect(() => resolveOccurredAt(new Date(now.getTime() + 60_000).toISOString(), now)).not.toThrow();
  });
  it("a moment stated ONLINE (seconds old) is not reported as offline — only a real delay is", () => {
    const now = new Date();
    expect(resolveOccurredAt(new Date(now.getTime() - 5_000).toISOString(), now).offline).toBe(false);
    expect(resolveOccurredAt(new Date(now.getTime() - 10 * 60_000).toISOString(), now).offline).toBe(true);
  });

  it("older than the direct-correction window is refused, and names the way out", () => {
    const now = new Date();
    const old = new Date(now.getTime() - (OFFLINE_MAX_AGE_DAYS + 1) * 24 * HOUR);
    expect(() => resolveOccurredAt(old.toISOString(), now)).toThrow(BadRequestException);
    expect(() => resolveOccurredAt(old.toISOString(), now)).toThrow(/correction/);
  });
});

describe("a clock-in recorded offline", () => {
  const build = (existing: Record<string, unknown> | null = null) => {
    SECRET.value = generateSecret();
    const events: Array<{ at: Date; date: Date }> = [];
    const created: Array<Record<string, unknown>> = [];
    const updated: Array<Record<string, unknown>> = [];
    const record = jest.fn(async () => undefined);
    const tx = {
      attendanceKiosk: { findFirst: async () => ({ enabled: true, secretEnc: "x", windowStart: "00:00", windowEnd: "23:59", allowedIps: "" }) },
      auditLog: { count: async () => 0 },
      employee: { findFirst: async () => ({ id: "e1" }) },
      staffAttendance: {
        findFirst: async () => existing,
        create: async ({ data }: { data: Record<string, unknown> }) => (created.push(data), { id: "new", ...data }),
        update: async ({ data }: { data: Record<string, unknown> }) => (updated.push(data), { id: "old", ...existing, ...data }),
      },
    };
    const svc = Object.assign(Object.create(StaffAttendanceService.prototype), {
      db: { runAsTenant: async (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) },
      audit: { record },
      region: { inTx: async () => ({ timezone: "Africa/Lagos" }) },
      staffLateRule: async () => ({ time: "08:00", grace: 0 }),
      recordEvent: async (_t: unknown, e: { at: Date; date: Date }) => (events.push(e), { clockInAt: e.at, clockOutAt: null }),
      toDto: (r: unknown) => r,
    }) as StaffAttendanceService;
    return { svc, events, created, updated, record };
  };
  const P = { schoolId: SCHOOL, userId: "u1", roles: ["teacher"], permissions: [] } as never;

  it("is checked against the code on the display AT ITS TIME, and filed at that time and day", async () => {
    const { svc, events, created, record } = build();
    const at = new Date(Date.now() - 3 * HOUR);
    await svc.clockIn(P, totp(SECRET.value, at.getTime(), 30), "41.58.0.1", at.toISOString());
    expect(events[0]!.at).toEqual(at);
    expect(events[0]!.date).toEqual(schoolToday("Africa/Lagos", at));
    expect(created[0]).toMatchObject({ date: schoolToday("Africa/Lagos", at), source: "SELF_KIOSK", ip: null });
    const meta = (record.mock.calls.at(-1) as unknown[])[0] as { metadata: Record<string, unknown> };
    expect(meta.metadata).toMatchObject({ offline: true, occurredAt: at.toISOString() });
  });

  it("a CURRENT code cannot claim an earlier time — it was not on the display then", async () => {
    const { svc, created } = build();
    const at = new Date(Date.now() - 3 * HOUR);
    await expect(svc.clockIn(P, totp(SECRET.value, Date.now(), 30), null, at.toISOString())).rejects.toBeInstanceOf(ConflictException);
    expect(created).toHaveLength(0);
  });

  it("replaces the evening sweep's 'no clock-in' absence rather than being swallowed by it", async () => {
    const { svc, updated, created } = build({ id: "old", source: "SYSTEM", status: "ABSENT", clockInAt: null, note: "No clock-in recorded" });
    const at = new Date(Date.now() - 2 * HOUR);
    await svc.clockIn(P, totp(SECRET.value, at.getTime(), 30), null, at.toISOString());
    expect(created).toHaveLength(0);
    expect(updated[0]).toMatchObject({ source: "SELF_KIOSK", note: null, clockInAt: at });
  });

  it("a record a PERSON wrote stands", async () => {
    const { svc, updated, created } = build({ id: "old", source: "MANUAL", status: "ABSENT", clockInAt: null });
    const at = new Date(Date.now() - 2 * HOUR);
    await svc.clockIn(P, totp(SECRET.value, at.getTime(), 30), null, at.toISOString());
    expect(created).toHaveLength(0);
    expect(updated).toHaveLength(0);
  });
});

describe("a gate scan recorded offline", () => {
  it("is logged at its own time and marks the register of the day it HAPPENED", async () => {
    const scanEventCreate = jest.fn(async () => ({ id: "se" }));
    const execRaw = jest.fn(async () => 1);
    const tx = {
      user: { findFirst: async () => ({ id: "stu", uniqueId: "SMS-1", name: "Ada", status: "ACTIVE", roles: [{ role: { name: "student" } }], studentProfile: null }) },
      enrollment: { findFirst: async () => ({ classId: "c1", class: { name: "JSS1" } }) },
      // No earlier copy of this scan: it is written.
      scanEvent: { create: scanEventCreate, findFirst: async () => null },
      school: { findFirst: async () => ({ pupilResumptionTime: null, lateGraceMinutes: null }) },
      attendanceSession: { upsert: jest.fn(async () => ({ id: "sess" })) },
      schoolHoliday: { findFirst: async () => null },
      term: { findFirst: async () => null },
      $executeRaw: execRaw,
    };
    const svc = new MemberScanService(
      { runAsTenant: (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) } as never,
      { record: jest.fn(async () => undefined) } as never,
      { inTx: async () => ({ timezone: "Africa/Lagos" }) } as never,
    );
    const at = new Date(Date.now() - 26 * HOUR); // yesterday, in Lagos
    await svc.record({ schoolId: SCHOOL, userId: "desk" } as never, "SMS-1", "CHECK_IN", null, at.toISOString());
    expect((scanEventCreate.mock.calls[0] as unknown as [{ data: { createdAt: Date } }])[0].data.createdAt).toEqual(at);
    const session = (tx.attendanceSession.upsert.mock.calls[0] as unknown as [{ where: { classId_date: { date: Date } } }])[0];
    expect(session.where.classId_date.date).toEqual(schoolToday("Africa/Lagos", at));
    // ...and the arrival time on the register is the scan's, not the sync's.
    expect((execRaw.mock.calls[0] as unknown[]).some((v) => v instanceof Date && v.getTime() === at.getTime())).toBe(true);
  });

  it("the SAME scan arriving twice (a lost reply, resent) is answered, not written again", async () => {
    const at = new Date(Date.now() - 60 * 60_000);
    const scanEventCreate = jest.fn(async () => ({ id: "se" }));
    const find = jest.fn(async () => ({ id: "already" }));
    const tx = {
      user: { findFirst: async () => ({ id: "stu", uniqueId: "SMS-1", name: "Ada", status: "ACTIVE", roles: [{ role: { name: "student" } }], studentProfile: null }) },
      enrollment: { findFirst: async () => ({ classId: "c1", class: { name: "JSS1" } }) },
      scanEvent: { create: scanEventCreate, findFirst: find },
    };
    const svc = new MemberScanService(
      { runAsTenant: (_c: unknown, fn: (t: unknown) => unknown) => fn(tx) } as never,
      { record: jest.fn(async () => undefined) } as never,
      { inTx: async () => ({ timezone: "Africa/Lagos" }) } as never,
    );
    const out = await svc.record({ schoolId: SCHOOL, userId: "desk" } as never, "SMS-1", "CHECK_IN", null, at.toISOString());
    expect(scanEventCreate).not.toHaveBeenCalled();
    expect(out.attendanceNote).toMatch(/Already recorded/);
    // The lookup is an EQUALITY on the instant — what keeps it cheap in year ten.
    expect((find.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where).toMatchObject({ createdAt: at, memberId: "stu", scannedById: "desk", purpose: "CHECK_IN" });
  });
});
