// =============================================================================
// The weaker action re-authenticated and the stronger one did not
// =============================================================================
// Step-up re-auth exists for one threat: a session that is open when it should
// not be — borrowed laptop, stolen cookie, someone still logged in at a shared
// desk. It is applied to 53 of the 502 mutating routes, which is right: asking
// for a password before every invoice line would train people to type it
// without reading.
//
// What is NOT right is applying it INCONSISTENTLY WITHIN ONE PERMISSION, and
// three cases had the gate on the weaker action and not the stronger:
//
//   rbac.manage                  toggling the school's MFA POLICY: step-up.
//                                GRANTING SOMEBODY THE PRINCIPAL ROLE: none.
//                                Only junior-admin-tier grants are maker-checker;
//                                every other role was a direct, audited write.
//
//   platform.user.credentials    resetting one user's password / MFA / status:
//                                step-up. Switching MFA OFF FOR A WHOLE ROLE
//                                ACROSS A TENANT: none — strictly the larger act.
//
//   platform.subscription.manage comping message credits: step-up. Granting a
//                                tenant a PLAN, a STATUS and a paid PERIOD: none.
//
// Found by extracting every mutating route with its permission and its
// decorators, then asking which permissions hold both gated and ungated routes.
// That asymmetry is computable, so it should not need a person to notice it.
//
// The gate does not demand step-up everywhere — that would be a worse product
// and people would stop reading the prompt. It demands that a route sharing a
// permission with a gated one is EITHER gated too OR named here with a reason.
// =============================================================================

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

import { apiRoutes } from "../support/api-routes";


/**
 * Routes that share a permission with a step-up-gated sibling and legitimately
 * do NOT need it, with the reason. Day-to-day work is the common case: a
 * control everybody has to click through ten times a morning is a control they
 * stop reading.
 */
const ALLOWED: Record<string, string> = {
  "POST /fees/refunds/:id/check":
    "Asks the card provider what became of a refund already sent; moves no money. The payout and the send beside it are gated because those are where cash leaves.",
  "POST /fees/refunds/:id/cancel":
    "Withdraws a refund that has not gone (approved or failed) and releases its hold — the restrictive direction; re-authenticating to NOT pay money out would make undoing harder than doing.",
  "POST /scholarships/programs/:id/publish-results":
    "Moves no money and grants no authority. It makes a table of school, position and score visible — and is REVERSIBLE by the withdraw beside it, which is not itself gated for the reason this list already gives about undoing being no harder than doing.",
  "POST /scholarships/programs/:id/unpublish-results":
    "Takes a publication back. Re-authenticating to WITHDRAW something is the restrictive direction made harder, which this list exists to keep straight.",
  "POST /students/:studentId/profile/approve": "Approving a submitted profile is routine records work, not a change of authority.",
  "POST /admin/sis/nudge/run": "Sends reminders; changes no authority and moves no money.",
  "POST /operator/finance/rollup/run":
    "Recounts derived figures from the payment and message records; moves no money, changes no price and grants nothing. The rate card beside it IS gated, because that is what decides the figures.",
  "POST /admin/users": "Creating an account grants nothing on its own — roles carry the authority, and those are now gated.",
  "POST /billing/referral/code": "Generates the school's own shareable code; grants nothing to anyone else.",
  "POST /legal/acceptance": "Records that terms were accepted. Re-authenticating to agree to terms is theatre.",
  "POST /invoices/:id/adjustments": "Maker-checker already: the approver must be a different person.",
  "POST /fees/discounts": "Maker-checker already: a standing discount is only a REQUEST until a different fee approver approves it.",
  "POST /fees/discounts/:id/end": "Stops a discount applying to future bills — the restrictive direction; ending a give-away is not made harder than granting one.",
  "POST /fees/discounts/:id/withdraw": "Withdraws a request the approver sent back; nothing was ever granted.",
  "PUT /invoices/:id/plan": "Rearranges when an existing balance falls due; the total cannot change.",
  "POST /invoices/:id/apply-credit": "Moves the family's own credit onto the family's own invoice; nothing leaves.",
  "POST /invoices/:id/overpayment-to-credit": "Double-entry move of the family's own overpayment.",
  "POST /students/:id/virtual-account": "Provisions a collection account in the pupil's name; takes no money.",
  "POST /fees/settlement/retry":
    "Applies, again, exactly the account a DIFFERENT fee approver already approved (step-up was taken when it was raised); it can change nothing about which bank, and is idempotent.",
  "POST /fees/settlement/apply/run":
    "The platform's sweep that applies approved settlement accounts which did not land — the same idempotent act as the hourly job, choosing nothing.",
  "POST /fees/settlement/resolve": "Records the outcome of a settlement enquiry; it does not move money itself.",
  "POST /fees/reminders/run": "Sends overdue reminders to families; daily work that moves nothing.",
  "POST /fees/items": "Fee CATALOGUE entry; bills nobody until an invoice uses it.",
  "PATCH /fees/items/:id": "Same — the catalogue, not a bill.",
  "POST /invoices": "Raising a bill is the finance office's ordinary work, many times a day.",
  "POST /invoices/issue-bulk": "Issuing a run that was already drafted and reviewed.",
  "POST /invoices/:id/issue": "Issues one already-drafted invoice; the amounts were set and reviewed before this.",
  "POST /invoices/:id/cancel": "Withdraws a charge, which is the direction that helps the family rather than harms them; one holding money is only a REQUEST until a different fee approver approves moving it into the pupil's credit.",
  "POST /invoices/:id/payments": "Recording receipts is the busiest action in the product, and large ones are maker-checker already.",
  "POST /students/:id/payments": "The same act as recording a receipt on one invoice, spread over several — the same thresholds and maker-checker apply, judged across the pupil.",
  "POST /payments/:id/reallocate": "Maker-checker already: a move is only a REQUEST until a different fee approver approves it, and is re-checked then.",
  "POST /payments/:id/evidence/presign": "Attaches proof to a payment; moves no money and changes no figure — the cashier who keyed it must be able to do it without re-entering a password at the till.",
  "POST /payments/:id/evidence/confirm": "Same — the bytes are read and the hash audited; nothing about the payment changes.",
  "POST /receipts/:id/void": "Maker-checker already: a void is only a REQUEST until a different fee approver approves it, and the receipt is re-checked then.",
  "POST /fees/disputes/:id/respond": "Records the school's evidence response to a chargeback.",
  "POST /hr/recruitment/requisitions": "Opening a vacancy changes no authority and moves no money.",
  "POST /hr/recruitment/requisitions/:id/status": "Moves a vacancy through its own states; no authority changes hands.",
  "POST /hr/recruitment/requisitions/:id/applicants": "Adds a candidate to a hiring pipeline; grants them nothing.",
  "POST /hr/recruitment/applicants/:id/stage": "Moves a candidate through the pipeline; grants them nothing.",
  "POST /hr/employment/changes/:id/decide": "Maker-checker already: a different person decides, and the pay change itself goes through the salary path, which IS step-up gated at both ends.",
  "POST /operator/payment-channels/health/run": "Read-only probe of the payment gateways; changes nothing.",
  // `fee.reconcile.run` gained a step-up route — re-deriving ONE invoice's
  // status is a targeted write to a school's financial record. Its siblings run
  // the nightly sweeps on demand: the same work the timer does unattended, which
  // re-authenticating to repeat by hand would protect nothing.
  "POST /operator/ledger-integrity/run": "Runs the nightly ledger check now; it reports and changes nothing.",
  "POST /fees/reconciliation/run":
    "Runs the nightly reconciliation now; it posts only charges a gateway already settled, idempotent on the gateway reference.",
  "POST /payments/mobile-money/recovery/run":
    "Runs the hourly mobile-money recovery now; it settles only from OUR intent amounts, as the timer does.",
  "POST /fees/settlements/sync/run":
    "Runs the daily settlement pull now; it records only settlements whose every charge is the paid school's by our own records, and holds the rest for the operator, as the timer does.",
  "POST /fees/refunds/recovery/run":
    "Runs the hourly card-refund check now; it posts a refund only when the provider confirms the money went, once per request, as the timer does.",
  "POST /notifications/credits/reconcile/run": "Runs the message-credit reconciliation the timer runs; it moves no money.",
  "POST /operator/payment-channels/:channel/test": "Sends a test call to a gateway; moves no money.",
  "POST /billing/addons/:module/cancel":
    "STOPS a recurring charge. Buying an add-on is step-up gated because it costs money; " +
    "requiring re-authentication to stop one makes the exit harder than the entrance, which is " +
    "the direction this list exists to keep straight. Reversible, audited, and it cannot increase " +
    "what the school has.",
  "POST /operator/platform-delegations/:id/revoke": "TAKES authority away. The restrictive direction should never be harder than the permissive one.",
  "POST /scholarships/applications/:id/review": "Documented decision: REVIEW/SHORTLIST/REJECT carry no money; only AWARD does, and AWARD is gated.",
  "POST /scholarships/applications/decide-bulk":
    "The same four actions as :id/review, on a selection — its schema cannot express AWARD at all, so the money route stays one pupil at a time behind step-up.",
  "POST /scholarships/programs/:id/announce-exam": "Tells candidates when the exam is; carries no decision and no money.",
  "POST /scholarships/programs/:id/collect-results": "Gathers results already recorded elsewhere.",
  "POST /students/:studentId/readmit": "Restores a pupil's access, which is the direction that helps them rather than harms them.",
  "POST /students/:studentId/documents/release": "Releases the family's own documents to them.",
  "POST /privacy/archives/run-term-sweep":
    "Asks for the archives the NIGHTLY TIMER takes anyway, unattended, of terms that have already " +
    "ended. It discloses nothing and chooses nothing: the two acts that do — taking an arbitrary " +
    "archive (POST /privacy/archives) and reading one's bytes (:id/download) — keep their step-up.",
};

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === "dist") continue;
    const f = join(dir, e);
    if (statSync(f).isDirectory()) walk(f, out);
    else if (f.endsWith(".controller.ts")) out.push(f);
  }
  return out;
}

interface Row { key: string; perms: string[]; stepUp: boolean }

// Routes come from the ONE shared extractor, which resolves each against its own
// @Controller and splits `@RequirePermission(A, B)` into its arguments. Reading
// that argument list as a single opaque string made such a route compare equal
// to nothing but itself, so a route could have been quietly exempted from this
// consistency rule by having a second permission added to its decorator.
function routes(): Row[] {
  return apiRoutes()
    .filter((r) => r.method !== "GET" && r.permissions.length > 0)
    .map((r) => ({ key: r.key, perms: r.permissions, stepUp: r.stepUp }));
}

describe("step-up, within a single permission", () => {
  const all = routes();

  it("extracted a believable number of routes", () => {
    // A matcher that quietly matches nothing would pass for ever.
    expect(all.length).toBeGreaterThan(200);
    expect(all.filter((r) => r.stepUp).length).toBeGreaterThan(20);
  });

  it("is either applied to every route of that permission, or the exception is named", () => {
    const gated = new Set(all.filter((r) => r.stepUp).flatMap((r) => r.perms));
    const offenders = all
      .filter((r) => !r.stepUp && r.perms.some((p) => gated.has(p)) && !(r.key in ALLOWED))
      .map((r) => `${r.key}  (shares ${r.perms.filter((p) => gated.has(p)).join(", ")} with a step-up-gated route)`);
    expect(offenders).toEqual([]);
  });

  it("gates the three that were the wrong way round", () => {
    // Named explicitly: these are the point of the file, and a future refactor
    // that drops one should fail here rather than in a sweep nobody runs.
    const byKey = new Map(all.map((r) => [r.key, r]));
    for (const key of [
      "POST /admin/users/:userId/roles",
      "DELETE /admin/users/:userId/roles/:roleName",
      "PUT /operator/tenants/:schoolId/users/:userId/mfa-required",
      "PUT /operator/tenants/:schoolId/roles/:roleName/mfa-required",
      "PUT /operator/tenants/:schoolId/subscription",
    ]) {
      expect([key, byKey.get(key)?.stepUp]).toEqual([key, true]);
    }
  });

  it("gives every exemption a reason somebody could disagree with", () => {
    for (const [route, why] of Object.entries(ALLOWED)) {
      expect([route, why.length > 30]).toEqual([route, true]);
    }
  });
});
