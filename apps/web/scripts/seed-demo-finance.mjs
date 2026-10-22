#!/usr/bin/env node
// =============================================================================
// Demo finance data, made the way a school makes it
// =============================================================================
// The invoice & payment plan's definition of done (§16 #2) asks that the demo
// school show schedules, invoices, payments, allocations, a refund and a
// reconciliation case. The seed writes none of them, and writing them as raw
// rows would bypass exactly what makes them trustworthy — the per-school
// numbering sequences, the allocation trigger, the two-person approvals, the
// receipt codes. So this drives the REAL API, as the demo staff, through the
// same BFF the browser uses:
//
//   accountant  creates a category, a schedule, its items and a class rule, submits it
//   bursar      approves it through the workflow engine (a DIFFERENT person)
//   accountant  publishes and generates the bills (issued)
//   accountant  records a full and a partial cash payment (receipts + allocations follow)
//   accountant  requests a refund on the full payment
//   accountant  imports a settlement whose line is not one of ours -> an RC- case
//
// IDEMPOTENT: if the demo schedule already exists, it reports what is there and
// changes nothing. Needs the demo accounts (SEED_DEMO_DATA=true) and the stack up.
//
//   WEB_URL=http://localhost pnpm --filter @sms/web seed:demo-finance
// =============================================================================

import { makeClient } from "./lib/stack-client.mjs";

const SCHEDULE_NAME = "Demo — term fees (seeded)";
const log = (...a) => console.log(...a);
const fail = (what, r) => {
  console.error(`✗ ${what}: ${r.status} ${typeof r.body === "string" ? r.body.slice(0, 300) : JSON.stringify(r.body).slice(0, 300)}`);
  process.exit(1);
};
const ok = (r) => r.status >= 200 && r.status < 300;

async function login(email) {
  const c = makeClient();
  if (!(await c.login(email))) {
    console.error(`✗ could not sign in as ${email} — is the stack up with SEED_DEMO_DATA=true?`);
    process.exit(1);
  }
  return c;
}

const accountant = await login("accountant@demo.school");
const bursar = await login("bursar@demo.school");

// ---- already seeded? --------------------------------------------------------
const existing = await accountant.api("/fees/schedules");
const list = Array.isArray(existing) ? existing : existing?.items ?? [];
const prior = list.find((s) => s.name === SCHEDULE_NAME);
// RESUMABLE AND IDEMPOTENT: every step after approval checks what is already
// there, so running again finishes a run that stopped and changes nothing on
// one that completed.
if (prior && prior.status !== "APPROVED" && prior.status !== "PUBLISHED") {
  fail(`resume "${SCHEDULE_NAME}"`, { status: 0, body: `it is ${prior.status}; finish or remove it on /fees/schedules, then run again` });
}

const opts = await accountant.api("/fees/schedules/options");
if (!opts) fail("read schedule options", { status: 0, body: "no response" });
let schedule = prior ?? null;
let r;
if (!schedule) {
  // ---- the schedule -----------------------------------------------------------
  const session = opts.sessions.find((s) => s.isCurrent) ?? opts.sessions[0];
  const term = session?.terms.find((t) => t.isCurrent) ?? session?.terms[0];
  if (!session) fail("find an academic session", { status: 0, body: "the demo school has none" });

  let category = opts.categories.find((c) => c.code === "DEMO_TUITION");
  if (!category) {
    const r = await accountant.send("POST", "/fees/categories", { code: "DEMO_TUITION", name: "Tuition (demo)" });
    if (!ok(r)) fail("create category", r);
    category = r.body;
  }

  const due = new Date(Date.now() + 21 * 86_400_000).toISOString().slice(0, 10);
  r = await accountant.send("POST", "/fees/schedules", {
    name: SCHEDULE_NAME,
    description: "Created by scripts/seed-demo-finance.mjs through the real API.",
    sessionId: session.id,
    ...(term ? { termId: term.id } : {}),
    dueDate: due,
    currency: opts.currency,
  });
  if (!ok(r)) fail("create schedule", r);
  schedule = r.body;
  for (const item of [
    { name: "Tuition", amountMinor: 1_500_000 },
    { name: "Development levy", amountMinor: 250_000 },
  ]) {
    r = await accountant.send("POST", `/fees/schedules/${schedule.id}/items`, { categoryId: category.id, ...item });
    if (!ok(r)) fail(`add item ${item.name}`, r);
  }
  // A class with somebody to bill: the schedule's own PREVIEW says so (the
  // accountant holds no class read, and needs none — this is the editor's read).
  let cls = null;
  let fallback = null;
  let candidate = null;
  for (const c of opts.classes) {
    r = await accountant.send("POST", `/fees/schedules/${schedule.id}/rules`, { kind: "CLASS", value: c.id });
    if (!ok(r)) fail("add class rule", r);
    const rule = (r.body.rules ?? []).find((x) => x.kind === "CLASS" && x.value === c.id);
    candidate = await accountant.api(`/fees/schedules/${schedule.id}/preview`);
    // Two pupils or more, so the demo shows a part payment beside a full one.
    if (candidate && candidate.toBill >= 2) { cls = { ...c, n: candidate.toBill }; break; }
    if (candidate && candidate.toBill > 0 && !fallback) fallback = { ...c, n: candidate.toBill };
    if (rule) await accountant.send("DELETE", `/fees/schedules/${schedule.id}/rules/${rule.id}`);
  }
  // No class has two: bill the first that has anyone, its rule put back.
  if (!cls && fallback) {
    r = await accountant.send("POST", `/fees/schedules/${schedule.id}/rules`, { kind: "CLASS", value: fallback.id });
    if (!ok(r)) fail("add class rule", r);
    cls = fallback;
  }
  if (!cls) fail("find a class with pupils to bill", { status: 0, body: "every class previews zero bills" });
  r = await accountant.send("POST", `/fees/schedules/${schedule.id}/submit`);
  if (!ok(r)) fail("submit for approval", r);
  const requestId = r.body.approvalRequestId;
  log(`✓ schedule "${SCHEDULE_NAME}" for ${cls.name} (${cls.n} pupils), submitted`);

  // ---- approved by a DIFFERENT person -----------------------------------------
  r = await bursar.send("POST", `/workflows/${requestId}/review`, { action: "APPROVE", comments: "Demo approval." });
  if (!ok(r)) fail("bursar approves", r);
  log("✓ approved by the bursar");

}
const preview = await accountant.api(`/fees/schedules/${schedule.id}/preview`);
if (!preview || (schedule.status !== "PUBLISHED" && preview.toBill === 0)) fail("preview before publishing", { status: 0, body: "nobody to bill" });

// ---- published and generated ------------------------------------------------
// Publishing IS generating: it returns the run (bills issued to families now).
if (schedule.status !== "PUBLISHED") {
  r = await accountant.send("POST", `/fees/schedules/${schedule.id}/publish`, { issue: true });
  if (!ok(r)) fail("publish", r);
}
// Each billed pupil's bill, recognised by its purpose — the schedule's name.
// The preview's sample is who WOULD be billed; once published it lists nobody,
// so the schedule's own pupils are found through its bills instead.
const pupils = (preview.sample ?? []).map((x) => x.studentId);
if (pupils.length === 0) {
  const page = await accountant.api(`/invoices?q=&limit=100`);
  for (const i of page?.items ?? []) if (i.purpose === SCHEDULE_NAME) pupils.push(i.studentId);
}
const bills = [];
for (const studentId of pupils) {
  const page = await accountant.api(`/invoices?studentId=${studentId}`);
  const bill = (page?.items ?? []).find((i) => i.purpose === SCHEDULE_NAME);
  if (bill) bills.push(bill);
  if (bills.length === 2) break;
}
if (bills.length === 0) fail("find the generated bills", { status: 0, body: "generation billed nobody" });
log(`✓ published: ${bills.length} bill(s) to work with`);

// Every name below derives from the schedule, so a re-run finds it again.
const stamp = schedule.id.slice(0, 8).toUpperCase();
const paymentsOf = async (invoiceId) => {
  const ps = await accountant.api(`/invoices/${invoiceId}/payments`);
  return Array.isArray(ps) ? ps : ps?.items ?? [];
};

// ---- payments: one in full, one in part -------------------------------------
const full = bills[0];
// Already paid (by an earlier run, or by hand)? Use that payment.
let fullPayment = (await paymentsOf(full.id)).find((x) => x.status === "POSTED" && (x.kind ?? "PAYMENT") === "PAYMENT");
if (!fullPayment) {
  r = await accountant.send("POST", `/invoices/${full.id}/payments`, { amountMinor: full.balanceMinor || full.totalMinor, method: "CASH", reference: `DEMO-CASH-${stamp}-1`, note: "Demo: paid in full at the desk." });
  if (!ok(r)) fail("record full payment", r);
  fullPayment = r.body.payment ?? r.body;
}
let partialNote = "";
if (bills[1]) {
  if (!(await paymentsOf(bills[1].id)).some((x) => (x.kind ?? "PAYMENT") === "PAYMENT")) {
    r = await accountant.send("POST", `/invoices/${bills[1].id}/payments`, { amountMinor: 500_000, method: "BANK_TRANSFER", reference: `DEMO-TRF-${stamp}-2`, note: "Demo: part payment." });
    if (!ok(r)) fail("record partial payment", r);
  }
  partialNote = " and one in part";
}
log(`✓ payments: one in full${partialNote} (receipts and allocations follow from the posting path)`);

// ---- a refund request on the full payment (idempotent on its key) -----------
r = await accountant.send("POST", `/payments/${fullPayment.id}/refunds`, {
  invoiceId: full.id,
  amountMinor: 250_000,
  reason: "Demo: development levy waived after payment.",
  idempotencyKey: `demo-refund-${stamp}`,
});
if (!ok(r)) fail("request a refund", r);
log(`✓ refund requested (${r.body.number ?? "awaiting approval"})`);

// ---- a settlement whose line is not ours -> a reconciliation case -----------
// Its content derives from the schedule, so importing it again is recognised
// (an import is idempotent on the file's hash) rather than duplicated.
const csv =
  "settlement_id,settled_on,currency,reference,amount,fee\n" +
  `DEMO-STL-${stamp},${String(schedule.dueDate ?? "").slice(0, 10) || "2026-10-01"},${opts.currency},DEMO-NOT-OURS-${stamp},12000.00,180.00\n`;
// PAYSTACK, with a reference no payment of ours carries: matched as UNMATCHED,
// which opens a numbered reconciliation case in the same transaction.
r = await accountant.sendRaw("POST", `/fees/settlements/import?provider=PAYSTACK&fileName=demo-settlement-${stamp}.csv`, csv, "text/csv");
if (!ok(r) && r.status !== 409) fail("import settlement", r);
log(`✓ settlement ${r.status === 409 ? "already imported" : "imported"} — its unmatched line is an RC- case on /fees/reconciliation`);

log("\nDemo finance data ready: /fees/schedules, /fees, /fees/refunds, /fees/settlements, /fees/reconciliation.");
