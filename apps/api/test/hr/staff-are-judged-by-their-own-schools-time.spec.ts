/**
 * STAFF ARE JUDGED BY THEIR OWN SCHOOL'S RESUMPTION TIME.
 *
 * `school` is a GLOBAL table — row security does not confine it to the tenant —
 * so `tx.school.findFirst()` with no `where` returns whichever school comes
 * first. The staff late rule was written that way, and every school's staff
 * would have been judged by one school's time. No unit test saw it: each double
 * answered "the school" whatever was asked. The live walkthrough caught it (a
 * principal set 07:30 and the kiosk still said 08:00).
 *
 * The double here holds TWO schools and answers by the `where` it is given —
 * and without one it returns the FIRST, exactly as Postgres would.
 */
import { StaffAttendanceService } from "../../src/hr/attendance.service";

const SCHOOLS = [
  { id: "school-first", staffResumptionTime: "06:00", lateGraceMinutes: 0 },
  { id: "school-mine", staffResumptionTime: "07:30", lateGraceMinutes: 5 },
];

function service() {
  const tx = {
    attendanceKiosk: { findFirst: jest.fn(async () => ({ enabled: true, allowedIps: null, windowStart: "06:00", windowEnd: "10:00", lateAfter: "06:00" })) },
    school: {
      findFirst: jest.fn(async (args: { where?: { id?: string } } = {}) => {
        const id = args.where?.id;
        return id ? SCHOOLS.find((s) => s.id === id) ?? null : SCHOOLS[0];
      }),
    },
  };
  const db = { runAsTenant: <T,>(_c: unknown, fn: (t: unknown) => Promise<T>) => fn(tx) };
  return new StaffAttendanceService(db as never, { record: jest.fn() } as never, {} as never, {} as never, { onFinalized: () => undefined } as never);
}

describe("staff are judged by their own school's resumption time", () => {
  it("the kiosk reports THIS school's staff resumption, not the first school's", async () => {
    const cfg = await service().kioskConfig({ schoolId: "school-mine", userId: "hr", roles: [], permissions: [] } as never);
    expect(cfg.lateAfter).toBe("07:30");
  });
});
