// =============================================================================
// A calendar event can be CORRECTED and REMOVED — by whoever added it, or by
// the school's leadership, and by nobody else holding `event.write`
// =============================================================================
// The calendar had a create and no edit: a typo in a date stayed until somebody
// deleted the event through an API no screen called, and re-entered it. And the
// delete it did have asked only for `event.write`, which every TEACHER holds,
// so any teacher could remove the principal's speech day. One rule
// (`mayChangeEvent`) now guards both doors.

import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { EventsService, mayChangeEvent } from "../../src/communication/events.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

const P = (userId: string, roles: string[]): Principal =>
  ({ schoolId: "A", userId, roles, permissions: ["event.read", "event.write"] }) as unknown as Principal;
const head = P("head", ["principal"]);
const author = P("t1", ["teacher"]);
const colleague = P("t2", ["teacher"]);
const parent = P("par", ["parent"]);

const ZOOM = "https://us02web.zoom.us/j/123456789";
const DAY = 86_400_000;
const at = (d: number) => new Date(Date.UTC(2027, 0, 10) + d * DAY).toISOString();

type Row = Record<string, unknown> & { id: string; createdById: string; audience: string };

function harness(rows: Row[]) {
  const audit: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
  const tx = {
    schoolEvent: {
      // Honours `id` AND `audience`: a double that ignored the audience filter
      // would let a parent reach a staff-only event and the test would pass.
      findFirst: jest.fn(async ({ where }: { where: { id: string; audience?: string } }) =>
        rows.find((r) => r.id === where.id && (!where.audience || r.audience === where.audience)) ?? null),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const r = rows.find((x) => x.id === where.id)!;
        Object.assign(r, data);
        return { ...r };
      }),
      delete: jest.fn(async ({ where }: { where: { id: string } }) => {
        rows.splice(rows.findIndex((x) => x.id === where.id), 1);
      }),
    },
  } as unknown as TenantTx;
  const svc = new EventsService(
    { runAsTenant: <T,>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx) } as never,
    { record: async (e: { action: string; metadata?: Record<string, unknown> }) => { audit.push(e); } } as never,
  );
  return { svc, rows, audit };
}

const event = (over: Partial<Row> = {}): Row => ({
  id: "e1", title: "Sports day", startsAt: new Date(at(0)), createdById: "t1", audience: "ALL",
  provider: "ZOOM", joinUrl: ZOOM, ...over,
});

describe("who may change an event", () => {
  it("is its creator or the school's leadership — not every event.write holder", () => {
    expect(mayChangeEvent(author, "t1")).toBe(true);
    expect(mayChangeEvent(head, "t1")).toBe(true);
    expect(mayChangeEvent(P("ja", ["junior_admin"]), "t1")).toBe(true);
    expect(mayChangeEvent(colleague, "t1")).toBe(false);
  });

  it("refuses a colleague on BOTH doors, and says whose it is to change", async () => {
    const h = harness([event()]);
    await expect(h.svc.updateEvent(colleague, "e1", { title: "x", startsAt: at(1) })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(h.svc.deleteEvent(colleague, "e1")).rejects.toThrow(/person who added this event/);
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].title).toBe("Sports day");
  });

  it("answers a family member 404 for a staff-only event, as for an unknown one", async () => {
    const h = harness([event({ audience: "STAFF", createdById: "par" })]);
    await expect(h.svc.deleteEvent(parent, "e1")).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe("correcting an event", () => {
  it("saves the correction and records who made it", async () => {
    const h = harness([event()]);
    await h.svc.updateEvent(head, "e1", { title: "Inter-house sports", startsAt: at(2), allDay: true });
    expect(h.rows[0]).toMatchObject({ title: "Inter-house sports", allDay: true, startsAt: new Date(at(2)) });
    expect(h.audit).toEqual([expect.objectContaining({ action: "event.update", metadata: { byCreator: false } })]);
  });

  it("keeps a video link the editor was never shown, and clears it only when asked", async () => {
    const h = harness([event()]);
    await h.svc.updateEvent(head, "e1", { title: "Sports day", startsAt: at(1) });
    expect(h.rows[0].joinUrl).toBe(ZOOM);
    await h.svc.updateEvent(head, "e1", { title: "Sports day", startsAt: at(1), provider: null, joinUrl: null });
    expect(h.rows[0].joinUrl).toBeNull();
    expect(h.rows[0].provider).toBeNull();
  });

  it("refuses an end before the start, on the edit AND on the create", async () => {
    const h = harness([event()]);
    const bad = { title: "x", startsAt: at(3), endsAt: at(1) };
    await expect(h.svc.updateEvent(author, "e1", bad)).rejects.toBeInstanceOf(BadRequestException);
    await expect(h.svc.createEvent(author, bad)).rejects.toThrow(/ends before it starts/);
    await expect(
      h.svc.updateEvent(author, "e1", { title: "x", startsAt: at(3), recurrence: "WEEKLY", recurrenceUntil: at(1) }),
    ).rejects.toThrow(/repeat end date/);
  });
});

describe("removing an event", () => {
  it("deletes it and keeps what it WAS in the audit trail", async () => {
    const h = harness([event()]);
    await h.svc.deleteEvent(author, "e1");
    expect(h.rows).toHaveLength(0);
    expect(h.audit[0]).toMatchObject({
      action: "event.delete",
      metadata: { title: "Sports day", startsAt: new Date(at(0)), byCreator: true },
    });
  });
});
