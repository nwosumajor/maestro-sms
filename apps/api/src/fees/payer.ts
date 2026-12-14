// =============================================================================
// WHO MAY START A PAYMENT for a pupil — ONE rule, at every door that opens a
// charge (card checkout for one bill or several, prepay into credit, mobile
// money). Gate: test/fees/only-the-family-starts-a-payment.spec.ts.
// =============================================================================
// The pupil themself, or a guardian LINKED to the pupil (parent_child). Nobody
// else — not the principal, not school_admin, not the bursar.
//
// Why staff are out, even senior staff: a staff-initiated online payment is a
// path for fraud and disputes that the platform cannot tell apart from a real
// one — paying a pupil's fees with a stolen card (the chargeback lands on the
// SCHOOL), paying with the school's own card to make a bill read paid, or
// "helping" a family and then disputing what was taken. Money that a family
// hands over AT the school has its own door: it is RECORDED as a payment
// received, which is audited, carries evidence, and goes through the
// maker-checker approval above the school's threshold. Online checkout is the
// family's door and only theirs.
//
// A member of staff who is ALSO a linked guardian (a teacher paying for their
// own child) qualifies through the LINK, never through the role — so the rule
// needs no exception for them.
//
// The four doors used to apply three different rules: card checkout let the
// finance office (incl. principal and school_admin) pay any pupil's bill,
// prepay let any school-wide staff member, and mobile money checked nothing at
// all beyond the invoice being in the school.
// =============================================================================

import type { Principal, TenantTx } from "../integrity/integrity.foundation";

/** Said to a member of staff who can SEE the bill but may not pay it online. */
export const STAFF_CANNOT_START_PAYMENT =
  "Online payment is made by the pupil or a parent/guardian linked to them, not by school staff. " +
  "If the family paid at the school, record it as a payment received instead.";

export async function mayStartPaymentFor(tx: TenantTx, p: Principal, studentId: string): Promise<boolean> {
  if (p.userId === studentId) return true;
  const link = await tx.parentChild.findFirst({ where: { parentId: p.userId, studentId }, select: { id: true } });
  return Boolean(link);
}
