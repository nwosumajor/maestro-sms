// WHO MAY SEE A PUPIL'S MONEY — one rule for every reader of it (invoices,
// payments, the account statement): the finance read scope, the pupil, or a
// guardian linked to them. Anyone else is told the thing does not exist
// (404, not 403), so a refusal never confirms another family's bills.
import { NotFoundException } from "@nestjs/common";
import { inFinanceReadScope } from "@sms/types";
import type { Principal, TenantTx } from "../integrity/integrity.foundation";

export async function assertCanSeePupilMoney(tx: TenantTx, p: Principal, studentId: string, notFound = "Not found"): Promise<void> {
  if (inFinanceReadScope(p.roles)) return;
  if (p.userId === studentId) return;
  const link = await tx.parentChild.findFirst({ where: { parentId: p.userId, studentId }, select: { id: true } });
  if (link) return;
  throw new NotFoundException(notFound);
}
