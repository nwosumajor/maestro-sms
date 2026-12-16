---
paths:
  - "apps/api/src/fees/**"
  - "apps/api/src/payments/**"
  - "apps/api/src/billing/**"
  - "apps/api/src/scholarship/**"
  - "apps/web/components/fees/**"
  - "apps/web/components/billing/**"
  - "apps/web/app/**/fees/**"
  - "apps/web/app/**/billing/**"
  - "apps/web/app/for-owners/**"
  - "packages/types/src/currency.ts"
  - "packages/types/src/modules.ts"
  - "docs/SCHOOL_OWNER_PROPOSAL.md"
---

# Money, payments, billing and pricing

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

- **MOBILE MONEY — BUILT** (`apps/api/src/payments/mobile-money.*`, `mobile_money_intent`,
  migration `20261120000000`, rls/101, web `MobileMoneyButton`). M-Pesa (Daraja STK
  push), MTN MoMo (Collections) and Airtel Money (Airtel Africa Open API) — all
  three implemented. `MOBILE_MONEY_COVERAGE` in `@sms/types` is a DATA table — a new
  country is a row, never a branch — and the school's REGION picks the rails.
  // GOTCHA #0, and the reason `*-wire.spec.ts` exists: **NO MOBILE-MONEY SANDBOX
  HAS EVER BEEN EXERCISED** (no credentials, no public callback URL) — Paystack's
  has, for the OUTBOUND half only; see Online payments. These three rails are
  instead pinned against each provider's PUBLISHED contract, using their real
  documented callback bodies. Doing that found six money-losing defects that every
  unit test had passed over, because a fixture shaped like our own code only proves
  the code is self-consistent. **The three rails disagree about almost everything,
  and each disagreement was a bug:** Daraja never echoes `AccountReference` (match
  on `CheckoutRequestID`), MTN does echo it (`externalId`) and calls back by **PUT**,
  Airtel wants a **NATIONAL** msisdn while the other two want international, MTN
  authenticates with Basic and Airtel with a JSON POST, MTN's success is **202 with
  an empty body** and Airtel's is a **200 carrying `success:false`** on failure.
  Assume nothing carries across rails. Before switching a school on, run that
  provider's sandbox — the wire tests are necessary, not sufficient.
  // GOTCHA, and the reason the intent table exists: **M-Pesa and MTN callbacks are
  UNSIGNED**, unlike Paystack/Stripe. A callback is a doorbell, never a source of
  amounts: we write `MobileMoneyIntent` (school, invoice, amount) BEFORE the prompt
  goes out and settle from OUR figure. Settlement goes through the existing
  `InvoiceSettlementService` — no second posting path — so it is idempotent on our
  reference and cannot disagree with the card rail. Callbacks ALWAYS answer 2xx; a
  non-2xx makes a rail retry forever.
  // GOTCHA #2: it lives in its OWN module. `NotificationModule` imports
  `PaymentsModule`, so a rail in PaymentsModule that imports `SettlementModule`
  (which imports NotificationModule) is a CYCLE and Nest will not boot — and 1,402
  unit tests, the typecheck and the web build all stayed green, because none of them
  builds the module graph. `test/payments/module-graph.spec.ts` now pins it.
  // GOTCHA #3: `/api/health` is the WEB tier's probe and answers 200 with the API
  DOWN. Use `/api/public/plan-pricing` to prove the API is actually up.
- **Money is scaled by the CURRENCY, never by 100** (`packages/types/src/currency.ts`).
  The platform stored integer minor units and divided by 100 everywhere — right for
  NGN/GHS/KES/ZAR/USD/GBP, and 100× WRONG for the CFA franc and every other
  zero-decimal currency: 11 of the 29 African countries in the catalogue. Use
  `formatMoney` / `toMajor` / `toMinor`; `minorUnits()` asks Intl rather than a
  hand-kept table. // GOTCHA: `CURRENCIES` (what the platform can EXPRESS for its
  own billing) is NOT the same question as `planCurrencies()` (what it can SELL in
  — needs a price list AND a rail). `PLAN_PRICING_BY_CURRENCY` is PARTIAL, an
  operator `plan_price` row can open a new currency, and `PlanPricingService
  .effective()` refuses a currency with no prices rather than quoting zero. A
  school's FEE currency is a free-form ISO code on `school.currency` and is a
  separate thing again.
  // GOTCHA: the READING half of this was fixed long before the WRITING half.
  Components were given `useFormat()` and comments about "the SCHOOL's currency,
  not the platform's", and still sent `Math.round(Number(x) * 100)` two lines
  below — so a school was shown its francs correctly and stored a hundred times
  what the bursar typed. Fourteen sites: salary, staff loans, fee items, invoice
  lines, adjustments, credits, instalments, late fees, admission fees, transport
  costs. `minorFrom`/`majorFrom` in `lib/format.ts` are the missing direction and
  ride `useFormat()` beside `money`; where a row carries its OWN currency the
  helper follows that. The PUBLIC directory had no session to read a region from
  and hard-coded `en-NG`/NGN for every school, so `PublicSchoolDto` now carries
  `currency`. Gate:
  `apps/web/lib/__tests__/money-is-not-divided-by-a-hundred.test.ts` fails the
  build on a literal 100 near a money word, with a named exemption per genuine
  platform-currency site.
- **A NAIRA CONSTANT IS NOT A RULE FOR EVERY SCHOOL.** Two figures were written
  in kobo and applied whatever `school.currency` says. The maker-checker
  threshold `PAYMENT_APPROVAL_THRESHOLD_MINOR` (5,000,000) is ₦50,000 as
  intended and **£50,000 in a British school** — a two-person rule that never
  fires, degrading in SILENCE while /fees and the manual go on promising it; and
  the library's `FINE_PER_DAY_MINOR` (5,000) is ₦50 a day and **£50 a day** on a
  family's invoice for an overdue reading book. There is no FX rate in this
  platform and inventing one to convert a control would be worse than the bug,
  so the school states the figure: `school.paymentApprovalThresholdMinor` and
  `school.libraryFinePerDayMinor` (both NULLABLE, migration `20261231000000`, on
  the /fees/reports money-policy card, step-up + privileged write).
  // GOTCHA: **the two fail-safes point in OPPOSITE directions and that is the
  whole point.** An unset CONTROL tightens — every payment is reviewed until a
  figure is set — because a control that relaxes when unset stops protecting. An
  unset CHARGE goes to ZERO, because a charge that guesses bills a family.
  Golden Rule #7 read properly is "the more restrictive option", and which
  option is more restrictive depends on who the rule is pointed at; hence two
  named resolvers (`effectivePaymentApprovalThresholdMinor` /
  `effectiveLibraryFinePerDayMinor`) rather than one shared "default for this
  currency" helper. A school on the platform's own currency is UNCHANGED, so
  nothing moves for anyone already live. `paymentNeedsApproval` now takes a
  REQUIRED `thresholdMinor` — a required parameter is a search for every caller
  relying on the default, the same trick that found the Paystack currency sites.
- **A GATEWAY IS ALWAYS TOLD THE CURRENCY** (`PAYSTACK_CURRENCIES` /
  `paystackCanSettle` in `currency.ts`). Omit it and the rail charges in ITS OWN
  account currency: `transaction/initialize` was never sent one, and **27 of the
  29 catalogued currencies routed to Paystack**, so a Ghanaian school's GHS 5,000
  invoice charged the parent **NGN 5,000** — about a tenth — while settlement
  marked the invoice PAID. School underpaid, ledger says otherwise, nothing
  logged. `PaystackService` now REFUSES a currency the rail cannot settle
  (NGN/GHS/ZAR/KES/USD) instead of defaulting, and names it on every call
  including saved-card renewals; the refusal points the payer at mobile money,
  which covers most of the countries it rejects. The check lives in the SERVICE,
  not at seven call sites. // GOTCHA: making `currency` a required field is what
  found them — a required parameter is a search for every caller that was
  relying on a default.
- **EVERY rail is reconciled, and settlement REFUSES a currency mismatch.**
  `InvoiceSettlementService.applyOnlinePayment` takes a required `currency` and
  compares it to the invoice BEFORE posting (before the idempotency check, so a
  mismatch is never masked as a duplicate). It is the ONE posting path, so this one
  guard covers card, mobile money, dedicated-NUBAN, both verify-on-return paths,
  the reconciliation sweep and any rail not yet written. A refusal leaves the
  invoice OPEN and logs at ERROR — recoverable; posting is not, since nothing
  revisits a settled invoice. Both gateway LISTINGS and verifies now report the
  charge currency (they did not, so reconciliation could not have checked even if
  it wanted to). // GOTCHA: **Stripe reports currency lower-case** (`"usd"`); the
  adapters uppercase at the boundary. // GOTCHA: the receipt formatter still did
  `minor / 100` under a hard-coded `en-NG`, printing a CFA-franc receipt at a
  HUNDREDTH of its value — on the one path every payer reads. Uses `formatMoney`.
- **MOBILE MONEY HAS A RECOVERY SWEEP** (`MobileMoneyService.recoverPending`,
  hourly BullMQ + `POST /payments/mobile-money/recovery/run` behind
  `fee.reconcile.run`). A mobile-money callback is unsigned, delivered ONCE,
  best-effort, and is the only thing that says a payment succeeded — lose one and
  the payer is debited while the invoice stays open FOREVER. The card rails had a
  reconciliation sweep for exactly this; mobile money, the less reliable rail, had
  none, and no contract test would ever find it. Each adapter implements
  `getStatus` (Daraja `stkpushquery`, MTN `GET /requesttopay/{id}` — which is WHY
  the X-Reference-Id had to be a derived, valid UUID — Airtel's enquiry, keyed on
  OUR id). Rules: PENDING means ask again, never settle or fail; > 3 days is
  EXPIRED (not FAILED — money may still have moved) and expiry runs BEFORE the
  rail check, or intents on a decommissioned rail never close; recovery and the
  callback share ONE `applyReading`, so they cannot disagree; one rail being down
  does not stall the others. Hourly, not daily, because a card gateway retries a
  failed webhook for days and a mobile-money rail does not retry at all.
  Migration `20261121000000` adds the `(status, createdAt)` index the cross-tenant
  sweep needs — verified as an Index Scan, not a seq scan.
- **Webhook signatures: the security properties are in `card-rails-wire.spec.ts`.**
  Paystack HMAC-SHA512s the RAW BODY (`rawBody: true` in `main.ts` +
  `RawBodyRequest`; verifying a re-serialised JSON silently breaks). Stripe
  HMAC-SHA256s `${t}.${rawBody}` and the timestamp is INSIDE the signature — the
  staleness check is the only replay protection, since a captured event stays
  validly signed forever. // GOTCHA: **Stripe sends MULTIPLE `v1` signatures
  during a webhook-secret rotation** (`t=…,v1=new,v1=old`); reading the header
  into a `Map` keeps only the LAST, so every payment in the rotation window was
  rejected as a bad signature. Accept the event if ANY `v1` matches. Both rails
  length-guard before `timingSafeEqual`, which THROWS on a length mismatch —
  unguarded, a short signature is a 500 rather than a 401.
## Subscription / module entitlements (platform billing layer) — BUILT
- A SECOND, orthogonal gate above RBAC: which product MODULES a school's
  subscription enables. super_admin-owned (schools can't self-upgrade). Source of
  truth in `@sms/types/modules.ts`: `MODULES` keys, `MODULE_CATALOG`, named tiers
  `PLANS` (STANDARD|PREMIUM|ULTIMATE|ENTERPRISE) → `PLAN_MODULES` bundles, `ModuleOverrides`
  (per-school force-on/off), and the pure `resolveModules(plan, overrides)`.
- Storage: `SchoolSubscription` (tenant-scoped, RLS `22_subscription_rls.sql`,
  migration `20260629000000_subscription`) — `plan` + `overrides` JSON, one row per
  school. NO row ⇒ `DEFAULT_PLAN` = the **STANDARD floor (fail-closed)** — a data
  gap under-provisions to core teaching, never gives away the full suite. Every
  school gets an explicit row: onboarding stamps `currentPeriodEnd = now +
  SUBSCRIPTION_TRIAL_DAYS(30)` so dunning eventually fires; the seed writes an
  ENTERPRISE row for the demo. Backfill rows for row-less schools before
  deploying the fail-closed default onto an existing DB. **Tier PRICING is
  operator-set**: global RLS-exempt `plan_price` (migration `20260726000000`,
  `rls/46` — app role SELECT-only; writes via the privileged client);
  `PlanPricingService.effective()` merges rows over the `PLAN_PRICING` defaults
  (60s cache) and feeds quotes, checkout, and PUBLIC `GET /public/plan-pricing`
  (the landing page derives prices from it — marketing can't drift from the
  bill). `GET/PUT /operator/pricing` (`platform.operate`; PUT step-up +
  audited). An **AppShell renewal banner** (light `GET /billing/status`) nudges
  `billing.read` staff at ≤14 days / expired / PAST_DUE. The parent-fees
  Paystack webhook is **idempotent on the gateway reference** (a retried
  charge.success can't double-credit an invoice).
- Enforcement: controllers carry `@RequireModule(MODULES.X)` (class-level);
  `PermissionGuard` resolves the school's effective modules via
  `ModuleEntitlementService` (foundation, TEN-MINUTE cache — `CACHE_TTL_MS =
  600_000`, not the 30s this line used to claim; invalidation fans across ECS
  tasks via `RedisPubSubService` — see Live push in `.claude/rules/games.md`, which is why the TTL can be
  long, but a plan changed DIRECTLY in the database takes up to ten minutes) and returns **404** if the
  module is off — orthogonal to `@RequirePermission`, before the permission check.
  ALWAYS-ON (untagged) controllers: foundation/auth, security, privacy,
  notifications, admin dashboard, operator, **billing**. The public `/apply` intake
  is `@Public` so it bypasses the gate regardless of the admissions module.
- super_admin surface: `GET/PUT /operator/tenants/:schoolId/subscription`
  (`platform.operate`, audited; cache invalidated on write). Web: `/operator`
  shows each tenant's plan + a `SubscriptionManager` (tier select + per-module
  toggles); the AppShell nav hides modules not in the plan (modules ride the JWT
  session, set at login from `/auth/login`). Adding a module = a key in
  `@sms/types` + `@RequireModule` on its controller + a nav `module:` tag.
- **TIERS REPACKAGED + ADD-ON SKUs (Aug 2026).** Each tier is now one sentence:
  STANDARD (10) *teach, register, BILL*; PREMIUM (+9) *oversight, assessment,
  engagement*; ULTIMATE (+6) *the whole pupil and the physical school*;
  ENTERPRISE (+2) *running a school as a business* — payroll and the group
  console. // GOTCHA: **FEES was in PREMIUM, so the entry tier could not raise an
  invoice — and the take-rate is earned ONLY where fees are collected.** The
  cheapest schools, of which there are most, generated no transaction revenue and
  the module that would have earned it was the upsell. The entry tier is now
  priced low DELIBERATELY and monetised by transactions. DOCUMENTS moved down for
  coherence: `reportcard.controller.ts` was gated on DOCUMENTS, so a STANDARD
  school had a gradebook it could record marks in and no way to print a report
  card — it is gated on GRADEBOOK now. CBT joined INTEGRITY (one job seen twice)
  and GAMES joined the engagement group; CERTIFICATE moved beside admissions and
  alumni, where an ID card belongs in a pupil's lifecycle.
  **ADD-ONS**: `MODULE_ADDON_PRICING` prices a single module per seat, billed
  through `overrides.enabled` at checkout, on the quote grid AND on renewal —
  before this, a per-school override was a free comp, not a product. Two rules
  keep the funnel honest and both are test-enforced for EVERY module: an add-on
  always costs MORE per module than the tier containing it, and by the THIRD
  add-on the upgrade is cheaper. `billableAddons` never bills a module the tier
  already includes, so an upgrade ABSORBS an add-on instead of stacking on it —
  the likeliest way this would have gone wrong is an operator comping a module
  and the override outliving the upgrade. `NOT_SOLD_SEPARATELY` (task, poll,
  discussion, form) is a deliberate decision, not a gap: nobody buys a polls
  module, pricing them credibly low made three cheaper than the upgrade, and
  pricing them high enough to protect the ladder was a price nobody would pay —
  so they stay tier sweeteners. // GOTCHA: `PLAN_PRICING` in code is the fallback
  for a currency with no operator `plan_price` row, and had drifted to half the
  live prices — opening a new currency would have quoted half price.
- **ADD-ON PURCHASE — BUILT, self-serve** (`AddonPricingService`,
  `module_addon_price` + migration `20270103000000` + rls/111,
  `platform_subscription_payment.addonModule`, `SUBSCRIPTION_PAYMENT_KINDS.ADDON`,
  web `AddonShop` on /billing and `AddonPricingManager` on /operator/pricing).
  A school buys ONE module without changing tier: `GET /billing/addons` quotes it,
  `POST /billing/addons/:module/init` charges it (step-up), the webhook switches
  the override on. Priced PER SEAT and PRORATED to the time left — buying three
  weeks before renewal costs three weeks — then billed in full at every renewal,
  which is wired through checkout, the quote grid AND auto-renew.
  // GOTCHA: an ADDON payment must NOT move `currentPeriodEnd` (it is a
  part-period charge; extending would hand over a free cycle) and must NOT
  overwrite `priceMinor` (the next upgrade's proration credit is computed from
  what was LAST PAID IN FULL). It behaves like TRUEUP on both counts.
  // GOTCHA: `enableAddon` is a set union, because a gateway RETRIES — a
  duplicated entry in `overrides.enabled` would be billed twice at renewal.
  Verified live end to end: shop -> checkout -> signed webhook -> `/hostels` went
  404 to 200 while `/alumni` stayed 404, period unchanged, replayed webhook left
  one entry. Operator prices them on /operator/pricing, and each row SHOWS what
  the module costs inside its tier and flags a price that undercuts the upgrade —
  it warns rather than blocks, because a deliberate loss-leader is legitimate.
- **PRICING IS ANCHORED ON THE SESSION; THE TERM IS DERIVED.** A school buys a
  TERM or a SESSION, nothing else. NGN is ₦4,016.25/5,737.50/7,458.75/9,562.50
  per seat per session. `plan_price.perSeatSessionMinor` is the ONE stored
  number per (tier, currency); term =
  `session / (1 - SESSION_DISCOUNT_PERCENT) / termsInSession(school)`, so the 15%
  is a consequence of the division rather than a figure anyone keeps true.
  // GOTCHA: **a session is NOT three terms for every school** — TWO_SEMESTER is
  2 (US, Canada), FOUR_QUARTER is 4. Pricing a session as three terms makes the
  advertised 15% a 27% PENALTY for one and a 36% giveaway for the other.
  `termsInSession` is REQUIRED with no default: a default of 3 compiles
  everywhere and is wrong in two countries.
  // The monthly atom is GONE. `perSeatDailyMinor` survives for proration and
  arrears only, never displayed, rated from the cycle the school is ON.
  `CYCLE_MONTHS` is CALENDAR DURATION now, never a price multiplier. The PUBLIC
  list is one currency (every tier, ENTERPRISE included); what a school is
  CHARGED in comes from its own region at checkout. Gate:
  `a-price-in-a-unit-nobody-buys` (15% across every tier x currency x TEMPLATE).
- **THE TAKE-RATE IS ON**: `platform_fee_config` id `'fees'` (a SINGLETON — a row
  with any other id is invisible to `PlatformFeeService`, which cost me a probe
  to discover), 150bp capped at ₦2,000, borne by the PARENT.
- **Self-serve BILLING ENGINE — BUILT** (`apps/api/src/billing`, `apps/web/.../billing`):
  turns the entitlement gate into recurring revenue. A school's principal/
  school_admin self-checks-out a tier (`@RequireStepUp`) at `/billing`; pricing is
  **per-seat** (active students × the cycle's per-seat price — pure
  `computeSubscriptionPriceMinor` in `@sms/types`), money in integer kobo. Paystack
  is reused via a shared `PaystackService` (`apps/api/src/payments`); the ONE
  account-wide webhook stays on the `@Public` fees route and is dispatched by
  `metadata.kind` (`"subscription"` → `BillingService.applySubscriptionPayment`,
  one-way dep fees→billing). A paid webhook EXTENDS `currentPeriodEnd` (renewals
  stack) and sets status ACTIVE. `SchoolSubscription` gained `status`/`billingCycle`/
  `currentPeriodEnd`/`seats`/`priceMinor`; new append-only tenant table
  `PlatformSubscriptionPayment` (RLS `24_subscription_billing_rls.sql`, migration
  `20260701000000_subscription_billing`, no hard-delete). **Delinquency is
  status-driven, never destructive:** the purchased `plan` is never overwritten —
  `ModuleEntitlementService` resolves modules against a computed `effectivePlan`
  (pure; BASIC once PAST_DUE beyond `SUBSCRIPTION_GRACE_DAYS`), so paying restores
  access instantly. A privileged cross-tenant **dunning sweep** (`BillingDunningService`,
  mirrors the retention job: BullMQ daily + manual `POST /billing/dunning/run` for
  `billing.dunning.run`/super_admin; reuses the `DATABASE_RETENTION_URL`→`MIGRATE_URL`
  client) flips elapsed ACTIVE subs to PAST_DUE + sends renewal reminders.
  super_admin keeps override/comp via the operator PUT (now also accepts
  `status`/`currentPeriodEnd`). Perms `billing.read`/`billing.manage`/`billing.dunning.run`
  seeded. **REFERRAL PROGRAM — BUILT** (growth loop on this engine): a school
  generates a shareable code (`GET/POST /billing/referral*`, panel on `/billing`);
  the public `/onboard?ref=` form carries it; PRIVILEGED provisioning resolves it
  onto the new school's `SchoolSubscription.referredBySchoolId`; the webhook's
  FIRST paid subscription grants BOTH sides one free term (`REFERRAL_REWARD_MONTHS`
  = CYCLE_MONTHS.TERM = 3) — atomically in the payment tx (tx-local GUC switch in
  `ReferralService.grantRewardsInTx`, the ONE billing tenant-boundary crossing),
  idempotent twice over (`referralRewardAt` claim + UNIQUE `referredSchoolId` on
  the append-only `school_referral_conversion` ledger). Tables owned by the
  REFERRER (RLS `70_referral_rls.sql`, migration `20260828000000_referral`); both
  sides audited + notified; conversions listed on `/billing`, referral chip on the
  operator's onboarding review. Verified: 8 pure pricing/effective-plan unit tests + DB-gated
  `billing.service.e2e` (checkout-503 / webhook apply+extend+idempotency / dunning→
  PAST_DUE→effective-BASIC) + an RLS cross-tenant case on the new payment table.

## Revenue program (July 2026) — BUILT
Eight monetization levers on the billing/gateway rails. (1) **Fee-collection
TAKE-RATE** — operator-set convenience fee (flat+bp+cap, ZERO fail-safe default)
via the Paystack split's `transaction_charge`; global `platform_fee_config`
(rls/71), per-school bearer choice (`school.paymentFeeBearer`), webhook credits
the ledger with the INVOICE amount only (`payment.platformFeeMinor` records the
cut). (2) **Admission-form fees** — `school.admissionFormFeeMinor` snapshot per
application, public checkout at intake, webhook stamps `formFeePaidAt`
idempotently. (3) **Saved-card AUTO-RENEW** — reusable Paystack authorization
field-encrypted on `school_subscription`; dunning charges ~2 days pre-lapse at
CURRENT seats (<=1 attempt/20h). (4) **Proration + TRUE-UP** —
`platform_subscription_payment.kind` (RENEWAL extends / UPGRADE restarts, unused
time credited / TRUEUP updates seats only, never `priceMinor`). (5) **Promos +
AGENTS** — global `promo_code` (percent off FIRST charge) + `agent`/
`agent_commission` (rls/72, ledger DENY-ALL to the app role, unique schoolId =
once-only). (6) **MESSAGE CREDITS** — append-only `message_credit_entry` (rls/73);
each SMS/WHATSAPP delivery debits 1 ONLY after the gateway CONFIRMS, gated by a
per-job ALLOWANCE from `balanceInTx` so two metered channels cannot both spend the
last credit; empty balance fails those channels soft. Operator oversight at
`/operator/message-credits`. (7) **GROUP console** (MODULES.GROUP) — global
`school_group` registry (rls/74 deny-all); DIRECTORSHIP is the authorization,
`/group` renders cross-campus aggregates, never PII. (8) **CBT exam hall**
(MODULES.CBT) — banks -> questions (answerIndex SERVER-ONLY until a sitting
closes) -> timed exams -> sittings (clock is server law, auto-marks are
staff-reviewed numbers, Golden Rule #8); rls/75. Migrations 20260829–20260905,
RLS 71–75, an RLS-e2e case for every new tenant table.

## Fee schedules (finance stage 2) — BUILT
`fees/fee-schedule.*`, `invoice-number.ts`, rls/116, web `/fees/schedules`. A schedule (categories → items → eligibility rules) is approved by a DIFFERENT fee approver (`FEE_SCHEDULE_APPROVAL` on `fee.approve`; the hook re-checks a content HASH, so an edit after submission refuses the approval) and published into one invoice per pupil. Written by `fee.schedule.write` (not junior_admin); seen by the finance read scope only.
- Editable only as a DRAFT — RLS too. A published schedule is superseded by a new VERSION (same `lineageId`).
- **At most one live invoice per (lineage, pupil)** is a partial unique index; every pupil not billed is named on the run. `chargesForPupil` is the ONE eligibility rule.
- Every invoice writer numbers from `reserveInvoiceNumbers` (per school, per SCHOOL year, D5), and none appends to a schedule-generated bill.
- **Stage 3 — standing discounts + credit notes** (`fee-discount.*`, rls/117, `/fees/discounts`): a pupil's discount is requested on `fee.manage`, approved by a DIFFERENT `fee.approve` holder, and applied ONLY at generation by the one rule `discountsForBill` (basis points; its own negative line naming the type, never the reason); SIBLING/STAFF_CHILD are verified at request; an approved adjustment IS the credit note, numbered from its own `CREDIT_NOTE` sequence. **Stage 4 — payment attempts + webhook inbox**: an invoice card checkout writes a `payment_attempt` BEFORE asking the provider (idempotency key; a live checkout is handed back; one opening at a time is a partial unique index); `gateway_event` records each card delivery's outcome via SECURITY DEFINER functions (never an UPDATE grant), de-duplicates on the provider event id, and a FAILED one is replayed at `/operator/gateway-events` through the webhook's own dispatcher. The reference is the correlation id. **Stage 5a — allocations**: `payment_allocation` (rls/119, append-only) is where money WENT; every posting path calls `allocatePayment` (gate `every-posted-payment-is-allocated`) and a DEFERRED trigger refuses at commit a POSTED payment not fully allocated, or an allocation across currency/school. **5b**: one payment across a pupil's invoices by the ONE rule `planAllocation` (preview = post = approval; excess → credit only on an explicit yes); a MOVE (`PAYMENT_REALLOCATION`) is a reversal naming the row it cancels, never an update; cancelling an invoice that holds money (`INVOICE_CANCEL_TO_CREDIT`) moves it to credit via `moveInvoiceMoneyToCredit` — both re-checked at approval, a different fee approver.
**Online payments**
are scaffolded (Paystack via `fetch`: `POST /invoices/:id/pay/init` → hosted
checkout; `@Public` HMAC-SHA512-verified webhook → records a POSTED payment on
charge.success; gracefully 503-disabled when `PAYSTACK_SECRET_KEY` is unset —
the disabled/public paths are verified). **PAYSTACK'S SANDBOX HAS NOW BEEN
EXERCISED — the OUTBOUND half, real `sk_test` account** (2026-09-23): the PROVIDER
echoed back `currency: NGN` and the exact amount (the guard that once let a GHS
invoice charge in naira — a wire test proves we SEND it, only the provider proves
the rail HEARD it); a USD invoice was refused 503 naming the way out, never a
silent fallback; a test card charged `success`; verify-on-return settled it PAID;
three replays answered `already_recorded`, one payment. STILL UNPROVEN: webhook
DELIVERY and signed bodies (`PUBLIC_WEB_URL` is localhost), Stripe, all 3 mobile rails. **Chargeback/dispute handling is BUILT — BOTH gateways**
(`apps/api/src/fees/disputes.*` in its own `DisputesModule` — imported by
FeesModule AND BillingModule, imports neither; `payment_dispute` table,
migration `20260913000000`, RLS `78` — no DELETE, financial record). ONE
normalized ingestion: Paystack `charge.dispute.create|remind|resolve` (tenant
from the disputed transaction's own metadata; "declined"→WON else LOST) and
Stripe `charge.dispute.created|updated|closed` (the event carries only a
charge id — `StripeService.getCharge` reads the metadata stamped onto the
PaymentIntent at checkout; `payment_intent_data[metadata]` is set at session
create for exactly this, session metadata never reaches the Charge; status
"won"/"lost" maps directly; `updated` refreshes silently). Idempotent on the
gateway dispute id. Alerts: finance (accountant/school_admin/principal) with
the evidence deadline; a `kind === "subscription"` dispute (platform revenue)
ALSO alerts the owner immediately; and `DISPUTE_ALERT_THRESHOLD` disputes per
school per `DISPUTE_ALERT_WINDOW_DAYS` escalates an OPERATOR_ALERT
(gateway-suspension risk). A LOST fee dispute is taken off the bills in the
resolving transaction (stage 7b, `chargeback.ts`); the payment is then never refundable. Staff track responses at `/fees/disputes` (fee.manage
everywhere — NOT fee.read, which parents hold). **Payments completion program
(July 2026) — BUILT**, six pieces on the fees rails: (1) **lost-webhook
recovery** — `gateway_event` append-only verified-webhook log (both gateways,
written BEFORE dispatch, INSERT-no-GUC + tenant SELECT, rls/79);
`InvoiceSettlementService` (`SettlementModule` — imported by Fees AND Billing,
imports neither) is the ONE idempotent-on-reference "post an online payment"
path; verify-on-return (checkout `callback_url` → `POST /invoices/:id/pay/
confirm` verifies against the gateway, metadata must match invoice+school);
daily reconciliation sweep (BullMQ + manual `POST /fees/reconciliation/run`,
perm `fee.reconcile.run` super_admin-only) lists the gateway's settled charges
over a 3-day window and posts any missing from the ledger + owner-alerts that
webhooks are unhealthy. (2) **dedicated NUBAN virtual accounts** — one
Paystack dedicated account per student (`student_virtual_account`, rls/80, no
DELETE; idempotent provisioning, guardians notified); transfers arrive as
charge.success with ONLY a customer code → privileged code→student map →
oldest open invoice via shared settlement (method BANK_TRANSFER); no open
invoice → student CREDIT balance + finance told. (3) **installments + credit**
— `invoice_installment` (tranches must sum EXACTLY to the total; states
PAID/DUE/OVERDUE/UPCOMING DERIVED from cumulative posted payments — the plan
never moves money) + `student_credit_entry` APPEND-ONLY ledger (rls/81;
balance = SUM): prepay checkout (kind=prepay), staff apply-credit (APPLIED
entry + POSTED CREDIT payment kind, atomic), overpayment→credit as
DOUBLE-ENTRY (system REFUND on source + OVERPAYMENT entry). (4) **USD
invoices via Stripe** — initInvoicePayment branches on invoice.currency; USD →
Stripe Checkout (kind=invoice), webhook → shared settlement; no split/
take-rate on the USD rail. (5–6) **fee ops** — school registry late-fee
policy (`lateFeeFlatMinor`/`lateFeeGraceDays`) + daily once-per-invoice
late-fee sweep (idempotent via marker line item) + weekly overdue-only
reminder sweep (SYSTEM principal per school); maker-checker
`invoice_adjustment` discounts/waivers (rls/82, requester ≠ approver enforced
in-service, approval posts a NEGATIVE line item capped at outstanding);
on-demand numbered receipt PDFs (`GET /payments/:id/receipt.pdf`,
404-not-403, audited); formula-guarded journal CSV
(`GET /fees/export/journal.csv`, audited). The program's WEB UI lives on the
invoice page (PaymentPlanCard / CreditPanel — visible to family even at zero
balance so prepay is startable / AdjustmentsPanel / receipt links via the
binary-aware BFF) and the finance reports page (LateFeeConfigCard step-up
save + journal export links); /help covers finance, parent and operator
flows. LIVE-VERIFIED per role (accountant/principal/parent/student/owner):
30 API checks + per-role page-render marker checks — incl. that the
adjustment REQUESTER sees no decide buttons while the principal does.
## MODULE: Scholarship — platform-sponsored, cross-tenant — BUILT
(`apps/api/src/scholarship`, web `/scholarships` + operator console; schema
`scholarship.prisma`, migration `20260730000000_scholarship`, RLS
`50_scholarship_rls.sql`.) A parent/teacher applies for a platform-owner-sponsored
scholarship on behalf of a student in THEIR school. Two-halves posture (mirrors
the Ultimate arena): (A) `ScholarshipProgram` is GLOBAL, platform-owned,
RLS-EXEMPT (listed like `school`/`plan_price`; app role SELECT-only, writes via the
PRIVILEGED client); (B) `ScholarshipApplication` is TENANT-scoped (non-null
school_id + standard RLS, append-only decisions — no hard-delete). ALWAYS-ON (no
`@RequireModule`) — it's a growth lever, open to every plan. Permissions:
`scholarship.apply` (parent/teacher — relationship-scoped, 404-not-403),
`scholarship.read` (leadership oversight), `scholarship.admin` (super_admin only —
NON_ELEVATABLE). Flow: apply (DRAFT) → GUARDIAN CONSENT required (Golden Rule #5;
only a `parentChild` guardian may consent) → submit snapshots verified SIGNALS
(published grade avg / attendance / outstanding fees — signals for the reviewer,
never a verdict, Golden Rule #8) → the platform owner reviews the cross-tenant
queue (privileged client) → REVIEW/SHORTLIST/REJECT (no step-up) or AWARD
(step-up). An AWARD disburses through the FEES ledger: a new
`PaymentKind.SCHOLARSHIP` payment posted against the student's open invoice in
their own school (capped at balance; invoice → PARTIALLY_PAID/PAID) — integer
kobo, audited, `disbursementPaymentId` links back. // GOTCHA: an award is denominated in the
PLATFORM's currency and the invoice it lands on is the SCHOOL's, which is a
free-form ISO code — and nothing compared them, so ₦50,000 (5,000,000 kobo)
posted against a GBP invoice credited £50,000 and against a franc invoice
5,000,000 francs, marking it PAID while the books recorded fifty thousand naira.
`disburseFeesCredit` now refuses a mismatch BEFORE the write, the same guard
`InvoiceSettlementService.applyOnlinePayment` makes for every gateway and for
the same reason: a refusal leaves the invoice open and is recoverable, a posting
is not. The award still stands (a decision is not thrown away over a posting
problem) and the refusal logs at ERROR naming both currencies, because nothing
revisits a settled invoice. The REVERSAL needed no change — it reads its amount
off the credit payment row on the same invoice. Second defect on the same path:
the family was told "the award has been credited against the student's school
fees" whether or not anything posted; the message now follows the outcome, and
the audit row carries WHY nothing posted rather than only `disbursed: 0`. Program CRUD + review + award
all audited in the operator's own tenant. Verified: 8 scoping unit tests + the
`scholarship_application` RLS cross-tenant case (coverage gate green) + live
end-to-end (create→apply→consent-gate→submit→signals→cross-tenant review→award→
₦-credit on the invoice) + web production build (67 routes) + route smoke.

## A total is AGGREGATED, never summed off a fetched page
`/operator/analytics` read the most recent 5,000 payment rows and summed them in
Node. The bound was deliberate — an unbounded fetch grows with the platform's
lifetime — and applied to the wrong half: bound what crosses the WIRE, not what
is COUNTED. Because the window is newest-first, old payments fell out as new
ones arrived, so a card labelled **"Revenue · all time"** went DOWN over time.
Measured at 6,508 payments: NGN 5,000,000 shown against NGN 30,846,756.64 true,
**83.8% missing**, nothing saying a row was dropped; crossed in year four at 500
schools. The same array fed the monthly revenue trend, so a growth chart erased
its own history. Both are SQL aggregates now; analytics got FASTER (267 -> 227ms).
// GOTCHA: `revenue.payments` was the length of that capped ALL-CURRENCY array
while the money was home-currency only — a count and a total describing different
populations under one heading. // GOTCHA: the spec's `$queryRaw` double filtered
currency ITSELF, so dropping `AND currency = …` passed the mutation. A double
must honour the query's own predicate. **REVENUE BESIDE COST is a ROLLUP, never a live report** (`/operator/finance`, `platform-finance.service.ts`, `finance-math.ts`, rls/133 DENY-ALL, migration `20270710000000`): the nightly worker job `operator.financeRollup` writes `platform_finance_month` (school x month x currency), so the page reads at most 12 months of small rows however old the ledgers are. A month that has ENDED is frozen at the operator's rate card as it then stood (`platform_cost_config`; unset = ZERO and the page says so), except one closed before any card existed, restated once. No FX: margin is home-currency only, other currencies are shown apart. Hosting is ALLOCATED by pupils on roll to the exact unit (`allocateByWeight`), and labelled an estimate. Owner-only (`platform.pricing.manage`).

## Races: fit the remedy to the RULE, and distrust a green probe
Six money paths were read-then-write at READ COMMITTED and each needed a
DIFFERENT remedy — that is the durable part; the measurements are in the log.
- **Uniqueness** -> a UNIQUE INDEX. `attemptQuiz` counted then inserted (two
  attempts on a one-attempt quiz, both numbered 1); one signed webhook replayed
  concurrently posted SIX payments. Convert P2002 to the guard's own 409, or the
  index only trades a double-post for a retry loop — a non-2xx makes a rail retry.
- **A balance invariant** -> an ADVISORY LOCK, because an append-only ledger has
  no row to lock. One pupil's credit applied to two invoices at once finished at
  -5,000,000. The CURRENCY belongs in the key: a pupil can hold two balances.
- **Read-modify-write on a row** -> `SELECT ... FOR UPDATE`, taken by EVERY
  writer that reads an invoice's money and then writes it. Settlement did not,
  so its safety was borrowed from whichever other writer held the lock — and two
  gateway payments have no such neighbour.
- **A DEFERRED write** -> a RESERVATION, not just a lock. Metered sends debit
  only after the gateway confirms, so two jobs each read a balance neither had
  spent; the budget is the balance MINUS in-flight (`attempts` stamped pre-send).
// GOTCHA: **fixing the lost update is not fixing the race.** `decideAdjustment`
// had a race-safe DECREMENT with a comment explaining it, while the CAP two
// lines above still read a stale balance. Read a concurrency comment as a claim
// about WHAT IT COVERS.
// GOTCHA: **distrust a green race probe until you have made it go RED.** Eight
// concurrent HTTP requests did not reproduce the quiz race (interleave the
// statements instead), and a settlement probe passed 6/6 until the neighbouring
// lock was removed. Adding a guard then breaks every double that modelled
// yesterday's collaborators — that failure is the signal the guard landed.

## Money AWAITING APPROVAL is money committed against the invoice
The overpayment guard read POSTED payments only, so two payments each for the
FULL outstanding balance both passed — neither could see the other — and
approving both paid the invoice twice. **Not a race**: sequential, through the
front door; the `FOR UPDATE` lock was irrelevant because both legitimately
passed a check that ignored what was queued. Measured: a 15,000,000 invoice with
5,000,000 posted took two payments of 10,000,000, finishing at **25,000,000
posted, balance −10,000,000, status PAID**. `pendingApprovalMinor` was on the
DTO and on the screen the whole time; it was not in the guard.
TWO guards: record-time counts pending (and NAMES it in the refusal), and
approval RE-CHECKS because an online payment can settle while one waits.
Refunds are bounded by `paid + min(0, pending)`, closing the same hole.
// GOTCHA on ORDER: the re-check goes AFTER the optimistic claim — before it,
the loser of two people approving the same payment was told the invoice was
full, which is true of the balance and the wrong answer to their question. A
throw after the claim rolls it back with the transaction.
// GOTCHA on doubles: a `payment.findMany` stub that ignores `where.status`
reports POSTED rows as pending; and a `runAsTenant` double must MODEL ROLLBACK
or "nothing is half-applied" cannot be tested.

## Owner-facing documents — the PRICING ACCURACY rule
Three assets quote commercial facts (plan tiers, commitment discounts, cycle
lengths, trial length, the maker-checker money threshold) to school owners. A
stale number here is not a cosmetic bug — a proposal quoting a discount you no
longer offer is a commitment a prospect will hold you to.
- `apps/web/app/for-owners/page.tsx` — the PUBLIC marketing page. **Derives**
  `SESSION_DISCOUNT_PERCENT` and the `PLANS` count from `@sms/types`; never type a
  pricing number as prose here.
- `docs/ONBOARDING-MANUAL.html` — the leader's manual, served at `/manual`
  (signed-in only). Static HTML, so it cannot import constants.
- `docs/SCHOOL_OWNER_PROPOSAL.md` — the proposal sent to prospects. Same.
The two static documents are guarded by
`apps/web/lib/__tests__/pricing-consistency.test.ts`, which reads them from disk
and asserts they state the CURRENT values from `@sms/types` — so changing a
pricing constant without updating them fails `pnpm test` with the filename and
the fix. It also fails if the GENERATED `apps/web/app/manual/manual-html.ts` is
stale, since `/manual` would otherwise serve outdated pricing after the source
was corrected.
**After editing the manual, regenerate the served copy:**
`pnpm --filter @sms/web build:manual`.
Contact details (`support@majorgbn.com`, WhatsApp) appear in all three —
update together. Brand hierarchy: **MAESTRO-SMS** is the product,
**MajorGBN Innovations Limited** the company, **majorgbn.com** the support
desk shared across all MajorGBN products.
