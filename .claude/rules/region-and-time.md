---
paths:
  - "packages/types/src/region.ts"
  - "apps/api/src/foundation/**"
  - "apps/api/src/operator/**"
  - "apps/web/lib/format.ts"
  - "apps/web/components/shell/**"
---

# A school's region, timezone and calendar

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

- **Schools have a REGION, and academic shape is per-school.**
  `school.country/timezone/locale/currency/complianceRegime/calendarTemplate/gradingPolicy`
  (migrations `20261117000000`, `20261118000000`), all nullable — null means the
  platform's home country, so schools already live are unchanged. `@sms/types/region.ts`
  holds a 12-country catalogue; `SchoolRegionService` (foundation, @Global, 60s cache)
  resolves and caches it. // GOTCHA: **"today" is the SCHOOL's calendar day**, not the
  server's UTC day — `schoolToday(tz)`. The register, the gate-scan check-in, the term
  lock, the 7-day stale rule, the EXAM RELEASE gate, the STAFF clock-in, the
  installment OVERDUE state and the receivables aging buckets all use it; deciding in UTC filed a Singapore morning
  register against Sunday and a Toronto evening one against Tuesday. Statutory payroll
  is COUNTRY PACKS (`PAYROLL_PACKS`): **Nigeria and the UK** implemented, everything
  else `payrollPack: null` and `createRun` REFUSES — a payslip wrong about tax goes to an
  employee and a revenue authority. Calendar templates (THREE_TERM / TWO_SEMESTER /
  FOUR_QUARTER / TRIMESTER) and grade weighting (must total 100, else the default is
  used) are per-school. Region is operator-set: `PUT /operator/tenants/:id/region` behind its OWN
  permission `platform.tenants.region` (+ step-up, privileged write, invalidates
  the cache). NOT `tenants.write` — that is day-to-day provisioning a manager may
  hold STANDING, and a region change silently flips the privacy regime, disables
  statutory payroll and moves every register's day boundary. Lendable for a
  bounded window, never standing — the same tier as `tenants.status`.
- **Web display follows the SCHOOL, not the platform.** `lib/format.ts` pinned
  `en-NG`/`Africa/Lagos` for everyone; the region now rides the session
  (`user.locale/timezone/currency`, +85 bytes on the cookie) and `AppShell` publishes
  it via `RegionProvider` — client islands use `useFormat()`, server components
  `regionOf(session.user)`. It MUST come from the session, not the runtime: a
  Node-vs-browser default is a React hydration mismatch, which a user sees as a blank
  page. // GOTCHA: **a `@db.Date` is a DAY, not an instant.** It serialises as
  midnight UTC, so rendering it in a zone west of UTC shows the PREVIOUS day — a
  naive "use the school's timezone" would have dated every Toronto register a day
  early. `isCalendarDate` detects exact-UTC-midnight and renders those in UTC;
  only true timestamps convert. Invoice/payment money already carried its OWN
  currency per row and still does — an NGN invoice prints in naira whatever the
  school's currency is; only NEW invoices default to the school's.
  // GOTCHA: that last clause was ASPIRATIONAL for as long as it had been
  // written. `createInvoice` read `input.currency ?? "NGN"`, so a school with
  // its fee currency explicitly set still had every bill it raised denominated
  // in naira — measured on a US school with `currency = 'USD'`. The library,
  // hostel and transport paths all resolved `school.currency`; the one a bursar
  // uses to bill TUITION was the one left. Fixed and gated by
  // `a-bill-in-the-schools-own-money.spec.ts`, which reads all four writers.
## Correcting a school's region — where it lives, and what follows
`/operator/tenants` (or the directory) -> a school -> **Profile & region** ->
`PUT /operator/tenants/:id/region`, `platform.tenants.region` + step-up. The
editor states **Currently set to** before offering the change, because an
operator is usually there to CORRECT a mis-onboarding. // GOTCHA: it could not
show one for as long as it existed — `SchoolProfileDto` carried no `country`
and the page cast for it (`as unknown as`), so a Ghanaian school read as
"platform default (Nigeria)". A cast is how a missing DTO field becomes a
silent `undefined` instead of a compile error. // GOTCHA: **a corrected country
does not carry the year's SHAPE with it.** `calendarTemplate` is stamped from
the country at provisioning and is a stored column, so a school onboarded as US
(TWO_SEMESTER) and corrected to Nigeria kept two semesters in a three-term
country. It now realigns ONLY when the stored value equals the OLD country's
default (derived); one that differs was CHOSEN — the documented escape hatch —
and survives. Audited as `calendarTemplateRealignedTo`. // GOTCHA: an explicit
`timezone`/`currency`/`complianceRegime` override BEATS the country and a
country change does not clear it; the confirm dialog says which values are
pinned rather than promising a move that will not happen, and each override has
a clear control (an empty string clears to null).
