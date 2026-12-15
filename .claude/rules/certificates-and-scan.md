---
paths:
  - "apps/api/src/certificate/**"
  - "apps/web/components/scan/**"
  - "apps/web/app/**/certificates/**"
---

# ID cards, scanning and certificates

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

## ID-card QR scan + certificate reprints — BUILT (`apps/api/src/certificate`)
**A REPRINT REPRINTS — it does not mint a second certificate.** A plain reprint
(no title/body, what `ClassIssuer` sends) reuses the registered certificate AND
its serial, audited as `certificate.reprint`; a title or body means a DIFFERENT
award and gets its own. It renders the REGISTERED words, serial and ISSUE DATE —
not the request, which on a reprint is empty, and not today's date on last
year's testimonial. `certificateId` names WHICH one and is checked against the
subject and type; a plain reprint of a type held SEVERAL times REFUSES and names
them, and every history row has a **Reprint** control so the refusal is a fork
rather than a dead end. ONE `certificateSerial()`, and `serial` is UNIQUE
(migration `20260907000000`) so a collision is a 409, not two cards that verify
as one. The full write-up — three rounds of this, each a half-fix — is in the
engineering log.
**A serial nobody can check is not a verification.** Every certificate prints
"may be verified … by quoting the serial number", and for a long time no route,
method or screen accepted one. `GET /certificates/verify/:serial` does:
`runAsTenant` so RLS confines it, another school's serial 404s **in the same
words** as an unknown one, audited because it names a pupil. Web: **Check a
certificate** on `/certificates`.
ID cards carry a REAL scannable QR (pdfkit vector squares, `qrcode`) encoding the
member's global `uniqueId`. `GET /members/scan/:code` (`member.scan`, seeded to
principal/school_admin/junior_admin/head_teacher/teacher/librarian/warden/
head_warden) resolves it within the SCANNER's OWN school: `runAsTenant`, a
foreign `uniqueId` is **404 not 403**, ROSTER-level fields only (name/role/
admission#/class/status) and never medical/PII, every scan audited. Web desk at
`/scan`. `POST /members/scan/:code {purpose}` writes an append-only `scan_event`
(rls/88, INSERT+SELECT only, migration `20261003000000`) — CHECK_IN of a student
ALSO marks them PRESENT in today's register (a deliberate central check-in that
bypasses the per-class teacher restriction, `takenById` = scanner);
CHECK_OUT/LIBRARY/EXAM log the movement only. GET stays side-effect-free.
`member.scan` is a NEW permission: re-run the seed on a live DB or it 403s even
for staff — the guard reads role→perms from the DB.
