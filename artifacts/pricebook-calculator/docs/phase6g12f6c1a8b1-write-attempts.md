# Phase 6G.12F.6C.1A.8B.1: write attempt authorization and worker ownership

Status: implemented locally, **awaiting independent review**. Not published or pushed. No migration. ServiceTitan mocked.

## Findings

| Finding | Result |
|---|---|
| A write resent after HTTP 401 was not re-authorized | Confirmed (test failed: 2 sends instead of 1), corrected |
| Resend check did not cover the tenant reservation, lease, claim or cancellation | Confirmed, corrected |
| `markExternalWritesStarted` updated by history ID alone | Confirmed, corrected |

Also found and corrected while reviewing:

- The worker ID is per process, so a process that reclaimed a job looked identical to its earlier execution, for both
  the job record and the reservation owner token.
- `renewLease` and reservation renewal revived expired leases.
- Status writes (requeue, failure, progress, completion) were check-then-write or unconditional.
- An uncertain write (for example 504) became a definite failure if the resend ended in a different refusal.
- A database error while saving progress lost the latest results.

## Resend paths reviewed

All ServiceTitan writes go through `ServiceTitanAPI.request()` except the image upload, which is a single `fetch`.

| Path | Now |
|---|---|
| Resend after 401 and token refresh | Checked, after the token refresh |
| Retry after 429, 5xx, 408, timeout or network failure | Checked, after the delay |
| Retry of an attempt whose token request failed | Checked |
| POST (non-idempotent) | No retry except after 401; same check when a callback is supplied |
| Token request retries | Authentication only, not a mutation |

One function sends every request from `request()`. No retry loop was added and no limit changed.

**Scope:** the check is supplied by the bulk installation and repair worker. Single-item create routes and the held
reversal code use the same request method without it: their 401 or 429 resends are not re-authorized. Reversal must
pass the check before it is released (8D).

## Ownership guarantees

- A claim is history ID + worker ID + `attempt_count`. The count only rises, at a claim, so no new column was needed.
  The reservation owner token is `worker#attempt`.
- Before the first batch, every later batch and every resend: authorization and destination, claim with unexpired
  lease, no cancellation, own unexpired active reservation, then one atomic conditional update on the job row.
- Requeue, failure, progress and completion are conditional on the claim and an unexpired lease.
- An execution that lost its lease cannot change status, owner or lease. If it had written, it adds its results and
  original prices to the record of the same claim, and marks its reservation (only its own) as needing reconciliation.
- If it had not written, it changes nothing; recovery requeues the job, which passes the whole gate again.
- Resends that arrive together share one check, which always starts after they ask.
- While writing, the heartbeat renews both the job lease and the tenant hold. It now runs at a quarter of the lease
  (previously never more often than every 5 seconds, which at the shortest lease setting let it expire).

## Remaining concurrency windows

- A check and the send that follows are not one atomic step; a change in between is not seen.
- Requests already sent can't be recalled: up to one batch (default 20, maximum 50).
- A batch's first sends are covered by the check made before the batch. If a token must be fetched first, that adds
  the authentication time to the window.
- ServiceTitan offers no ownership fencing here, so a send delayed in transit can still be applied.

## Deferred to 8C and 8D

- Original prices are still recorded after each batch, not before each write. A process that dies mid-batch loses that
  batch's evidence (8C journal).
- An uncertain item records no original price (F2).
- If a worker process dies, its reservation expires and another operation can take the tenant without reconciliation
  (F15). The job itself is not replayed.
- There is no way to clear "needs reconciliation" in the application (F7).
- HTTP 500 and 503 are still treated as definite failures when retries run out, not as uncertain.
- An uncertain item does not stop later batches of the same push.
- F8 is unchanged: a catalog load longer than the reservation lease still fails the push ("exclusive hold lost").

## Tests

- Before: with the new tests on the previous code, 99 passed and 52 failed in the focused file. Some repair failures
  there are knock-on: failed installation tests left jobs occupying the worker slots.
- After: focused file 151/151; type check, production build, audit compatibility and schema safety (6/6) pass.
- The first pair of full runs on this phase failed: two tests in the push safeguard file (both runs). Cause: the
  5-second heartbeat no longer kept a 5-second test lease alive; the second failure followed from the first. Fixed as
  above, with a test for a write slower than the lease.
- One record-isolation screen test, unrelated to pushes, failed once in the second run; it passed 3 of 3 runs alone.
- Full suite on the final code (`c7fa5dd`), three runs: 650/650; 649/650; 650/650 (57 suites each). The one failure
  was in `resend-webhook-gateway.test.ts` (503 where 502 was expected), code this phase did not change; that file then
  passed 3 of 3 runs alone. The two unrelated one-off failures suggest timing-sensitive tests under load; neither was
  fixed here.
- Existing tests changed: `markExternalWritesStarted` now takes a claim; the F8 test expects the new message.

## Deployment

- No database change. Publish with an empty push queue: an old instance runs without these checks, and its reservation
  token differs from the new form.
- Reverting is safe for data but restores the unchecked resends.
