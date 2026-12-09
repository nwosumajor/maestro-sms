// =============================================================================
// A send that asks for EMAIL says how many recipients email could not reach
// =============================================================================
// A recipient with no real mailbox on file — a generated sign-in ID and no
// email address saved on /account — gets the in-app row and nothing else. A
// meeting called for 120 families read "told 120" while 40 of them were never
// emailed, which is the shape this codebase calls silent partial success.
// `enqueueMany` now counts them with the SAME rule the delivery worker uses
// (`deliverableEmail`), so the number cannot disagree with what is sent.

import { NotificationService } from "../../src/notifications/notification.service";
import type { TenantContext, TenantTx } from "../../src/integrity/integrity.foundation";

const actor: TenantContext = { schoolId: "school-A", userId: "host" };

type Person = { email: string; contactEmail: string | null; loginEmailGenerated: boolean };

function harness(people: Record<string, Person>) {
  const tx = {
    user: {
      findFirst: jest.fn(({ where }: { where: { id: string } }) =>
        Promise.resolve(people[where.id] ? { ...people[where.id], locale: null, status: "ACTIVE" } : null),
      ),
      // Honours the `where` — a double that ignored it would count everybody
      // and pass against a service that stopped asking about these people.
      findMany: jest.fn(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve(where.id.in.filter((id) => people[id]).map((id) => people[id])),
      ),
    },
    notification: {
      create: jest.fn(({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: `n-${String(data.recipientId)}`, ...data })),
      createMany: jest.fn(({ data }: { data: unknown[] }) => Promise.resolve({ count: data.length })),
    },
    notificationDelivery: { create: jest.fn().mockResolvedValue({}) },
    notificationPreference: { findFirst: jest.fn().mockResolvedValue(null) },
  } as unknown as TenantTx;
  const db = { runAsTenant: <T>(_c: TenantContext, fn: (t: TenantTx) => Promise<T>) => fn(tx) };
  const regions = { forSchool: jest.fn().mockResolvedValue({ locale: "en-NG" }) };
  const svc = new NotificationService(
    db as never,
    { record: jest.fn().mockResolvedValue(undefined) } as never,
    { add: jest.fn().mockResolvedValue(undefined) } as never,
    undefined,
    undefined,
    regions as never,
  );
  return { svc };
}

const PEOPLE: Record<string, Person> = {
  // A real address saved on their account.
  withMail: { email: "ada.obi@maestro.com", contactEmail: "ada@gmail.com", loginEmailGenerated: true },
  // A generated sign-in ID and nothing else: in-app only.
  noMail: { email: "bola.ade@maestro.com", contactEmail: null, loginEmailGenerated: true },
  // Signs in with a real mailbox (e.g. hired through recruitment).
  realLogin: { email: "chidi@yahoo.com", contactEmail: null, loginEmailGenerated: false },
  // A founding sign-in ID with no mailbox beside it.
  founder: { email: "admin@maestro.school", contactEmail: null, loginEmailGenerated: true },
};

describe("a send that asks for EMAIL", () => {
  it("counts the recipients with no real mailbox on file", async () => {
    const { svc } = harness(PEOPLE);
    const r = await svc.enqueueMany(actor, Object.keys(PEOPLE), {
      type: "GENERIC",
      title: "A meeting has been called",
      body: "Parents' evening.",
      channels: ["EMAIL"],
    });
    expect(r.noEmail).toBe(2); // noMail + founder
  });

  it("reports zero when everybody can be emailed", async () => {
    const { svc } = harness(PEOPLE);
    const r = await svc.enqueueMany(actor, ["withMail", "realLogin"], {
      type: "GENERIC", title: "t", body: "b", channels: ["EMAIL"],
    });
    expect(r.noEmail).toBe(0);
  });

  it("does not claim anybody was missed when email was never asked for", async () => {
    // An in-app-only notice reaches everybody it was meant to reach.
    const { svc } = harness(PEOPLE);
    const r = await svc.enqueueMany(actor, ["noMail", "founder"], { type: "GENERIC", title: "t", body: "b" });
    expect(r.noEmail).toBe(0);
  });
});
