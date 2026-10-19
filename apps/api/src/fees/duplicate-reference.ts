// =============================================================================
// A bank / teller reference used twice (finance stage 6c)
// =============================================================================
// A transfer reference or a teller-slip number identifies ONE movement of
// money. The same one keyed against two payments is, almost always, the same
// money recorded twice — two cashiers, a slip handed in twice, a transfer
// recorded by the bursar and again by the cashier — and the second record
// makes the school think it was paid twice.
//
// It is a WARNING, not a rule: two different payments can genuinely share a
// reference (a bank that reuses short codes, a parent who writes "fees" on
// every slip). So a reference already used is refused with the earlier payment
// NAMED, and recording it anyway takes the recorder's explicit confirmation,
// which is audited and shown to the approver beside the payment.
//
// ONE comparison everywhere: trimmed, case-insensitive, over money RECEIVED
// that still stands (POSTED or awaiting approval) — on `payment.referenceKey`,
// which a trigger keeps as `lower(btrim(reference))`.
// // GOTCHA: it first compared `lower(btrim(p.reference))` against an index on
// // that expression, and the app role never used it: under row-level security
// // a non-leakproof function cannot run ahead of the policy. Measured at ten
// // years: 197 ms per payment recorded, 548 ms per approver-queue page, a scan
// // of every payment the school ever took. On the plain column: an index scan.
// =============================================================================
import { ConflictException } from "@nestjs/common";
import { formatMoney, type ReferenceUseDto } from "@sms/types";
import type { TenantTx } from "../integrity/integrity.foundation";

/** The reference as it is compared: trimmed, and null when there is nothing. */
export function normaliseReference(ref: string | null | undefined): string | null {
  const t = (ref ?? "").trim();
  return t ? t : null;
}

/**
 * For each given reference, its most recent uses (up to three — enough that a
 * caller excluding one payment still finds another), newest first.
 */
export async function usesOfReferences(tx: TenantTx, references: string[]): Promise<Map<string, ReferenceUseDto[]>> {
  const keys = [...new Set(references.map((r) => r.trim().toLowerCase()).filter(Boolean))];
  const out = new Map<string, ReferenceUseDto[]>();
  if (keys.length === 0) return out;
  const rows = await tx.$queryRaw<Array<ReferenceUseDto & { key: string }>>`
    SELECT key, "paymentId", reference, "amountMinor", currency, "paidAt", status, "invoiceReference", "studentName", "recordedByName"
      FROM (
        SELECT p."referenceKey" AS key,
               p.id AS "paymentId", p.reference, p."amountMinor", i.currency, p."paidAt", p.status::text AS status,
               i.reference AS "invoiceReference", s.name AS "studentName", r.name AS "recordedByName",
               row_number() OVER (PARTITION BY p."referenceKey" ORDER BY p."createdAt" DESC, p.id) AS n
          FROM payment p
          JOIN invoice i ON i.id = p."invoiceId"
          LEFT JOIN "user" s ON s.id = i."studentId"
          LEFT JOIN "user" r ON r.id = p."recordedById"
         WHERE p."referenceKey" = ANY(${keys}::text[])
           AND p.kind = 'PAYMENT'
           AND p.status IN ('POSTED', 'PENDING_APPROVAL')
      ) uses
     WHERE n <= 3
     ORDER BY key, n`;
  for (const { key, ...use } of rows) out.set(key, [...(out.get(key) ?? []), use]);
  return out;
}

/** The most recent use of `reference` by a payment OTHER than `excludeId`. */
export function otherUse(uses: Map<string, ReferenceUseDto[]>, reference: string | null | undefined, excludeId?: string): ReferenceUseDto | null {
  const ref = normaliseReference(reference);
  if (!ref) return null;
  return (uses.get(ref.toLowerCase()) ?? []).find((u) => u.paymentId !== excludeId) ?? null;
}

/**
 * Refuse a reference another payment already carries — unless the recorder has
 * confirmed this is a different payment. Returns the earlier use when it was
 * confirmed, so the caller can audit it.
 */
export async function assertReferenceNotUsed(
  tx: TenantTx,
  reference: string | null | undefined,
  confirmed: boolean | undefined,
): Promise<ReferenceUseDto | null> {
  const ref = normaliseReference(reference);
  if (!ref) return null;
  const earlier = otherUse(await usesOfReferences(tx, [ref]), ref);
  if (!earlier || confirmed) return earlier;
  throw new ConflictException({
    statusCode: 409,
    code: "DUPLICATE_REFERENCE",
    message:
      `Reference "${earlier.reference}" is already on a payment of ${formatMoney(earlier.amountMinor, earlier.currency)} ` +
      `for ${earlier.studentName ?? "a pupil"} (${earlier.invoiceReference}), recorded by ${earlier.recordedByName ?? "a member of staff"}` +
      `${earlier.status === "PENDING_APPROVAL" ? " and awaiting approval" : ""}. ` +
      `If this is the same money, do not record it again. If it is a different payment, confirm that and record it.`,
    earlier,
  });
}
