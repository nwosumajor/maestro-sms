---
paths:
  - "apps/api/src/privacy/**"
  - "apps/web/app/**/admin/compliance/**"
  - "apps/web/app/**/admin/privacy/**"
---

# Privacy, GDPR and archives

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

- **GDPR mode — BUILT** (`apps/api/src/privacy/compliance.*`, `data_breach_incident`,
  migration `20261119000000`, rls/100, web `/admin/compliance`). Art. 33's 72-hour
  clock runs from `discoveredAt` — when the school BECAME AWARE — which is captured
  explicitly and is **never updatable**, since a register whose start time moves proves
  nothing. Not notifying is lawful only as a RECORDED decision, so silence past 72h is
  `overdue`. Art. 34 is tracked separately (`subjectsUnnotified`): telling the regulator
  and stopping there must not read as done, and a HIGH-risk breach cannot be CLOSED
  until the people were told or a reason is recorded. The posture screen states what is
  MISSING (absent DPO, consent coverage) as loudly as what is present. Perm
  `privacy.compliance.manage`. // GOTCHA: `PRIVACY_ROLE_PERMISSIONS` in
  `permissions/privacy.ts` is ORPHANED — `role-map.ts` hard-codes the privacy keys and
  is what the seed actually reads.
## An archive is taken OF a session, and says which
`POST /privacy/archives` takes `{label, sessionId?, termId?}` and it is the ID
that bounds the export (`windowFor` -> a date range every dated section is
filtered by). **The label bounds nothing.** The panel sent a typed label and no
id, so every hand-taken archive was a whole-school dump wearing one year's name:
measured, 99 MB vs 82.5 MB scoped and 41,213 audit rows vs 3,341, from years
either side of the label. The screen now PICKS from the school's own sessions
and terms (newest first; an undated year is offered but disabled with the
reason; the whole-school export stays, explicitly). // GOTCHA: the list could
not tell a bounded archive from an unbounded one — `ArchiveSummary` carries the
resolved window now, and a row with none says "all years". // GOTCHA:
`a-field-no-screen-can-fill-in` cannot catch this class when the field name is
common across the web (`sessionId` is on dozens of screens); it asks only
whether the web MENTIONS it.
