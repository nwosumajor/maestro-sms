---
paths:
  - "apps/api/src/documents/**"
  - "apps/api/src/admin/**"
  - "apps/api/src/sis/**"
  - "apps/web/components/documents/**"
  - "apps/web/app/**/admin/import/**"
---

# Uploads and bulk imports

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

## An upload is a CLAIM until the server looks at the bytes
The presigned PUT goes browser→bucket, so confirm is the only moment the API can
check — and the LMS one checked nothing: it set `fileUploaded` on the caller's
word. Three facts are settled there and none earlier: the bytes ARRIVED (a
failed PUT still said "Attached", and pupils got a refusal from storage), they
fit (the presign's `sizeBytes` is a number the caller SENT), and they are the
type claimed (`sniffUploadType`, magic bytes). A refusal leaves it unattached so
the upload can simply be retried. **The link signs its SIZE** (`sizeBytes`: S3 `content-length`, stub HMAC).
// **A DELETE ON A VERSIONED BUCKET DELETES NOTHING.** `DeleteObject` with no
// VersionId writes a DELETE MARKER and keeps the bytes, and ten call sites rely
// on a delete deleting — NDPR erasure, recording retention, the declined-
// applicant purge. Each reported success and left the object for ever. The
// remedy is a LIFECYCLE RULE (`noncurrent_version_expiration`), not app code:
// S3 expires them itself, so no new IAM and no way for a future caller to
// forget. Versioning's protection is a WINDOW, and that window is also the lag
// on every promised deletion — 7 days here, short because minors' records.
// **A SIZE CAP IS SIZED AGAINST WHAT THE TOOL PRODUCES, not a round number.**
// A recording cap of 500 MB for two hours is 0.56 Mbps and refuses even 480p —
// Zoom 720p slides is ~0.7 GB, with a camera ~1.4 GB, OBS at 1080p ~2.2 GB. So
// `MAX_RECORDING_BYTES` is 1.5 GB: every 720p double lesson, not the 1080p dump
// (which is an hour of uploading on a school line, i.e. mostly abandoned PUTs).
// **A per-file cap does not control the storage bill** — the COUNT does, and
// that is bounded by the RETENTION window. And the refusal names the way OUT
// ("record at 720p"), from ONE shared message, because there are two doors:
// presign (the caller's own `sizeBytes` claim, refused there to save the hour)
// and confirm (the bytes themselves).
**`inline` is the TYPE the server vouches for, never a boolean** — that is what
keeps the check joined to the serving, and it lets S3 pin
`ResponseContentType` rather than return the object's stored type, which came
off the PUT and is the uploader's claim. Locally the type rides the SIGNED OP
(`get-inline-pdf`), never a query parameter.
// GOTCHA: the feature could not work locally AT ALL — `KEY_SHAPE` admitted
`schools/` and `careers/`, the prefixes that existed when it was written, while
`lms/`, `discipline/`, `submissions/` and `tasks/` were added later: four upload
features 400ing at the FIRST step, behind a refusal deliberately worded like a
bad signature. Gate `a-key-no-upload-could-use` computes the minted set from
source. // **AND A SECOND CEILING NEEDS SWEEPING LIKE ANY OTHER RULE.** Document 10 MB
// vs recording 1.5 GB: the presign and confirm enforced the right one and the
// door BETWEEN them applied the document cap to everything, so the local stack
// could not upload a recording at all (nginx 413 at 12m, then the API at 10 MB,
// then a Buffer that would have OOM'd). Put the ceiling in the SIGNED OP, the
// way the inline TYPE already is — one table, unknown type gets the narrower
// one, and it cannot be widened by editing a URL.
// GOTCHA: the school LOGO was presigned in FIVE places, three inline
and two not — the two being the PUBLIC ones, so a PAID logo never rendered on
the login page. One `logoUrl()` now; the gate asserts exactly ONE presign site.

## A BULK TEMPLATE IS A CONTRACT WITH THE COMPLETION RULE
The SIS template had no `city`/`state` column while `SIS_REQUIRED_PROFILE_FIELDS`
demands both — so a school importing an ACCURATE, COMPLETE register had every
pupil land INCOMPLETE and the nightly sweep nudged every one of them, and their
guardians, for two facts it had never been offered anywhere to type. A nudge must
mean "we genuinely do not know this".
**What belongs in a template:** every fact THE SCHOOL is the authority on, plus
every field required for completeness; the rest is asked of the family, who are
the authority on it. Medical and emergency contacts stay OUT — encrypted,
separately audited, and a spreadsheet is the wrong custody. `SIS_IMPORT_COLUMNS`
is the ONE definition; gate `a-template-that-can-finish-a-profile` parses the
template's OWN worked example and fails unless a pupil built from it needs no
chasing (and that the SPARSE example still does, or the file teaches nothing).
// GOTCHA: **a `z.object` at the boundary STRIPS what it does not declare**, and
it was a THIRD hand-kept copy of the column list — so the new columns were
offered, typed in, sent and discarded at the door, every status a success and
EVERY UNIT TEST GREEN (they drive the service and never cross it). Only running
the import found it. Fix is the type system: keys `as const` plus
`Exclude<Key, keyof shape> extends never ? true : [...]`, so the next column
fails to COMPILE naming itself. A `Record<Key, true>` written with an `as` cast
does NOT work. Under `as const` an OMITTED property leaves the union, so every
entry states all four, nulls included.
// GOTCHA: `line.split(",")` — the address is the field likeliest to hold a comma
and a spreadsheet quotes it, so `"12 Main St, Ikeja"` truncated the address AND
shifted every later column, enrolling the pupil in a class called `Ikeja"`.
`parseCsv` handles quotes, embedded newlines, `""`, CRLF and the BOM Excel writes
(which otherwise lands in the FIRST HEADER, so every row has no name).
// GOTCHA: an import that only CREATES is a one-shot. Upsert on the admission
number — **a blank cell never clears a stored value** (`COALESCE(v,p)`), or a
re-upload carrying only addresses wipes every date of birth and nothing reports
it. An update rewrites a child's record, so it keeps maker-checker and the
approver is shown the FIELDS that change. Decide which rows are updates BEFORE
hashing (bcrypt ~100ms/row; an update needs no account) and write them as ONE
`UPDATE … FROM (VALUES …)` per chunk, never a loop inside the 5-second
interactive transaction. The roster export round-trips the template, so correcting a roll is a download and an upload, not one pupil at a time for ever.
- **OFFLINE WORK** (registers, scan desk, clock-in; full rules: ENGINEERING-LOG "Offline work"): Sent twice, acted on ONCE (`IdempotencyInterceptor`, `offline_submission`, rls/135; a 4xx is replayed, 5xx/408/429 release; its own retry-me 409 carries `IDEMPOTENCY_IN_PROGRESS`). Decided AT THE MOMENT IT HAPPENED (`occurredAt`, bounded by `STALE_REGISTER_DAYS`; a kiosk code is checked against the window it claims; an offline clock-in REPLACES the evening sweep's SYSTEM absence). The outbox sends oldest-first, only as its owner, never drops a refusal; offline LISTS are wiped on every sign-out and owner change; `OFFLINE_PAGES` in `sw.js` and `OfflineProvider` must agree. Payments and approvals are never offline.
