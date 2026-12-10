// =============================================================================
// A pupil's receipt must never be mailed to their generated sign-in ID
// =============================================================================
// Found on the live platform during the first parent payment: the receipt
// was sent to the parent (correctly, at their real address) AND to the pupil —
// at `ayodele.babalola@firstschool.com`, the pupil's GENERATED sign-in ID, on a
// domain nobody here owns. The delivery row read SENT.
//
// The rule was right (`deliverableEmail` refuses a generated login) and the
// worker called it — with a recipient read by
//     select: { email, contactEmail, phone, status }
// which left out `loginEmailGenerated`, so the flag arrived as `undefined`,
// read as "not generated", and the sign-in ID became the mailbox.
//
// The existing tests could not see it: their database double returned EVERY
// field whatever the query selected. This one honours `select`, so it fails
// against the old query. The type system now closes it too — the flag is a
// REQUIRED parameter of `deliverableEmail`, so a query that forgets it does not
// compile.
// =============================================================================

import { NotificationService } from "../../src/notifications/notification.service";
import type { TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

type Row = Record<string, unknown>;

/** Return ONLY the columns the query selected — what Postgres does. */
function pick(row: Row, select?: Record<string, boolean>): Row {
  if (!select) return { ...row };
  return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
}

function harness(person: Row) {
  const delivered: Array<{ channel: string; target: string }> = [];
  const updates: Array<{ id: string; data: Row }> = [];
  const tx = {
    notification: { findFirst: async () => ({ id: "n1", recipientId: "u1", title: "Payment receipt", body: "Paid", data: null }) },
    user: { findFirst: async ({ select }: { select?: Record<string, boolean> }) => pick({ id: "u1", ...person }, select) },
    notificationDelivery: {
      findMany: async () => [{ id: "d1", channel: "EMAIL", status: "PENDING" }],
      update: async ({ where, data }: { where: { id: string }; data: Row }) => {
        updates.push({ id: where.id, data });
        return {};
      },
      count: async () => 0,
    },
  };
  const db = { runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx as unknown as TenantTx) };
  const channels = {
    deliver: async (m: { channel: string; target: string }) => {
      delivered.push({ channel: m.channel, target: m.target });
      return { ok: true };
    },
  };
  const svc = new NotificationService(db as never, { record: async () => undefined } as never, { add: async () => undefined } as never, channels as never);
  return { svc, delivered, updates };
}

const job = { schoolId: "s1", userId: "u1", notificationId: "n1" };

describe("delivering an EMAIL notification", () => {
  it("never sends to a pupil's generated sign-in ID — it records why nothing went", async () => {
    const h = harness({
      email: "ayodele.babalola@firstschool.com", contactEmail: null, loginEmailGenerated: true, phone: null, status: "ACTIVE",
    });
    const r = await h.svc.runDeliveries(job);
    expect(h.delivered).toEqual([]);
    expect(r).toEqual({ sent: 0, failed: 1 });
    expect(h.updates).toContainEqual({ id: "d1", data: { status: "FAILED", error: "no target for EMAIL" } });
  });

  it("sends to the real address on file instead of the sign-in ID", async () => {
    const h = harness({
      email: "ayodele.babajide@firstschool.com", contactEmail: "parent@gmail.com", loginEmailGenerated: true, phone: null, status: "ACTIVE",
    });
    await h.svc.runDeliveries(job);
    expect(h.delivered).toEqual([{ channel: "EMAIL", target: "parent@gmail.com" }]);
  });

  it("still mails a legacy account whose sign-in ID IS its mailbox", async () => {
    const h = harness({ email: "head@gmail.com", contactEmail: null, loginEmailGenerated: false, phone: null, status: "ACTIVE" });
    await h.svc.runDeliveries(job);
    expect(h.delivered).toEqual([{ channel: "EMAIL", target: "head@gmail.com" }]);
  });
});
