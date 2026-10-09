/**
 * The school day setting — resumption times and grace, on the school's clock.
 * Driven through the real SchoolDayService with a counting client.
 */
import { SchoolDayService } from "../../src/attendance/school-day.service";

function harness() {
  const updates: Array<Record<string, unknown>> = [];
  const audits: Array<{ action: string; metadata: unknown }> = [];
  let row = { pupilResumptionTime: null as string | null, staffResumptionTime: "08:00" as string | null, lateGraceMinutes: null as number | null };
  const privileged = {
    client: {
      school: {
        update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          updates.push(data);
          row = { ...row, ...data } as typeof row;
          return row;
        }),
      },
    },
  };
  const tenant = {
    runAsTenant: <T,>(_c: unknown, fn: (tx: unknown) => Promise<T>) => fn({}),
    runAsTenantReadOnly: <T,>(_c: unknown, fn: (tx: unknown) => Promise<T>) => fn({ school: { findFirst: async () => row } }),
  };
  const audit = { record: jest.fn(async (e: { action: string; metadata: unknown }) => void audits.push(e)) };
  const region = { forSchool: jest.fn(async () => ({ timezone: "America/Toronto" })) };
  return { svc: new SchoolDayService(privileged as never, tenant as never, audit as never, region as never), updates, audits };
}
const P = { schoolId: "S", userId: "principal", roles: ["principal"], permissions: [] } as never;

describe("the school day setting", () => {
  it("saves times and grace through the privileged client, audits it, and states the clock it is read on", async () => {
    const h = harness();
    const out = await h.svc.set(P, { pupilResumptionTime: "07:45", staffResumptionTime: "07:30", lateGraceMinutes: 5 });
    expect(h.updates).toEqual([{ pupilResumptionTime: "07:45", staffResumptionTime: "07:30", lateGraceMinutes: 5 }]);
    expect(h.audits[0]).toMatchObject({ action: "attendance.school_day.set" });
    expect(out).toMatchObject({ pupilResumptionTime: "07:45", effective: { staffResumptionTime: "07:30", graceMinutes: 5 }, timezone: "America/Toronto" });
  });

  it("an empty time CLEARS it; an omitted one is left alone", async () => {
    const h = harness();
    await h.svc.set(P, { pupilResumptionTime: "" });
    expect(h.updates[0]).toEqual({ pupilResumptionTime: null });
  });

  it("refuses a time that is not HH:MM, and a grace outside 0–120 — before anything is written", async () => {
    const h = harness();
    await expect(h.svc.set(P, { pupilResumptionTime: "7:45" })).rejects.toThrow(/24-hour time/);
    await expect(h.svc.set(P, { staffResumptionTime: "25:00" })).rejects.toThrow(/24-hour time/);
    await expect(h.svc.set(P, { lateGraceMinutes: 121 })).rejects.toThrow(/0 to 120/);
    await expect(h.svc.set(P, { lateGraceMinutes: -1 })).rejects.toThrow(/0 to 120/);
    expect(h.updates).toEqual([]);
  });

  it("unset grace reads as the default of 10", async () => {
    const h = harness();
    expect((await h.svc.get(P)).effective.graceMinutes).toBe(10);
  });
});
