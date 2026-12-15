// =============================================================================
// WHO THE SCHOOL CANNOT EMAIL — one SQL definition, two readers.
// =============================================================================
// Staff and parents whose sign-in ID is not a mailbox (generated, or a minted
// admin@/principal@<slug>.school, or a platform login) and who have no real
// recovery email. They get every notice in their in-app inbox and none by
// email. Read by the administrators' "members without an email" list (security/
// recovery-email.service.ts) and by the delivery-problems report, which says
// how many there are instead of listing one "failure" per message sent to them.
//
// Pupils are deliberately OUT: most pupils have no mailbox of their own, and
// every family notice about a pupil also goes to their linked guardians.
// =============================================================================

import { Prisma } from "@sms/db";
import type { TenantTx } from "../integrity/integrity.foundation";

/** FROM … WHERE for active staff/parents with no usable email; exposes `u` and `x.staff` / `x.parent`. */
export function noMailboxFrom(schoolId: string, slug: string): Prisma.Sql {
  const minted = [`admin@${slug}.school`, `principal@${slug}.school`];
  return Prisma.sql`
    FROM "user" u
    JOIN LATERAL (
      SELECT bool_or(r.name NOT IN ('student', 'parent')) AS staff, bool_or(r.name = 'parent') AS parent
      FROM user_role ur JOIN role r ON r.id = ur."roleId"
      WHERE ur."userId" = u.id
    ) x ON x.staff OR x.parent
    WHERE u."schoolId" = ${schoolId}::uuid
      AND u.status = 'ACTIVE'
      AND (u."loginEmailGenerated" OR lower(u.email) = ANY(${minted}) OR lower(u.email) LIKE '%@sms.platform')
      AND (
        u."contactEmail" IS NULL OR btrim(u."contactEmail") = ''
        OR lower(btrim(u."contactEmail")) = lower(btrim(u.email))
        OR lower(btrim(u."contactEmail")) = ANY(${minted})
        OR lower(u."contactEmail") LIKE '%@sms.platform'
      )`;
}

/** How many active staff and parents the school cannot email. One pass. */
export async function countNoMailbox(tx: TenantTx, schoolId: string): Promise<{ staff: number; parents: number }> {
  const school = await tx.school.findFirst({ where: { id: schoolId }, select: { slug: true } });
  const [c] = await tx.$queryRaw<Array<{ staff: number; parents: number }>>`
    SELECT count(*) FILTER (WHERE x.staff)::int AS staff, count(*) FILTER (WHERE x.parent)::int AS parents
    ${noMailboxFrom(schoolId, school?.slug ?? "")}`;
  return { staff: c?.staff ?? 0, parents: c?.parents ?? 0 };
}
