// =============================================================================
// Reusing an EXISTING account as a guardian — ONE rule for every door
// =============================================================================
// A `parent_child` row is an access grant to a child's records, medical
// included. Three paths create one from a typed or submitted ADDRESS: the
// single parent form and the CSV (ParentImportService) and the conversion of a
// PUBLIC admission application (AdmissionsService). Each used to "reuse"
// whichever account the address matched — staff included — and two added the
// parent role to it. Security finding F2 (Claude Security scan 2026-10-14).
// They all decide here now, so the rule cannot be right on one door only.
// =============================================================================

import type { TenantTx } from "../integrity/integrity.foundation";

/** An existing account a row's address matched, with what it already is. */
export interface MatchedAccount {
  id: string;
  name: string;
  email: string;
  roles: string[];
}

/**
 * Why this existing account may NOT be reused as a guardian — or null if it may.
 *
 * ONE rule, read by the stage check, the approver's preview and the approval
 * itself, so what the checker is shown is what the approval does.
 *   - never the person who staged the row, nor the person approving it: an
 *     office account must not be able to make ITSELF a guardian of a pupil;
 *   - only an account that is ALREADY a parent and NOTHING else: matching a
 *     member of staff (or a pupil) by a typed address and quietly adding the
 *     parent role is how a staff account acquired a child's medical record.
 *     A staff member who really is a guardian is given the parent role from
 *     /admin/roles (rbac.manage) and linked from the pupil's guardians panel.
 */
export function reuseRefusal(
  account: MatchedAccount,
  stagerId: string,
  approverId: string | null,
): string | null {
  if (account.id === stagerId) {
    return "that address belongs to the account that staged this row — nobody may make themselves a guardian";
  }
  if (approverId && account.id === approverId) {
    return "that address belongs to your own account — another approver must decide this row";
  }
  const other = account.roles.filter((r) => r !== "parent");
  if (other.length > 0) {
    return `that address belongs to an existing ${other.join("/")} account here, which is not reused as a guardian — grant the parent role from Roles and link from the pupil's page if this person is one`;
  }
  if (!account.roles.includes("parent")) {
    return "that address belongs to an existing account here that is not a parent — it is not reused";
  }
  return null;
}

export type AccountDecision =
  | { kind: "NEW" }
  | { kind: "REUSE"; account: MatchedAccount }
  | { kind: "REFUSED"; reason: string };

/** What a row's address resolves to — the ONE decision, shared by every caller. */
export function decideAccount(
  matches: MatchedAccount[] | undefined,
  stagerId: string,
  approverId: string | null,
): AccountDecision {
  if (!matches || matches.length === 0) return { kind: "NEW" };
  // contactEmail is NOT unique. Picking one of several at random (what a
  // `findFirst` did) is how a row lands on the wrong person.
  if (matches.length > 1) {
    return {
      kind: "REFUSED",
      reason: `that address matches ${matches.length} accounts here — link this guardian by hand from the pupil's page`,
    };
  }
  const why = reuseRefusal(matches[0], stagerId, approverId);
  return why ? { kind: "REFUSED", reason: why } : { kind: "REUSE", account: matches[0] };
}

/**
 * Existing accounts each address matches, keyed by lower-cased address, with
 * their roles. ONE query for any number of addresses. Matches the REAL address
 * (contactEmail) and, as a fallback, the legacy login email — a guardian
 * created either way is found rather than duplicated. RLS confines it to the
 * caller's school.
 */
export async function matchGuardianAccounts(tx: TenantTx, addresses: string[]): Promise<Map<string, MatchedAccount[]>> {
  const wanted = [...new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  const out = new Map<string, MatchedAccount[]>();
  if (wanted.length === 0) return out;
  const users = await tx.user.findMany({
    where: { OR: [{ contactEmail: { in: wanted } }, { email: { in: wanted } }] },
    select: { id: true, name: true, email: true, contactEmail: true, roles: { select: { role: { select: { name: true } } } } },
  });
  for (const u of users) {
    const account: MatchedAccount = { id: u.id, name: u.name, email: u.email, roles: u.roles.map((r) => r.role.name) };
    const keys = new Set([u.email.toLowerCase(), ...(u.contactEmail ? [u.contactEmail.toLowerCase()] : [])]);
    for (const k of keys) {
      if (!wanted.includes(k)) continue;
      const list = out.get(k) ?? [];
      if (!list.some((m) => m.id === account.id)) list.push(account);
      out.set(k, list);
    }
  }
  return out;
}
