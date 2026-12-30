# Phase 6G.12F.6C.1A.8B.2: execution ownership and creation resends

Status: implemented locally, **awaiting independent review**. Not published or pushed. No migration. ServiceTitan mocked.

## Findings

| Finding | Result |
|---|---|
| Two jobs on one worker with the same attempt number shared a reservation owner token | Confirmed, corrected |
| Lease checks used a time captured before the database operation | Confirmed, corrected |
| Single-task creation resent after 401 without rechecking | Confirmed, corrected |

Also found and corrected:

- A finished execution removed the worker's in-memory record of a newer one for the same tenant.
- A claim that waited for another claim received a shortened or already expired lease.
- A successful HTTP answer with an unreadable body was reported as a failed creation, releasing the hold.
- A failed sign-in (nothing sent, or a 401 then a failed token refresh) could be recorded as an uncertain creation and
  block the tenant.
- The screen showed "failed" when its own request got no usable answer.

## Reservation identity

Owner token: `worker#historyId#attempt#random`. Acquisition, renewal, verification, release, ambiguity marking and
cleanup all match on it. Job ownership is unchanged (history ID, worker, attempt). Creation and reversal already used a
random token. Worker memory is keyed to the execution object. Screen progress is still keyed by tenant: an old execution
that is already loading can still publish progress text until its next check; this affects display only.

## Database time

All job and tenant lease decisions use `clock_timestamp() AT TIME ZONE 'UTC'`. `now()` and `statement_timestamp()` are
fixed before a lock wait. A single `UPDATE ... WHERE lease > clock_timestamp()` can also test the time, then wait on a
row that was only locked, and proceed. So renewal, verification, start of writing, progress, completion, failure and
requeue lock the row in one statement and test the time in the next. Takeover uses `ON CONFLICT DO UPDATE`, which locks
before evaluating. New leases are calculated after the lock. Release and ambiguity marking depend only on the token.
Subscription coverage dates are still compared with the application clock.

## Single-task creation

Installation and repair use one route. Before any second send it checks: account and workspace status, membership,
tenant access, add-new permission, connection, external tenant ID and environment, coverage, that the capacity held for
this task exists and is within the limit, and that this request still owns the unexpired tenant hold.

| Answer to a creation request | Treated as | Automatic resend |
|---|---|---|
| 401 | Not created | Once, after token refresh and the checks above |
| 429 | Not created | None |
| Other 4xx except 408 | Not created | None |
| 408, 500, 502, 503, 504 | Unknown | None |
| Network failure or timeout after sending | Unknown | None |
| Success status with an unreadable body | Unknown | None |
| Sign-in fails before anything was accepted | Not created | None |

Only the 401 resend is safe without provider idempotency: authentication is rejected before the request is processed.
429 would normally also be unprocessed, but no retry was added.

Unknown: HTTP 502 with code `creation_outcome_unknown`, telling the user to check ServiceTitan and not resubmit. The
tenant hold and capacity stay marked uncertain, so another submission is refused. No history row is written. A
confirmed creation is preserved if local recording fails (unchanged).

## Webhook test (503 instead of 502)

Cause: a timing and port assumption in the test, not shared database state. It freed a port and then started the
gateway on an OS-chosen port, which can be the freed one. The gateway then forwards to itself until its concurrency
limit answers 503; this was reproduced by giving it its own port. The original failing run can't be proven to have
taken this path (another process reusing the port would look similar). The gateway now listens before the port is
freed. The assertion is unchanged and no retry was added.

## Remaining limitations

- The image upload after a creation (and its 401/429 resend) is not re-authorized and holds no tenant reservation.
- Reversal remains held and its resends are not re-authorized.
- After an uncertain creation, the existing lookup by task code can report a previously existing task with that code.
- The tenant hold for an uncertain creation can't be cleared in the application (F7, 8C).
- A check and the following send are not atomic. Requests already sent can't be recalled.
- A worker that dies can have its tenant hold taken after expiry without reconciliation (F15, 8C).
- HTTP 500 and 503 classification for bulk price updates is still deferred to 8C.
- The "creation not confirmed" message was tested at the code level, not in a browser.

## Deployment

- No database change. Publish when no push is queued or running: older instances use the old token form and
  application-time lease checks.
- Lease columns hold UTC wall time, as before. The database clock is now the authority, so application clock drift no
  longer affects lease decisions.

## Test results

- Before the fixes, the new tests on unchanged code: the focused suite had 68 failures (some are knock-on from jobs a
  failed test left occupying worker slots).
- After: focused suite 225 of 225. Full regression run twice: 57 of 57 suites, 724 of 724 tests each time.
- Type check, production build, static audit compatibility and schema safety passed.
- An earlier pair of full runs each failed one history test, whose ServiceTitan stand-in threw an unmarked error for a
  refusal. The stand-in now marks it as a definite rejection; its assertions are unchanged.
