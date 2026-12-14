// ONLY THE FAMILY STARTS A PAYMENT. The pupil, or a guardian LINKED to the
// pupil — never staff by role, the principal and school_admin included.
// Money a family hands over at the school is RECORDED (audited, evidenced,
// maker-checker), never paid online by staff. See src/fees/payer.ts.
//
// The four doors used to apply three different rules: card checkout let the
// finance office pay any pupil's bill, prepay let any school-wide staff
// member, and mobile money checked nothing about the caller at all.
import { readFileSync, readdirSync } from "fs";
import path from "path";
import { ForbiddenException, NotFoundException } from "@nestjs/common";
import { mayStartPaymentFor, STAFF_CANNOT_START_PAYMENT } from "../../src/fees/payer";
import { PaymentGatewayService } from "../../src/fees/payment-gateway.service";
import { PaymentPlansService } from "../../src/fees/payment-plans.service";
import type { Principal, TenantTx } from "../../src/integrity/integrity.foundation";

const SCHOOL = "school-1";
const PUPIL = "pupil-1";
const who = (userId: string, roles: string[]): Principal => ({ schoolId: SCHOOL, userId, roles, permissions: [] });
const pupil = who(PUPIL, ["student"]);
const guardian = who("parent-1", ["parent"]);
const otherParent = who("parent-2", ["parent"]);
const principal = who("principal-1", ["principal"]);
const schoolAdmin = who("admin-1", ["school_admin"]);
const bursar = who("bursar-1", ["bursar"]);
const teacherWhoIsAlsoAParent = who("teacher-1", ["teacher", "parent"]);

/** Links honour the WHERE: parent-1 and teacher-1 are this pupil's guardians. */
function tx(): TenantTx {
  const links = new Set(["parent-1", "teacher-1"]);
  return {
    parentChild: {
      findFirst: jest.fn(async ({ where }: { where: { parentId: string; studentId: string } }) =>
        where.studentId === PUPIL && links.has(where.parentId) ? { id: "link" } : null,
      ),
    },
    invoice: {
      findFirst: jest.fn(async () => ({ id: "inv-1", studentId: PUPIL, status: "ISSUED", totalMinor: 50_000, currency: "NGN" })),
    },
  } as unknown as TenantTx;
}
const db = (t: TenantTx) => ({
  runAsTenant: async (_ctx: unknown, fn: (tx: TenantTx) => unknown) => fn(t),
  runAsTenantReadOnly: async (_ctx: unknown, fn: (tx: TenantTx) => unknown) => fn(t),
});

describe("the rule", () => {
  it.each([
    ["the pupil", pupil, true],
    ["a linked guardian", guardian, true],
    ["a member of staff who is ALSO a linked guardian — through the link", teacherWhoIsAlsoAParent, true],
    ["another pupil's parent", otherParent, false],
    ["the principal", principal, false],
    ["school_admin", schoolAdmin, false],
    ["the bursar", bursar, false],
  ])("%s → %s", async (_label, p, expected) => {
    expect(await mayStartPaymentFor(tx(), p, PUPIL)).toBe(expected);
  });
});

describe("card checkout (one bill, and several — which goes through it)", () => {
  const svc = () => Object.assign(Object.create(PaymentGatewayService.prototype), { db: db(tx()) }) as PaymentGatewayService;

  it("refuses the principal, school_admin and the bursar, saying why and where money received goes", async () => {
    for (const p of [principal, schoolAdmin, bursar]) {
      const err = await svc().initInvoicePayment(p, "inv-1").catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toBe(STAFF_CANNOT_START_PAYMENT);
    }
  });

  it("tells someone who cannot even see the bill that it does not exist", async () => {
    await expect(svc().initInvoicePayment(otherParent, "inv-1")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("pay-availability says so BEFORE a button is drawn", async () => {
    const r = await svc().paymentAvailability(principal, "inv-1");
    expect(r).toEqual({ available: false, reason: STAFF_CANNOT_START_PAYMENT, payer: false });
  });
});

describe("prepay into a pupil's credit", () => {
  const svc = () =>
    Object.assign(Object.create(PaymentPlansService.prototype), {
      db: db(tx()),
      paystack: { isConfigured: () => true },
    }) as PaymentPlansService;

  it("refuses school-wide staff, and hides the pupil from anyone else", async () => {
    for (const p of [principal, schoolAdmin, bursar]) {
      await expect(svc().initPrepay(p, PUPIL, 100_000)).rejects.toThrow(STAFF_CANNOT_START_PAYMENT);
    }
    await expect(svc().initPrepay(otherParent, PUPIL, 100_000)).rejects.toBeInstanceOf(NotFoundException);
  });
});

// EVERY door that opens a charge applies the rule — computed from source, so a
// fifth door cannot be added without it.
describe("every door that opens a charge asks the rule", () => {
  const ROOTS = ["fees", "payments"].map((d) => path.join(__dirname, "../../src", d));
  const OPENS_A_CHARGE = /this\.paystack\.initialize\(|this\.withAttempt\(|provider\.charge\(|this\.stripe\.create\w*\(/;

  function methods(src: string): Array<{ name: string; body: string }> {
    const out: Array<{ name: string; body: string }> = [];
    const re = /^ {2}(?:private |public |protected )?(?:async )?(\w+)\s*\(/gm;
    const starts = [...src.matchAll(re)].map((m) => ({ name: m[1], at: m.index ?? 0 }));
    starts.forEach((s, i) => out.push({ name: s.name, body: src.slice(s.at, starts[i + 1]?.at ?? src.length) }));
    return out;
  }

  it("finds the doors, and each one calls mayStartPaymentFor", () => {
    const doors: string[] = [];
    const offenders: string[] = [];
    for (const root of ROOTS) {
      for (const f of readdirSync(root).filter((n) => n.endsWith(".service.ts"))) {
        const src = readFileSync(path.join(root, f), "utf8").replace(/\/\/.*$/gm, "");
        for (const m of methods(src)) {
          if (m.name === "withAttempt" || !OPENS_A_CHARGE.test(m.body)) continue;
          doors.push(`${f}#${m.name}`);
          if (!m.body.includes("mayStartPaymentFor(")) offenders.push(`${f}#${m.name}`);
        }
      }
    }
    // It must have FOUND doors, or an empty scan would pass by finding nothing.
    expect(doors.length).toBeGreaterThan(2);
    expect(doors.sort()).toEqual(
      expect.arrayContaining(["mobile-money.service.ts#charge", "payment-gateway.service.ts#initInvoicePayment", "payment-plans.service.ts#initPrepay"]),
    );
    expect(offenders).toEqual([]);
  });
});
