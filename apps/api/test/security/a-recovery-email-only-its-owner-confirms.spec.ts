// =============================================================================
// A forgotten password must be recoverable, and only by the account's owner
// =============================================================================
// A sign-in ID is usually NOT a mailbox (`admin@<slug>.school`,
// `adams.james@<slug>.com`, `owner@sms.platform`), and the reset rightly
// refuses to mail one — so an account with no recovery email could never reset
// a forgotten password, and NOTHING let anybody record one: /account had no
// email field, and every school's founding admin and principal were
// provisioned without one. The platform's own accounts were worse: their
// `@sms.platform` IDs were treated as mailboxes, so the owner's reset links and
// every owner alert were addressed to a domain nobody owns.
//
// What is pinned here:
//   * `@sms.platform` is a sign-in ID, never a mailbox;
//   * a new recovery email takes effect only through the link sent TO it, and
//     any change kills every older link;
//   * the previous address is told when it changes;
//   * an administrator may propose one only for an account that has NONE;
//   * provisioning refuses a minted sign-in ID with no real mailbox beside it.
// =============================================================================

process.env.AUTH_SECRET = process.env.AUTH_SECRET || "test-secret-for-recovery-spec-0123456789abcdef";

jest.mock("../../src/common/public-url", () => ({ publicWebUrl: () => "https://app.example.test" }));

import {
  deliverableEmail,
  isPlatformMintedLogin,
  passwordResetAddress,
  recoveryEmailProblem,
} from "@sms/types";
import { mintRecoveryEmailToken, verifyRecoveryEmailToken, mintPasswordResetToken, verifyPasswordResetToken } from "../../src/auth/invite";
import { verifyToken } from "../../src/auth/jwt";
import { RecoveryEmailService } from "../../src/security/recovery-email.service";
import type { Principal } from "../../src/integrity/integrity.foundation";

describe("the platform's own sign-in IDs are not mailboxes", () => {
  it("never mails owner@sms.platform, and uses its recovery email instead", () => {
    expect(isPlatformMintedLogin("owner@sms.platform", "sms-platform")).toBe(true);
    expect(passwordResetAddress({ email: "owner@sms.platform", loginEmailGenerated: false }, "sms-platform")).toBeNull();
    expect(deliverableEmail({ email: "owner@sms.platform", loginEmailGenerated: false })).toBeNull();
    const withRecovery = { email: "owner@sms.platform", contactEmail: "me@gmail.com", loginEmailGenerated: false };
    expect(passwordResetAddress(withRecovery, "sms-platform")).toBe("me@gmail.com");
    expect(deliverableEmail(withRecovery)).toBe("me@gmail.com");
  });

  it("refuses a sign-in ID as somebody's recovery email", () => {
    const u = { email: "adams.james@maestro.com", loginEmailGenerated: true };
    expect(recoveryEmailProblem("owner@sms.platform", u, "maestro")).toMatch(/sign-in ID/);
    expect(recoveryEmailProblem("admin@maestro.school", u, "maestro")).toMatch(/sign-in ID/);
    expect(recoveryEmailProblem("Adams.James@maestro.com", u, "maestro")).toMatch(/your sign-in ID/);
    expect(recoveryEmailProblem("adams@gmail.com", u, "maestro")).toBeNull();
  });
});

describe("the confirmation link", () => {
  it("carries its own purpose: it is not a session, and not a reset", () => {
    const t = mintRecoveryEmailToken("u1", "s1", "new@gmail.com", null);
    expect(verifyRecoveryEmailToken(t)).toMatchObject({ userId: "u1", schoolId: "s1", address: "new@gmail.com" });
    expect(() => verifyToken(t)).toThrow();
    expect(verifyPasswordResetToken(t)).toBeNull();
    expect(verifyRecoveryEmailToken(mintPasswordResetToken("u1", "s1", null))).toBeNull();
    expect(verifyRecoveryEmailToken(`${t.slice(0, -3)}abc`)).toBeNull();
  });
});

// --- the service, over a database double that models the one row it touches --

type Row = {
  id: string; name: string; email: string; contactEmail: string | null;
  loginEmailGenerated: boolean; status: string; roles: { role: { name: string } }[];
};

function harness(row: Row, slug = "maestro") {
  const audit: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
  const sent: Array<{ to: string; subject: string; text: string }> = [];
  const inApp: Array<{ recipientId: string; title: string }> = [];
  const tx = {
    user: {
      findFirst: async ({ where }: { where: { id: string; status?: string } }) =>
        where.id === row.id && (!where.status || where.status === row.status) ? { ...row } : null,
      update: async ({ data }: { data: { contactEmail: string } }) => {
        row.contactEmail = data.contactEmail;
        return row;
      },
    },
    school: { findFirst: async () => ({ slug }) },
  };
  const db = { runAsTenant: async (_c: unknown, fn: (t: typeof tx) => unknown) => fn(tx) };
  const svc = new RecoveryEmailService(
    db as never,
    { record: async (e: { action: string; metadata?: Record<string, unknown> }) => { audit.push(e); } } as never,
    { send: async (to: string, subject: string, text: string) => { sent.push({ to, subject, text }); return { ok: true }; } } as never,
    { enqueue: async (_c: unknown, n: { recipientId: string; title: string }) => { inApp.push(n); } } as never,
  );
  const linkIn = (text: string) => decodeURIComponent(/token=([^\s]+)/.exec(text)![1]);
  return { svc, row, audit, sent, inApp, linkIn };
}

const principal = (userId: string, roles: string[] = ["school_admin"]): Principal =>
  ({ userId, schoolId: "s1", roles, permissions: [] }) as unknown as Principal;

const founder = (): Row => ({
  id: "u-admin", name: "Ada", email: "admin@maestro.school", contactEmail: null,
  loginEmailGenerated: true, status: "ACTIVE", roles: [{ role: { name: "school_admin" } }],
});

describe("changing your own recovery email", () => {
  it("says where a reset would go — nowhere, until one is confirmed", async () => {
    const h = harness(founder());
    expect(await h.svc.status(principal("u-admin"))).toEqual({
      signInId: "admin@maestro.school", recoveryEmail: null, resetGoesTo: null, noticesGoTo: null, needed: true,
    });
  });

  it("takes effect ONLY when the link sent to the new address is opened", async () => {
    const h = harness(founder());
    await h.svc.requestOwnChange(principal("u-admin"), "Ada@Gmail.com");
    expect(h.row.contactEmail).toBeNull(); // nothing changed yet
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].to).toBe("ada@gmail.com"); // to the NEW address, normalised
    await h.svc.confirm(h.linkIn(h.sent[0].text));
    expect(h.row.contactEmail).toBe("ada@gmail.com");
    expect((await h.svc.status(principal("u-admin"))).resetGoesTo).toBe("ada@gmail.com");
    expect(h.audit.map((a) => a.action)).toEqual(["auth.recovery_email.change_requested", "auth.recovery_email.changed"]);
  });

  it("kills every older link once the address changes, and tells the previous address", async () => {
    const h = harness({ ...founder(), contactEmail: "old@gmail.com" });
    await h.svc.requestOwnChange(principal("u-admin"), "first@gmail.com");
    await h.svc.requestOwnChange(principal("u-admin"), "second@gmail.com");
    const [first, second] = h.sent.map((m) => h.linkIn(m.text));
    await h.svc.confirm(second);
    expect(h.row.contactEmail).toBe("second@gmail.com");
    // The previous address heard about it — the one warning a takeover cannot suppress.
    const notice = h.sent.find((m) => m.to === "old@gmail.com");
    expect(notice?.subject).toMatch(/email address on your MAESTRO-SMS account was changed/);
    // The first link was minted against the OLD address: dead now.
    await expect(h.svc.confirm(first)).rejects.toThrow(/invalid or has expired/);
    expect(h.row.contactEmail).toBe("second@gmail.com");
  });

  it("refuses a sign-in ID, and the address already on file", async () => {
    const h = harness({ ...founder(), contactEmail: "ada@gmail.com" });
    await expect(h.svc.requestOwnChange(principal("u-admin"), "principal@maestro.school")).rejects.toThrow(/sign-in ID/);
    await expect(h.svc.requestOwnChange(principal("u-admin"), "ADA@gmail.com")).rejects.toThrow(/already the email address on your account/);
    expect(h.sent).toHaveLength(0);
  });

  it("will not confirm for an account that has since been disabled", async () => {
    const h = harness(founder());
    await h.svc.requestOwnChange(principal("u-admin"), "ada@gmail.com");
    h.row.status = "DISABLED";
    await expect(h.svc.confirm(h.linkIn(h.sent[0].text))).rejects.toThrow(/invalid or has expired/);
    expect(h.row.contactEmail).toBeNull();
  });
});

describe("an administrator proposing one for a member", () => {
  it("works only for an account with NOWHERE to send a reset, and tells the member in-app", async () => {
    const h = harness(founder());
    await h.svc.requestForMember(principal("u-boss"), "u-admin", "ada@gmail.com");
    expect(h.row.contactEmail).toBeNull(); // still needs the link opened
    expect(h.sent[0].to).toBe("ada@gmail.com");
    expect(h.sent[0].text).toMatch(/school administrator has asked/);
    expect(h.inApp).toEqual([expect.objectContaining({ recipientId: "u-admin" })]);
    expect(h.audit[0].metadata).toEqual({ by: "administrator" });
  });

  it("can never replace an address a member already has — only its owner can", async () => {
    const h = harness({ ...founder(), contactEmail: "ada@gmail.com" });
    await expect(h.svc.requestForMember(principal("u-boss"), "u-admin", "attacker@gmail.com")).rejects.toThrow(
      /Only they can change it/,
    );
    // Nor for a legacy account whose sign-in ID IS its mailbox.
    const legacy = harness({ ...founder(), email: "ada@gmail.com", loginEmailGenerated: false });
    await expect(legacy.svc.requestForMember(principal("u-boss"), "u-admin", "attacker@gmail.com")).rejects.toThrow(
      /Only they can change it/,
    );
    expect([...h.sent, ...legacy.sent]).toHaveLength(0);
  });

  it("is not a route to the caller's own account, nor to pupils, nor to another school", async () => {
    const h = harness(founder());
    await expect(h.svc.requestForMember(principal("u-admin"), "u-admin", "x@gmail.com")).rejects.toThrow(/Account page/);
    const pupil = harness({ ...founder(), roles: [{ role: { name: "student" } }] });
    await expect(pupil.svc.requestForMember(principal("u-boss"), "u-admin", "x@gmail.com")).rejects.toThrow(/guardians/);
    // RLS makes another school's member invisible: the same 404 as an unknown id.
    await expect(h.svc.requestForMember(principal("u-boss"), "u-elsewhere", "x@gmail.com")).rejects.toThrow(/not found/);
  });
});

describe("the Account page says where mail goes, honestly", () => {
  it("shows one confirmed address for notices AND resets once it is confirmed", async () => {
    const h = harness(founder());
    await h.svc.requestOwnChange(principal("u-admin"), "ada@gmail.com");
    await h.svc.confirm(h.linkIn(h.sent[0].text));
    expect(await h.svc.status(principal("u-admin"))).toMatchObject({
      recoveryEmail: "ada@gmail.com", noticesGoTo: "ada@gmail.com", resetGoesTo: "ada@gmail.com",
    });
  });

  it("shows two destinations when they differ, rather than promising one", async () => {
    // A sign-in ID that is itself a mailbox wins for RESETS, while notices
    // prefer the saved address. The screen must not say both go to one place.
    const h = harness({
      ...founder(), email: "chidi@yahoo.com", loginEmailGenerated: false, contactEmail: "chidi@work.com",
    });
    expect(await h.svc.status(principal("u-admin"))).toMatchObject({
      noticesGoTo: "chidi@work.com", resetGoesTo: "chidi@yahoo.com",
    });
  });
});

