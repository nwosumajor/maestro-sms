// A calendar event with a video meeting: the link must be STORED, and must
// reach a reader only while the meeting is live.
//
// `createEvent` validated the provider + join link (https, per-provider host
// allowlist) and then left both out of the insert — from the day the field was
// added. The form sent them, the server answered 201, and every calendar
// meeting lost its link; the calendar page had no Join control to notice with.
// Found by lint (`link` assigned and never used), not by any test.
//
// Reading it back follows the meetings module's rule (`isMeetingJoinOpen`): the
// join URL is sent only inside the occurrence's join window, or to the event's
// creator, so a link is never handed out days ahead to everyone on the roll.

import { EventsService } from "../../src/communication/events.service";
import type { Principal, TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

const head: Principal = { schoolId: "A", userId: "head", roles: ["principal"], permissions: ["event.read", "event.write"] };
const teacher: Principal = { schoolId: "A", userId: "t1", roles: ["teacher"], permissions: ["event.read"] };

const ZOOM = "https://us02web.zoom.us/j/123456789";
const MIN = 60_000;
const now = Date.now();

type Row = Record<string, unknown> & { startsAt: Date };

function row(id: string, startsAt: Date, over: Partial<Row> = {}): Row {
  return {
    id, title: id, description: null, startsAt, endsAt: new Date(startsAt.getTime() + 60 * MIN),
    allDay: false, audience: "ALL", recurrence: "NONE", recurrenceDays: [], recurrenceUntil: null,
    provider: "ZOOM", joinUrl: ZOOM, createdById: "head", createdAt: new Date(), ...over,
  };
}

function makeService(rows: Row[]) {
  const created: Array<Record<string, unknown>> = [];
  const tx = {
    schoolEvent: {
      // Honours the one bound that matters here (`startsAt <= to`); every row
      // below is a non-recurring event inside the default window.
      findMany: jest.fn(async ({ where }: { where: { startsAt?: { lte?: Date } } }) =>
        rows.filter((r) => !where.startsAt?.lte || r.startsAt <= where.startsAt.lte)),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return { id: "new", ...data };
      }),
    },
  } as unknown as TenantTx;
  const svc = new EventsService(
    {
      runAsTenant: <T,>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx),
      runAsTenantReadOnly: <T,>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx),
    } as never,
    { record: jest.fn() } as never,
  );
  return { svc, created };
}

describe("a calendar meeting's video link", () => {
  it("is STORED on create — normalised, with its provider", async () => {
    const { svc, created } = makeService([]);
    await svc.createEvent(head, { title: "Staff meeting", startsAt: new Date(now + 86_400_000).toISOString(), provider: "ZOOM", joinUrl: ZOOM });
    expect(created).toHaveLength(1);
    expect(created[0].provider).toBe("ZOOM");
    expect(created[0].joinUrl).toBe(ZOOM);
  });

  it("is stored as nothing when the event has no meeting", async () => {
    const { svc, created } = makeService([]);
    await svc.createEvent(head, { title: "Sports day", startsAt: new Date(now + 86_400_000).toISOString() });
    expect(created[0].provider).toBeNull();
    expect(created[0].joinUrl).toBeNull();
  });

  it("reaches a reader while the meeting is live", async () => {
    const { svc } = makeService([row("live", new Date(now - 5 * MIN))]);
    const [e] = (await svc.listEvents(teacher)).items;
    expect(e.joinOpen).toBe(true);
    expect(e.joinUrl).toBe(ZOOM);
  });

  it("is NOT sent to a reader days ahead — only when it opens", async () => {
    const start = new Date(now + 3 * 86_400_000);
    const { svc } = makeService([row("later", start)]);
    const [e] = (await svc.listEvents(teacher)).items;
    expect(e.provider).toBe("ZOOM");
    expect(e.joinOpen).toBe(false);
    expect(e.joinUrl).toBeNull();
    expect(new Date(e.joinOpensAt as Date).getTime()).toBeLessThan(start.getTime());
  });

  it("is always shown to the event's creator, so they can check it", async () => {
    const { svc } = makeService([row("later", new Date(now + 3 * 86_400_000))]);
    const [e] = (await svc.listEvents(head)).items;
    expect(e.joinOpen).toBe(false);
    expect(e.joinUrl).toBe(ZOOM);
  });
});
