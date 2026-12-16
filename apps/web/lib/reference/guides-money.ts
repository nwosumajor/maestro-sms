import type { ModuleGuide } from "./guide-types";

// Money — school fees and the payment rails that collect them, the school's own
// subscription to the platform, and platform-sponsored scholarships.

export const MONEY_GUIDES: ModuleGuide[] = [
  {
    key: "fees",
    title: "Fees, invoices & payments",
    group: "Money",
    modules: ["fees"],
    roles: [
      { role: "Bursar / accountant (fee.manage)", does: "Fee items, invoices, payments (one at a time, or one payment across a pupil's invoices), plans, adjustments, settlement, reports, disputes; cancels an invoice with a reason — at once if nothing is paid on it, otherwise into the pupil's credit with a fee approver's approval; asks for money to be moved between a pupil's invoices." },
      { role: "Approver (fee.approve — bursar, principal, school admin)", does: "The second signature on large payments, every refund, every cashier entry, every discount or waiver, every move of money between invoices and every cancellation of an invoice that holds money." },
      { role: "Cashier (fee.payment.record)", does: "Records payments taken at the desk; every one waits for an approver; never records refunds." },
      { role: "Auditor (fee.read + security.audit.read)", does: "Reads every invoice, payment, report and the audit log; changes nothing and cannot request elevation." },
      { role: "Discount requester (fee.manage)", does: "Requests a pupil's standing discount and ends one; a fee approver approves it." },
      { role: "Schedule writer (fee.schedule.write — accountant, bursar, principal, school admin)", does: "Writes fee schedules (items, who pays each), submits them for approval, publishes them and generates the term's invoices; sets the invoice-number prefix." },
      { role: "Guardian / pupil", does: "Sees and pays their own invoices — card, bank transfer to a dedicated account, or mobile money; prepays credit." },
    ],
    summary:
      "Integer minor-unit money in the invoice's own currency; DRAFT → ISSUED → PARTIALLY_PAID → PAID; one posting path for every rail (card, dedicated account, mobile money, reconciliation) that refuses a currency mismatch; maker-checker on large payments, refunds and adjustments; disputes; the platform's convenience fee shown before paying.",
    paths: ["/fees", "/invoices", "/payments", "/students/:id/credit", "/students/:id/prepay", "/students/:id/virtual-account", "/students/:id/open-invoices", "/students/:id/payments", "/students/:id/statement", "/students/:id/statement.pdf", "/students/:id/pay/init", "/public/receipt", "/public/statement", "/receipts", "/operator/settlement-holds"],
    flows: [
      {
        title: "A term's fees, from one schedule",
        steps: [
          { who: "Schedule writer", text: "File charges under categories (tuition, boarding, levies) and read the school's own pickers — sessions, classes, routes, pupils — in one finance-scoped call.", routes: ["GET /fees/categories", "POST /fees/categories", "PATCH /fees/categories/:id", "GET /fees/schedules/options"] },
          { who: "Schedule writer", text: "Draft a schedule for a session or term with its due date; add items (required, or optional and charged only to whom its rules name) and rules on who it reaches — a class, a level, a stream, boarders, a transport route, new pupils, one pupil. Editable only while a draft.", routes: ["GET /fees/schedules", "POST /fees/schedules", "GET /fees/schedules/:id", "PATCH /fees/schedules/:id", "POST /fees/schedules/:id/items", "PATCH /fees/schedules/:id/items/:itemId", "DELETE /fees/schedules/:id/items/:itemId", "POST /fees/schedules/:id/rules", "DELETE /fees/schedules/:id/rules/:ruleId"] },
          { who: "Schedule writer", text: "Preview what publishing would do from live records — who would be billed, how much, who is already billed — then submit it.", routes: ["GET /fees/schedules/:id/preview", "POST /fees/schedules/:id/submit"] },
          { who: "Fee approver", text: "Approve it under Approvals — a DIFFERENT person, and only exactly what was submitted: a schedule changed after submission refuses the approval. Sent back for revision, its writer takes it back to a draft.", routes: ["POST /workflows/:id/review", "POST /fees/schedules/:id/take-back", "POST /fees/schedules/:id/reopen"] },
          { who: "Schedule writer", text: "Publish: one invoice per eligible pupil, each carrying the pupil's approved standing discounts as their own lines, , numbered by the school's own sequence, issued (families told) or left as drafts. Run it again to bill pupils who joined since — nobody is ever billed twice. Change a published schedule by making a new version; publishing it archives the old one and bills only pupils the old one did not.", routes: ["POST /fees/schedules/:id/publish", "POST /fees/schedules/:id/generate", "POST /fees/schedules/:id/new-version", "GET /fees/numbering", "PUT /fees/numbering"] },
        ],
      },
      {
        title: "A pupil's standing discount",
        steps: [
          { who: "Bursar", text: "Request a sibling, scholarship, staff-child or general discount, or a waiver, for a pupil for a session or one term — an amount off each bill or a percentage (capped if you like), on every item or one category. A sibling discount is checked for a guardian shared with another pupil on roll, a staff-child one for a guardian on the staff (or a named staff member, flagged for the approver to confirm). The same discount cannot be live twice.", routes: ["GET /fees/discounts/options", "GET /fees/discounts/pupils", "POST /fees/discounts", "GET /fees/discounts"] },
          { who: "Fee approver", text: "Approve it under Approvals — a DIFFERENT person, reading the terms, the period and what the request was checked against. The family is told it was agreed (not the reason).", routes: ["POST /workflows/:id/review"] },
          { who: "Schedule writer", text: "Every bill a fee schedule generates for the pupil in that period carries it as its own line; bills already raised are not changed (correct those with a credit note).", routes: ["POST /fees/schedules/:id/publish", "POST /fees/schedules/:id/generate"] },
          { who: "Bursar", text: "End it when it should stop — one person, since ending stops money being given away; or withdraw a request the approver sent back.", routes: ["POST /fees/discounts/:id/end", "POST /fees/discounts/:id/withdraw"] },
        ],
      },
      {
        title: "Bill",
        steps: [
          { who: "Bursar", text: "Maintain the fee catalogue.", routes: ["GET /fees/items", "POST /fees/items", "PATCH /fees/items/:id"] },
          { who: "Bursar", text: "Raise invoices (in the school's own currency) as DRAFT, issue them one by one or in bulk — families are notified on issue; cancel one raised in error. Each bill in the list names the pupil, admission number, class, what it is for and its balance; search finds a bill by the START or END of its number (“000123” finds INV-2026-000123), of any word of the pupil's name (“oka” finds Ada Okafor; “ada oka” narrows), or of the admission number.", routes: ["GET /invoices", "POST /invoices", "GET /invoices/:id", "POST /invoices/:id/issue", "POST /invoices/issue-bulk", "POST /invoices/:id/cancel", "GET /invoices/summary", "GET /fees/pupils"] },
          { who: "Bursar", text: "A payment plan: instalments that must sum exactly to the total; their states follow the payments actually posted.", routes: ["GET /invoices/:id/plan", "PUT /invoices/:id/plan"] },
          { who: "Bursar → approver", text: "Correct one issued bill with a discount or waiver; a DIFFERENT person decides it, and approval posts a negative line capped at what is outstanding and numbers it as a CREDIT NOTE from the school's own sequence (CN-2026-000014), printable by staff and the family.", routes: ["GET /invoices/:id/adjustments", "POST /invoices/:id/adjustments", "POST /fees/adjustments/:id/decide", "GET /fees/credit-notes/:id/document.pdf"] },
        ],
      },
      {
        title: "Get paid online",
        steps: [
          { who: "Guardian / pupil", text: "Fees (and each child on My children): per child, per currency — owed, overdue, not yet due, awaiting the school's approval, paid in the last 120 days, credit held, and the next bill due. Paid is what reached the bills (allocations), so a payment spread over several bills counts on each. Only the caller's own children, or a pupil themself.", routes: ["GET /fees/family-summary"] },
          { who: "Form teacher", text: "On the class roster, a “Fees overdue” marker beside each pupil with fees past their due date — the class’s named form teacher only, never an amount or a bill; the finance office holds the details. Each read is audited.", routes: ["GET /fees/class/:classId/status"] },
          { who: "Guardian / pupil", text: "Report a problem with this bill (on any bill, optionally about one payment on it): a numbered question (FQ-…) goes to the finance office — everybody who can answer is told. The family reads every answer in the thread, replies, and closes it when answered. Only about the family's own children's money; whose money it is comes from the bill or payment itself.", routes: ["POST /fees/queries"] },
          { who: "Finance office", text: "Fees → Family questions: every family's question, open ones oldest first, with how many are waiting on the school. Answer in the thread (the family is told, and reads it as from the school), or close it when resolved. A closed question takes nothing more — what was said is never edited.", routes: ["GET /fees/queries", "GET /fees/queries/:id", "POST /fees/queries/:id/reply", "POST /fees/queries/:id/close"] },
          { who: "Guardian / pupil", text: "Pay bills → on a child's card: choose several of the child's open bills (one currency) and pay them in ONE card checkout. It is named against the first bill and records every bill it covers; when the money arrives — by webhook, on return from the card page, or found by the reconciliation sweep — it is spread over the bills in the order shown, each taking what it still owes. A bill paid or cancelled meanwhile takes nothing (the rest is an overpayment on the first open bill, and finance is told).", routes: ["GET /fees/family/:studentId/bills", "POST /students/:id/pay/init"] },
          { who: "Guardian", text: "See which ways to pay are available for this invoice, then pay by card (hosted checkout; USD invoices go to Stripe), and come back to a verified receipt.", routes: ["GET /invoices/:id/pay/availability", "POST /invoices/:id/pay/init", "POST /invoices/:id/pay/confirm"] },
          { who: "Guardian", text: "Mobile money (M-Pesa, MTN MoMo, Airtel) where the school's country has it: choose a provider, approve the prompt on the phone, and the page follows the status.", routes: ["GET /payments/mobile-money/options", "POST /payments/mobile-money/charge", "GET /payments/mobile-money/status"] },
          { who: "Gateway", text: "Signed webhooks and mobile-money callbacks post the payment through the one settlement path — idempotent on the gateway reference; a callback is a doorbell, the amount comes from the school's own record.", routes: ["POST /payments/webhook", "POST /payments/mobile-money/callback/:provider", "PUT /payments/mobile-money/callback/:provider"] },
          { who: "Bursar", text: "A dedicated bank account per pupil — transfers credit the oldest unpaid invoice automatically.", routes: ["GET /students/:id/virtual-account", "POST /students/:id/virtual-account"] },
          { who: "Guardian / bursar", text: "Credit: prepay online (pupil or linked guardian only); credit is applied automatically to open bills when it arrives and to each bill as it is issued; apply any remainder to an invoice by hand; move an overpayment to credit.", routes: ["GET /students/:id/credit", "POST /students/:id/prepay/init", "POST /invoices/:id/apply-credit", "POST /invoices/:id/overpayment-to-credit"] },
        ],
      },
      {
        title: "Record and approve payments",
        steps: [
          { who: "Bursar", text: "Record a cash, transfer or cheque payment — at or above the school's threshold it waits for a second signature and does not move the balance yet. Money received only: a refund is asked for on the payment it returns (below).", routes: ["GET /invoices/:id/payments", "POST /invoices/:id/payments"] },
          { who: "Finance office", text: "A REFUND is asked for on the payment it returns (the payment page's Refunds section): how much, off which invoice, why, and how it goes back — to the card that paid, through the card provider, or paid out by the school. What can be refunded is the payment's money on that invoice, less any charge marked non-refundable (counted as paid first), less every open refund — an open request HOLDS its amount, so two cannot take the same money. Money moved to the pupil's credit is not refunded here. A different fee approver decides it under Approvals, and the amount is checked again then. One form sent twice is one request.", routes: ["GET /payments/:id/refunds", "POST /payments/:id/refunds"] },
          { who: "Finance office (fee.refund.process)", text: "Refunds → To send: record a payout the school made (how, and the transfer or voucher reference), or send a card refund to the provider. Only then is the refund written to the ledger, the invoice's balance moved and the family told; a payment refunded in full has its receipt voided. A card refund sits With the card provider until the provider says processed or failed — asked hourly, or at once with Check — and is never assumed to have failed: do not pay one of those by hand. A failed or approved one can be cancelled, which releases what it held.", routes: ["GET /fees/refunds", "POST /fees/refunds/:id/payout", "POST /fees/refunds/:id/send", "POST /fees/refunds/:id/check", "POST /fees/refunds/:id/cancel"] },
          { who: "Platform operator", text: "The hourly sweep that asks the card provider about every refund still in flight, on demand (Jobs console).", routes: ["POST /fees/refunds/recovery/run"] },
          { who: "Finance office (fee.reconcile.read / manage)", text: "Fees → Settlements: what each payment provider actually paid into the school's bank. Import the provider's settlement report re-shaped into the platform's template (download it from the page) — one row per charge: settlement id, settled day, currency, reference, amount, fee, in ordinary money. A file with any bad line imports nothing, and every bad line is named; the same file twice is the first import; a settlement already held is skipped and named. Every charge is matched against the ledger by its reference: matched, a different amount than was charged (the gap shown), held but not posted, another currency, ours but not a bill (a credit purchase or form fee), settled twice, or not ours at all. Match again after the ledger moves. Nothing here moves money.", routes: ["GET /fees/settlements", "GET /fees/settlements/:id", "POST /fees/settlements/import", "POST /fees/settlements/:id/rematch"] },
          { who: "System", text: "Once switched on (PAYSTACK_SETTLEMENT_SYNC=on, after a few days of PAYSTACK_SETTLEMENT_SYNC=dry-run — which reports what it would record or hold and writes nothing — have agreed with the Paystack dashboard), the platform pulls Paystack's FINISHED settlements daily — once for the whole platform — and records each for the school whose subaccount it was paid to, matched the same way. Whose a charge is comes from the platform's own records (the attempt, payment, credit purchase or form fee its reference names), never from Paystack's listing: one charge that is another school's, or split to another subaccount, holds the WHOLE settlement for the operator and no school sees any of it. Settlements paid to the platform's own account are nobody's here. A settlement whose charges could not all be read is retried, not held.", routes: ["POST /fees/settlements/sync/run"] },
          { who: "System", text: "Every settled charge the books do not explain becomes a numbered reconciliation case (RC-…) the moment its settlement is recorded — by an import or the daily pull — with what was expected, what was settled and the money at issue, fixed for good. Match again closes a case the books now explain, and replaces one whose charge has a different problem with a new case saying so. A settlement the PROVIDER reports (the daily pull) that covers a card payment closes its \"not yet settled\" case; one in a FILE somebody imported holds those cases for a DIFFERENT fee approver to confirm the file (one Approvals item for the file), and a rejection returns them to work.", routes: ["POST /fees/settlements/:id/rematch"] },
          { who: "Finance office", text: "Fees → Reconciliation: every open case by age (with the money at issue per currency), owner and kind, oldest first — the figures at the top count every open case whatever the list is filtered to. Give each case an owner (somebody still at the school who can work reconciliation; they are told), or open one by hand for a card payment no settlement has covered.", routes: ["GET /fees/reconciliation/summary", "GET /fees/reconciliation/cases", "GET /fees/reconciliation/cases/:id", "GET /fees/reconciliation/assignees", "POST /fees/reconciliation/cases", "POST /fees/reconciliation/cases/:id/assign"] },
          { who: "Finance office", text: "Close a case by saying what it was — explained, our records corrected, or the provider corrected it — in a note that is the record of how it ended; a closed case never changes. A case about money the school has NOT received — a card payment never settled, or a charge settled short — closes only on a DIFFERENT fee approver's word (sent with how it ended, decided under Approvals), because closing it says the missing money is accounted for. Money that will not be recovered or explained is written off only by a DIFFERENT fee approver, under Approvals; while that waits the case cannot be closed round them. Nothing here moves money: the books are corrected on the payment itself.", routes: ["POST /fees/reconciliation/cases/:id/resolve", "POST /fees/reconciliation/cases/:id/write-off"] },
          { who: "Finance office", text: "Fees → Settlements → Card payments not yet settled: Paystack card payments from the last 90 days that no settlement has covered, 5 days or more after they were taken — the money that should have arrived and has not. Shown only once this school's settlements are being pulled.", routes: ["GET /fees/settlements/unsettled"] },
          { who: "Platform operator", text: "Operator → Held settlements: the settlements the pull refused, oldest first, with why and the charges involved. Fix the cause (a subaccount re-mapped, a mis-filed charge explained), say what was done, and the next pull tries again. No school can read a hold — it may name other schools' charges.", routes: ["GET /operator/settlement-holds", "POST /operator/settlement-holds/:id/resolve"] },
          { who: "Approver", text: "Work the queue oldest first; approve or reject (the person who recorded it cannot). A payment whose bank / slip reference is already on another payment says so beside it — usually the same money keyed twice.", routes: ["GET /fees/payments/pending", "POST /payments/:id/approve", "POST /payments/:id/reject"] },
          { who: "Cashier", text: "The cash desk (/fees/cashier): find the pupil by name, take the payment, and at the end of the day count the till against what you keyed — per currency, method and status (posted, waiting for approval, rejected), on the school's own day. Online payments are not the desk's. A cashier sees their own till; the finance office can open anyone's.", routes: ["GET /fees/pupils/search", "GET /fees/cashier/day"] },
          { who: "Cashier → approver", text: "Attach proof of payment — a teller slip or a transfer screenshot — to a payment you keyed (the office can add to any). The server reads the file before recording it (PDF, JPEG or PNG; within size) and audits its hash; the approver's queue says how many are attached, and opening one is audited. Nothing attached is ever removed.", routes: ["POST /payments/:id/evidence/presign", "POST /payments/:id/evidence/confirm", "GET /payments/:id/evidence/:evidenceId"] },
          { who: "Anyone who can see it", text: "A receipt for every payment received, issued when it posts and numbered from the school's own sequence (RCT-2026-000001) — the same number on the PDF, the payment page and the journal export; and the invoice itself as a PDF (a draft only to staff). A refund or applied credit is not a receipt.", routes: ["GET /payments/:id/receipt.pdf", "GET /invoices/:id/document.pdf"] },
          { who: "Bursar → approver", text: "Void a receipt that should not stand — lost or misprinted (with a replacement: a new number and code), or the money was handed back (with none). A DIFFERENT fee approver decides under Approvals and the receipt is checked again then; the old receipt stays and answers VOID if anyone checks it, the family is told which receipt to keep, and the payment itself never changes.", routes: ["POST /receipts/:id/void", "POST /workflows/:id/review"] },
          { who: "Family / finance", text: "A pupil's account statement (Account statement on any invoice): one account per currency — the opening balance, every bill as issued, later charges (a late fee) and credit notes, payments with their receipt numbers, moves between the pupil's bills or into credit, cancellations — with a running balance and the closing one, over any period on the school's own calendar. Payments awaiting approval and credit held are shown beside the balance, not in it. Download as a PDF. The pupil, their guardians and the finance office only.", routes: ["GET /students/:id/statement", "GET /students/:id/statement.pdf"] },
          { who: "Anyone holding a receipt", text: "Check it against the school's own record: the receipt's QR (or its 12-character code at /verify/receipt) shows the number, amount, date, pupil and invoice — nothing else — or says it was voided. No sign-in; another school's code, or a wrong one, simply finds nothing.", routes: ["GET /public/receipt/verify/:slug/:code"] },
          { who: "Anyone holding a statement of account", text: "Check it against the school's own record: the statement PDF's QR (or its 12-character code at /verify/statement) shows the pupil, the period and the figures it printed — opening, charged, paid, closing — so an altered copy is caught by comparison. The same statement downloaded again keeps the same code. No sign-in; another school's code, or a wrong one, finds nothing.", routes: ["GET /public/statement/verify/:slug/:code"] },
          { who: "Guardian / bursar", text: "Every online checkout opened on the invoice — who started it, for how much, and whether money arrived, is still awaited, was abandoned or could not start. A checkout is recorded before the gateway is asked, and a second click hands back the same one instead of opening another.", routes: ["POST /invoices/:id/pay/init", "GET /invoices/:id/attempts"] },
        ],
      },
      {
        title: "Where money goes — one payment across invoices, moves, cancelling into credit",
        steps: [
          { who: "Bursar / cashier", text: "A family pays for several bills at once: open the pupil's open invoices (per currency, with what each still owes after money awaiting approval), then record ONE payment — applied oldest due first, or to the invoices ticked in the order ticked. Anything more than they owe becomes the pupil's credit only if the recorder ticks it, so a mistyped amount is refused. A cashier's payment, or one over the school's threshold, waits for approval and is placed then. One receipt names each bill.", routes: ["GET /students/:id/open-invoices", "POST /students/:id/payments"] },
          { who: "Finance", text: "A payment's own page: where its money is now on each invoice, and every allocation row oldest first — a move never edits a row, it cancels it with a minus row naming it.", routes: ["GET /payments/:id"] },
          { who: "Bursar → approver", text: "Money keyed against the wrong bill: ask to move part of a payment to another of the same pupil's open invoices, in the same currency. A DIFFERENT fee approver decides under Approvals; it is checked again then, and refused — changing nothing — if it no longer fits. The family is told.", routes: ["POST /payments/:id/reallocate", "POST /workflows/:id/review"] },
          { who: "Bursar → approver", text: "Cancel an invoice that holds money: the request says how much will move into the pupil's credit; a DIFFERENT fee approver approves it, and if the money on it changed meanwhile it is refused. An invoice holding nothing is cancelled at once. A payment still awaiting approval blocks both.", routes: ["POST /invoices/:id/cancel"] },
        ],
      },
      {
        title: "Settlement, reconciliation and disputes",
        steps: [
          { who: "Bursar", text: "Request the settlement bank (resolved by the gateway, the name confirmed) — it takes effect only when a DIFFERENT fee approver approves it under Approvals, and every fee approver is told — and choose who bears the convenience fee.", routes: ["GET /fees/settlement", "PUT /fees/settlement", "GET /fees/settlement/banks", "POST /fees/settlement/resolve", "PUT /fees/settlement/fee-bearer"] },
          { who: "System", text: "Reconcile the gateway's settled charges against the ledger daily and post any webhook that was lost; recover stranded mobile-money payments hourly.", routes: ["POST /fees/reconciliation/run", "POST /payments/mobile-money/recovery/run"] },
          { who: "Operator", text: "The webhook inbox: every card-gateway delivery is recorded with what became of it (processed, or failed and why); a redelivery of one already processed is not run again. Replay a failed or stuck one through the webhook's own path — a payment already recorded is never recorded twice.", routes: ["GET /operator/gateway-events", "POST /operator/gateway-events/:id/replay"] },
          { who: "Bursar", text: "Card disputes: see each with its evidence deadline, respond. A LOST dispute on a fee payment is taken off the bill it paid by the system, in the same moment it is recorded — the bill is owed again, the receipt voided if all of it went, unsent refunds of it cancelled — and the dispute shows what came off and anything that could not.", routes: ["GET /fees/disputes", "GET /fees/disputes/:id", "POST /fees/disputes/:id/respond"] },
        ],
      },
      {
        title: "Reports and fee operations",
        steps: [
          { who: "Finance office / auditor / board", text: "Fees → Reports → any of eight: the invoice register, outstanding by class, payment methods, discounts & waivers, credit balances, refunds, reconciliation exceptions and fee-category performance. A period of the school's calendar days (the end day included) or \"as at now\"; every figure in its own currency with a total per currency over EVERY matching row (never the page on screen); and the same rows as a CSV, money in the currency's own units. Read with fee.report.read — never a family.", routes: ["GET /fees/finance-reports/:key", "GET /fees/finance-reports/:key/export.csv"] },
          { who: "Leadership", text: "Receivables ageing and collection; revenue by source; the journal export.", routes: ["GET /fees/reports", "GET /fees/revenue-by-source", "GET /fees/export/journal.csv"] },
          { who: "Bursar", text: "The late-fee policy (applied once per overdue invoice by a daily sweep) and the overdue reminder run. On the same card only a fee approver may change the payment-approval threshold: lowering it applies at once, raising it waits for a second fee approver.", routes: ["GET /fees/late-fee-config", "PUT /fees/late-fee-config", "POST /fees/reminders/run"] },
        ],
      },
    ],
    rules: [
      "Money is stored in the currency's minor units and scaled by the currency, never by 100 — eleven catalogued currencies have no decimal subdivision.",
      "There is no exchange rate in the platform: a payment in another currency is refused, never converted.",
      "An unset approval threshold means EVERY payment is reviewed; an unset late fee or library fine means zero.",
      "At most one live invoice per pupil per fee schedule (every version of it) — a database constraint, so a re-run or a race cannot double-bill.",
      "A standing discount is applied only when a schedule GENERATES a bill, never to a bill already raised; percentages are basis points, rounded down per line, and stacked discounts can never take a line below zero.",
    ],
  },
  {
    key: "billing",
    title: "Your subscription",
    group: "Money",
    modules: [],
    roles: [
      { role: "Principal / school administrator (billing.manage)", does: "Chooses the plan and billing cycle, pays, buys add-ons and message credits, turns on auto-renew." },
      { role: "Board / accountant (billing.read)", does: "Sees status, payments, receipts and storage." },
    ],
    summary:
      "The school's own plan: per active pupil, by term or by session (15% less than term by term), add-on modules priced per seat and prorated, message credits for SMS and WhatsApp, referrals, grace and dunning. Lapsing never deletes anything — paying restores the plan at once.",
    paths: ["/billing", "/legal", "/notifications/credits"],
    flows: [
      {
        title: "Choose and pay",
        steps: [
          { who: "Principal", text: "See the plan, status, quotes and currencies; accept the terms; check out (password re-confirmed); return to a verified payment.", routes: ["GET /billing", "GET /billing/status", "GET /legal/acceptance/status", "POST /legal/acceptance", "POST /billing/checkout/init", "POST /billing/payments/verify"] },
          { who: "Principal", text: "Settle the seat top-up for pupils added mid-period; turn auto-renew on or off.", routes: ["POST /billing/true-up/init", "PUT /billing/auto-renew"] },
          { who: "Accountant", text: "Download a receipt for any subscription payment.", routes: ["GET /billing/payments/:id/receipt.pdf"] },
        ],
      },
      {
        title: "Add-ons, credits and referrals",
        steps: [
          { who: "Principal", text: "Buy one module without changing plan (prorated to the time left), or cancel it.", routes: ["GET /billing/addons", "POST /billing/addons/:module/init", "POST /billing/addons/:module/cancel"] },
          { who: "Principal", text: "Buy message credits for SMS/WhatsApp; see the credit ledger; verify a credit purchase.", routes: ["GET /billing/credits", "POST /billing/credits/checkout", "GET /notifications/credits/ledger", "POST /notifications/credits/verify"] },
          { who: "Principal", text: "Generate a referral code — both schools get a free term at the referred school's first payment.", routes: ["GET /billing/referral", "POST /billing/referral/code"] },
        ],
      },
      {
        title: "Renewal and lapse",
        steps: [
          { who: "System", text: "Daily dunning: lapsed subscriptions move to PAST_DUE after grace and the school runs on the Standard core until paid; auto-renew charges the saved card just before the period ends.", routes: ["POST /billing/dunning/run"] },
          { who: "Gateway", text: "Stripe and Paystack webhooks apply subscription payments; message-credit deliveries are confirmed and reconciled.", routes: ["POST /billing/stripe/webhook", "POST /notifications/credits/delivery-status", "POST /notifications/credits/reconcile/run"] },
        ],
      },
    ],
  },
  {
    key: "scholarships",
    title: "Scholarships",
    group: "Money",
    modules: [],
    roles: [
      { role: "Pupil / guardian / teacher", does: "Request or apply on a pupil's behalf; the guardian's approval is their consent." },
      { role: "Class supervisor → guardian → principal", does: "The school's three approval stages." },
      { role: "Platform owner", does: "Runs programmes, the qualifying exam, results and awards." },
    ],
    summary:
      "Platform-sponsored scholarships open to every school: a school-side approval chain with guardian consent, verified signals (grades, attendance, fees, discipline) for a human to judge, a qualifying exam, and awards credited against the pupil's fee invoice in the matching currency.",
    paths: ["/scholarships"],
    rules: [
      "Scholarship exams use the same offline exam room and the same sync rules as CBT, through POST /scholarships/sittings/:id/sync.",
    ],
    flows: [
      { title: "Exam answers given offline", steps: [{ who: "Candidate", text: "The same offline exam room as CBT: answers kept on the device and sent in one batch when the connection returns.", routes: ["POST /scholarships/sittings/:id/sync"] }] },
      {
        title: "Apply",
        steps: [
          { who: "Pupil / teacher / guardian", text: "Open the portal, start an application, edit it, submit it.", routes: ["GET /scholarships/portal", "POST /scholarships/applications", "PUT /scholarships/applications/:id", "POST /scholarships/applications/:id/submit"] },
          { who: "Supervisor → guardian → principal", text: "Each stage decides; the guardian's approval is their consent to share the record; the principal forwards it to the sponsor.", routes: ["POST /scholarships/applications/:id/consent", "POST /scholarships/applications/:id/decision", "GET /scholarships/school-applications"] },
        ],
      },
      {
        title: "Run a programme (platform owner)",
        steps: [
          { who: "Owner", text: "Create programmes, question banks and questions; copy questions into a programme.", routes: ["GET /scholarships/programs", "POST /scholarships/programs", "PUT /scholarships/programs/:id", "GET /scholarships/subjects", "GET /scholarships/banks", "POST /scholarships/banks", "GET /scholarships/banks/:id", "PUT /scholarships/banks/:id", "DELETE /scholarships/banks/:id", "POST /scholarships/banks/:id/save", "POST /scholarships/banks/:id/reopen", "GET /scholarships/questions", "POST /scholarships/questions", "PUT /scholarships/questions/:id", "DELETE /scholarships/questions/:id", "GET /scholarships/programs/:id/questions", "POST /scholarships/programs/:id/questions/copy"] },
          { who: "Owner", text: "Review the cross-school queue; shortlist, reject or decide in bulk.", routes: ["GET /scholarships/applications", "POST /scholarships/applications/:id/review", "POST /scholarships/applications/decide-bulk", "GET /scholarships/programs/:id/school-spread"] },
          { who: "Owner → candidates", text: "Announce the exam; qualified candidates sit it online.", routes: ["POST /scholarships/programs/:id/announce-exam", "GET /scholarships/programs/:id/paper.pdf", "GET /scholarships/programs/:id/answer-key.pdf", "GET /scholarships/exams/:programId/papers", "POST /scholarships/exams/:programId/start", "GET /scholarships/sittings/:id", "POST /scholarships/sittings/:id/answer", "POST /scholarships/sittings/:id/answer-theory", "POST /scholarships/sittings/:id/integrity", "POST /scholarships/sittings/:id/submit"] },
          { who: "Owner", text: "Collect and record scores, publish (or unpublish) results; award the best three — credited against the pupil's fee invoice when the currencies match — or revoke.", routes: ["POST /scholarships/programs/:id/collect-results", "POST /scholarships/programs/:id/scores", "POST /scholarships/programs/:id/publish-results", "POST /scholarships/programs/:id/unpublish-results", "POST /scholarships/applications/:id/award", "POST /scholarships/applications/:id/revoke", "GET /scholarships/results"] },
        ],
      },
    ],
  },
];
