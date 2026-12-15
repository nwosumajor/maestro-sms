---
paths:
  - "apps/web/**"
---

# Web UI correctness

Part of the project contract (CLAUDE.md), split out by topic. It loads when you work on the paths above; the root CLAUDE.md always applies as well.

## An error message is the SERVER's reason; a hint is only a fallback
A status usually has several causes and the component knows one. Eleven did
`res.status === 403 ? "<claim>" : await readApiError(res)` — measured on
`payments/:id/approve`, which 403s both for separation of duties AND for a
missing permission, so someone lacking `fee.approve` was told they had recorded
a payment they had never seen. Pass the hint to `readApiError(res, hint)`
instead: it is used ONLY when the server gave nothing specific. Forty other
sites fell back to `Failed (403).`; they route through `interpretApiError` now,
which also stops appending its generic clause to a specific message (it can
contradict it) and treats Nest's default phrases ("Forbidden", "Bad Request") as
no detail. Gate: `an-error-message-that-is-true`. // GOTCHA: its first version
flagged every status-conditional literal and caught nine LEGITIMATE 404 hints on
scoped reads, where the hint is the right reading of 404-not-403 and the server
says nothing. Narrowed rather than exempted.

## A CARD THAT DOES NOT RENDER LOOKS EXACTLY LIKE ONE THAT SHOULD NOT
`/classes` gated its create-a-class card on `students`, which the page had been
changed to fetch as a bare `Promise.resolve(null)` — so the ONLY route to
creating a class was absent for every role, silently. Gate:
`a-card-that-can-never-render`. // GOTCHA: a probe searching for a string it did
not take FROM THE THING IT TESTS asks about the page, not the component.
// A class teacher is EXPECTED, NOT REQUIRED — the rule asserted an invariant the
data lacks (30 of 31 have none) and blocked laying out next year before staffing.
NAMED OR NOBODY: a pupil or leaver refused, an existing one cannot be cleared.
// `POST /classes/arms` creates a stream's arms at once; `Class.homeRoomId` is a
BASE room (one per class, refusal names the holder), distinct from the
per-SUBJECT `preferredRoomId`. Syllabus and notes copy to arms too: SKIP never
overwrite, notes land DRAFT keeping the (subject, term) gradebook tag.
