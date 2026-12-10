// =============================================================================
// A password-reset link must go to a MAILBOX, never to a login identifier
// =============================================================================
// Security finding F1 (Claude Security scan 2026-10-14, HIGH). The reset worker
// mailed the link to the string the requester TYPED. For a generated login
// (`adams.james@<slug>.com`) or a platform-minted founding admin
// (`admin@<slug>.school`) that is a domain the platform does not own — whoever
// registers it receives a working reset link for every such account. A reset
// link IS the account.
//
// Rule (`passwordResetAddress` in @sms/types, one definition):
//   * a login that is a real mailbox gets the link there, as before;
//   * a login that is NOT a mailbox (flagged, or EXACTLY a minted founding id)
//     may use contactEmail instead — unless that is the same string or itself
//     minted (the contactEmail backfill copied email into it);
//   * otherwise nothing is sent.
// Exact match, never domain: a school may genuinely own the domain its slug
// spells, and refusing every address on it locked real mailboxes out.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "test-secret-for-reset-spec-0123456789abcdef";

const lookup: { rows: Array<Record<string, unknown>> } = { rows: [] };

jest.mock("@sms/db", () => {
  const actual = jest.requireActual("@sms/db");
  return {
    ...actual,
    prisma: { $queryRaw: async () => lookup.rows },
  };
});
jest.mock("../../src/common/public-url", () => ({ publicWebUrl: () => "https://app.example.test" }));

import { passwordResetAddress, isPlatformMintedLogin } from "@sms/types";
import { PublicService } from "../../src/public/public.service";

describe("passwordResetAddress", () => {
  const slug = "maestro";

  it("sends a legacy real mailbox the link at the login, as before", () => {
    expect(passwordResetAddress({ email: "ada@gmail.com", contactEmail: "ada@gmail.com", loginEmailGenerated: false }, slug)).toBe("ada@gmail.com");
  });

  it("does NOT redirect a real mailbox's reset to a different contactEmail", () => {
    // A reset goes where the account owner signs in; contactEmail is set by staff.
    expect(passwordResetAddress({ email: "ada@gmail.com", contactEmail: "other@x.test", loginEmailGenerated: false }, slug)).toBe("ada@gmail.com");
  });

  it("never mails a generated login; uses the real contactEmail instead", () => {
    const u = { email: "adams.james@maestro.com", contactEmail: "adams@gmail.com", loginEmailGenerated: true };
    expect(passwordResetAddress(u, slug)).toBe("adams@gmail.com");
  });

  it("sends nothing for a generated login with no contact address", () => {
    expect(passwordResetAddress({ email: "adams.james@maestro.com", loginEmailGenerated: true }, slug)).toBeNull();
    expect(
      passwordResetAddress({ email: "adams.james@maestro.com", contactEmail: "  ", loginEmailGenerated: true }, slug),
    ).toBeNull();
  });

  it("treats an UNFLAGGED platform-minted founding login as not a mailbox", () => {
    expect(passwordResetAddress({ email: "admin@maestro.school", loginEmailGenerated: false }, slug)).toBeNull();
    expect(passwordResetAddress({ email: "Principal@Maestro.School", loginEmailGenerated: false }, slug)).toBeNull();
    expect(passwordResetAddress({ email: "admin@maestro.school", contactEmail: "head@gmail.com", loginEmailGenerated: false }, slug)).toBe(
      "head@gmail.com",
    );
  });

  it("refuses a contactEmail that is the login itself or another minted id (the backfill)", () => {
    expect(passwordResetAddress({ email: "admin@maestro.school", contactEmail: "ADMIN@maestro.school", loginEmailGenerated: false }, slug)).toBeNull();
    expect(
      passwordResetAddress({ email: "admin@maestro.school", contactEmail: "principal@maestro.school", loginEmailGenerated: false }, slug),
    ).toBeNull();
    expect(
      passwordResetAddress(
        { email: "a.b@maestro.com", contactEmail: "a.b@maestro.com", loginEmailGenerated: true },
        slug,
      ),
    ).toBeNull();
  });

  it("does not refuse a real mailbox merely for sharing the school's domain", () => {
    // Exact match only — `bursar@maestro.school` is not something we minted.
    expect(isPlatformMintedLogin("bursar@maestro.school", slug)).toBe(false);
    expect(passwordResetAddress({ email: "bursar@maestro.school", loginEmailGenerated: false }, slug)).toBe("bursar@maestro.school");
    // Another school's minted id is not THIS school's.
    expect(passwordResetAddress({ email: "admin@other.school", loginEmailGenerated: false }, slug)).toBe("admin@other.school");
  });
});

describe("the reset worker sends to the resolved address, never the typed one", () => {
  function build(user: Record<string, unknown> | null, school = { slug: "maestro", status: "ACTIVE" }) {
    const sent: string[] = [];
    const tx = {
      user: { findFirst: async () => user },
      school: { findFirst: async () => school },
      auditLog: { create: async () => ({}) },
    };
    const db = { runAsTenant: async (_ctx: unknown, fn: (t: unknown) => unknown) => fn(tx) };
    const audit = { record: async () => undefined, log: async () => undefined, write: async () => undefined };
    const email = { send: jest.fn(async (to: string) => void sent.push(to)) };
    const svc = new PublicService(db as never, audit as never, {} as never, email as never, {} as never);
    return { svc, sent };
  }
  const deliver = (svc: PublicService, typed: string) =>
    (svc as unknown as { deliverPasswordReset(e: string): Promise<void> }).deliverPasswordReset(typed);

  beforeEach(() => {
    lookup.rows = [{ id: "u1", school_id: "s1", status: "ACTIVE", name: "Ada" }];
  });

  it("mails a founding admin's real contact address, not admin@<slug>.school", async () => {
    const { svc, sent } = build({
      passwordChangedAt: null,
      email: "admin@maestro.school",
      contactEmail: "head@gmail.com",
      loginEmailGenerated: false,
    });
    await deliver(svc, "admin@maestro.school");
    expect(sent).toEqual(["head@gmail.com"]);
  });

  it("sends nothing when the only address is the minted login", async () => {
    const { svc, sent } = build({
      passwordChangedAt: null,
      email: "admin@maestro.school",
      contactEmail: "admin@maestro.school",
      loginEmailGenerated: false,
    });
    await deliver(svc, "admin@maestro.school");
    expect(sent).toEqual([]);
  });

  it("sends nothing for a generated pupil-style login with no contact", async () => {
    const { svc, sent } = build({
      passwordChangedAt: null,
      email: "adams.james@maestro.com",
      contactEmail: null,
      loginEmailGenerated: true,
    });
    await deliver(svc, "adams.james@maestro.com");
    expect(sent).toEqual([]);
  });

  it("a real mailbox still gets the link at its own login", async () => {
    const { svc, sent } = build({
      passwordChangedAt: null,
      email: "ada@gmail.com",
      contactEmail: "ada@gmail.com",
      loginEmailGenerated: false,
    });
    await deliver(svc, "ada@gmail.com");
    expect(sent).toEqual(["ada@gmail.com"]);
  });

  it("still sends nothing for an inactive or unknown account", async () => {
    lookup.rows = [{ id: "u1", school_id: "s1", status: "DISABLED", name: "Ada" }];
    const a = build({ passwordChangedAt: null, email: "ada@gmail.com" });
    await deliver(a.svc, "ada@gmail.com");
    lookup.rows = [];
    const b = build(null);
    await deliver(b.svc, "nobody@x.test");
    expect([...a.sent, ...b.sent]).toEqual([]);
  });
});
